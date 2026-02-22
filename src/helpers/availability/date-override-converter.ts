import type {
	DateOverride,
	TimeWindow,
	DayOfWeek,
	WeeklyAvailability,
} from '../../types/availability.types'
import type { BusyTime } from '../../types/scheduling.types'
import { createDateInTimezone } from '../time/timezone'

type Interval = { start: number; end: number }
type WeeklyWindowsByDay = Record<DayOfWeek, TimeWindow[]>

const DAY_NAMES: DayOfWeek[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>()

function getCachedDateFormatter(timezone: string): Intl.DateTimeFormat {
	let formatter = dateFormatterCache.get(timezone)
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en-CA', {
		timeZone: timezone,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	})
		dateFormatterCache.set(timezone, formatter)
	}
	return formatter
}

function getDateKeyInTimezone(date: Date, timezone: string): string {
	const formatter = getCachedDateFormatter(timezone)
	const parts = formatter.formatToParts(date)
	const year = parts.find(part => part.type === 'year')?.value
	const month = parts.find(part => part.type === 'month')?.value
	const day = parts.find(part => part.type === 'day')?.value
	return `${year}-${month}-${day}`
}

function parseDateKey(dateKey: string): { year: number; month: number; day: number } {
	const [yearStr, monthStr, dayStr] = dateKey.split('-')
	return {
		year: Number.parseInt(yearStr!, 10),
		month: Number.parseInt(monthStr!, 10),
		day: Number.parseInt(dayStr!, 10),
	}
}

function addDaysToDateKey(dateKey: string, days: number): string {
	const { year, month, day } = parseDateKey(dateKey)
	const date = new Date(Date.UTC(year, month - 1, day + days))
	const y = date.getUTCFullYear()
	const m = String(date.getUTCMonth() + 1).padStart(2, '0')
	const d = String(date.getUTCDate()).padStart(2, '0')
	return `${y}-${m}-${d}`
}

function parseTimeToMinutes(time: string | number, allowEndOfDay: boolean): number {
	if (typeof time === 'number') {
		return time
	}
	const [hoursStr, minutesStr] = time.split(':')
	const hours = Number.parseInt(hoursStr!, 10)
	const minutes = Number.parseInt(minutesStr!, 10)
	if (hours === 24 && minutes === 0 && allowEndOfDay) {
		return 1440
	}
	return hours * 60 + minutes
}

function localDateMidnightUtc(dateKey: string, timezone: string): number {
	const { year, month, day } = parseDateKey(dateKey)
	const localDate = new Date(year, month - 1, day)
	return createDateInTimezone(localDate, 0, 0, timezone).getTime()
}

function toUtcIntervalForWindow(dateKey: string, window: TimeWindow, timezone: string): Interval {
	const { year, month, day } = parseDateKey(dateKey)
	const dayDate = new Date(year, month - 1, day)
	const startMinutes = parseTimeToMinutes(window.start, false)
	const endMinutes = parseTimeToMinutes(window.end, true)

	const startUtc = createDateInTimezone(dayDate, Math.floor(startMinutes / 60), startMinutes % 60, timezone).getTime()

	let endUtc: number
	const endIsDayEndForTimezone = endMinutes >= 1440 || (endMinutes === 1439 && timezone !== 'UTC')
	if (endIsDayEndForTimezone) {
		const nextDay = new Date(year, month - 1, day + 1)
		endUtc = createDateInTimezone(nextDay, 0, 0, timezone).getTime()
	} else {
		endUtc = createDateInTimezone(dayDate, Math.floor(endMinutes / 60), endMinutes % 60, timezone).getTime()
	}

	return { start: startUtc, end: endUtc }
}

function mergeIntervals(intervals: Interval[]): Interval[] {
	if (intervals.length === 0) {
		return []
	}
	const sorted = intervals.slice().sort((a, b) => a.start - b.start)
	const merged: Interval[] = [{ start: sorted[0]!.start, end: sorted[0]!.end }]
	for (let i = 1; i < sorted.length; i++) {
		const current = sorted[i]!
		const last = merged[merged.length - 1]!
		if (current.start <= last.end) {
			last.end = Math.max(last.end, current.end)
		} else {
			merged.push({ start: current.start, end: current.end })
		}
	}
	return merged
}

function complementIntervals(range: Interval, availableIntervals: Interval[]): Interval[] {
	if (range.start >= range.end) {
		return []
	}
	const busy: Interval[] = []
	let cursor = range.start
	for (const interval of availableIntervals) {
		const start = Math.max(interval.start, range.start)
		const end = Math.min(interval.end, range.end)
		if (start >= end) continue
		if (cursor < start) {
			busy.push({ start: cursor, end: start })
		}
		cursor = Math.max(cursor, end)
	}
	if (cursor < range.end) {
		busy.push({ start: cursor, end: range.end })
	}
	return busy
}

function getDayOfWeekForDateKey(dateKey: string): DayOfWeek {
	const { year, month, day } = parseDateKey(dateKey)
	const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
	return DAY_NAMES[weekday]!
}

function getWeeklyWindowsByDay(availability?: WeeklyAvailability): WeeklyWindowsByDay | undefined {
	if (!availability) {
		return undefined
	}
	const byDay: WeeklyWindowsByDay = {
		monday: [],
		tuesday: [],
		wednesday: [],
		thursday: [],
		friday: [],
		saturday: [],
		sunday: [],
	}
	for (const schedule of availability.schedules) {
		for (const day of schedule.days) {
			byDay[day].push({ start: schedule.start, end: schedule.end })
		}
	}
	return byDay
}

function copyWindowsFromOverride(override: DateOverride): TimeWindow[] {
	if (override.type === 'unavailable') {
		return []
	}
	return override.windows.map(window => ({ start: window.start, end: window.end }))
}

export function buildAvailabilityBusyTimesWithDateOverrides(
	startTime: Date,
	endTime: Date,
	timezone: string,
	availability?: WeeklyAvailability,
	dateOverrides: Map<string, DateOverride> = new Map(),
	weeklyWindowsByDay?: WeeklyWindowsByDay
): BusyTime[] {
	const startMs = startTime.getTime()
	const endMs = endTime.getTime()
	if (startMs >= endMs) {
		return []
	}

	const indexedWeekly = weeklyWindowsByDay ?? getWeeklyWindowsByDay(availability)
	const firstDate = getDateKeyInTimezone(startTime, timezone)
	const lastDate = getDateKeyInTimezone(new Date(endMs - 1), timezone)

	const busyIntervals: Interval[] = []
	for (let dateKey = firstDate; dateKey <= lastDate; dateKey = addDaysToDateKey(dateKey, 1)) {
		const dayStart = localDateMidnightUtc(dateKey, timezone)
		const nextDateKey = addDaysToDateKey(dateKey, 1)
		const dayEnd = localDateMidnightUtc(nextDateKey, timezone)
		const constrainedRange: Interval = {
			start: Math.max(startMs, dayStart),
			end: Math.min(endMs, dayEnd),
		}
		if (constrainedRange.start >= constrainedRange.end) {
			continue
		}

		let constrained = false
		let windows: TimeWindow[] = []

		const override = dateOverrides.get(dateKey)
		if (override) {
			constrained = true
			windows = copyWindowsFromOverride(override)
		} else if (indexedWeekly) {
			constrained = true
			const day = getDayOfWeekForDateKey(dateKey)
			windows = indexedWeekly[day] ?? []
		}

		if (!constrained) {
			continue
		}

		const availableIntervals = mergeIntervals(
			windows.map(window => toUtcIntervalForWindow(dateKey, window, timezone))
		)
		busyIntervals.push(...complementIntervals(constrainedRange, availableIntervals))
	}

	return mergeIntervals(busyIntervals).map(interval => ({
		start: new Date(interval.start),
		end: new Date(interval.end),
	}))
}

export type { WeeklyWindowsByDay }
