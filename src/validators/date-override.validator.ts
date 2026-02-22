import type { DateOverride, TimeWindow } from '../types/availability.types'

const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/

function parseTimeToMinutes(time: string | number, allowEndOfDay: boolean): number {
	if (typeof time === 'number') {
		if (!Number.isFinite(time)) {
			throw new Error('Time must be a finite number of minutes')
		}
		const max = allowEndOfDay ? 1440 : 1439
		if (time < 0 || time > max) {
			throw new Error(`Time minutes must be between 0 and ${max} (received ${time})`)
		}
		return time
	}

	if (time.length !== 5 || time[2] !== ':') {
		throw new Error(`Invalid time format: ${time}. Expected HH:mm`)
	}

	const [hoursStr, minutesStr] = time.split(':')
	const hours = Number.parseInt(hoursStr!, 10)
	const minutes = Number.parseInt(minutesStr!, 10)
	if (!Number.isFinite(hours) || !Number.isFinite(minutes)) {
		throw new Error(`Invalid time format: ${time}. Expected HH:mm`)
	}
	if (hours === 24 && minutes === 0 && allowEndOfDay) {
		return 1440
	}
	if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
		throw new Error(`Invalid time format: ${time}. Expected HH:mm (0<=HH<=23, 0<=MM<=59)`)
	}

	return hours * 60 + minutes
}

function validateDateKeyDatePortion(date: string): void {
	if (!DATE_KEY_REGEX.test(date)) {
		throw new Error(`Invalid date override key: ${date}. Expected YYYY-MM-DD`)
	}

	const [yearStr, monthStr, dayStr] = date.split('-')
	const year = Number.parseInt(yearStr!, 10)
	const month = Number.parseInt(monthStr!, 10)
	const day = Number.parseInt(dayStr!, 10)
	const parsed = new Date(Date.UTC(year, month - 1, day))

	if (
		parsed.getUTCFullYear() !== year ||
		parsed.getUTCMonth() !== month - 1 ||
		parsed.getUTCDate() !== day
	) {
		throw new Error(`Invalid date override key: ${date}. Date is not a valid calendar day`)
	}
}

function validateDateOverrideWindow(window: TimeWindow, index: number): void {
	const startMinutes = parseTimeToMinutes(window.start, false)
	const endMinutes = parseTimeToMinutes(window.end, true)

	if (startMinutes >= endMinutes) {
		throw new Error(
			`Date override window at index ${index}: start (${String(window.start)}) must be before end (${String(window.end)})`
		)
	}
}

export function validateDateOverrideDateKey(date: string): void {
	if (typeof date !== 'string') {
		throw new Error('Date override key must be a string in YYYY-MM-DD format')
	}
	validateDateKeyDatePortion(date)
}

export function validateDateOverride(override: DateOverride): void {
	if (!override || typeof override !== 'object') {
		throw new Error('Date override must be an object')
	}

	if (override.type === 'unavailable') {
		return
	}

	if (override.type !== 'custom') {
		throw new Error(`Invalid date override type: ${(override as { type?: string }).type ?? 'undefined'}`)
	}

	if (!Array.isArray(override.windows)) {
		throw new Error('Custom date override must include a windows array')
	}
	if (override.windows.length === 0) {
		throw new Error('Custom date override windows cannot be empty')
	}

	const intervals: Array<{ start: number; end: number; index: number }> = []
	for (let i = 0; i < override.windows.length; i++) {
		const window = override.windows[i]
		if (!window || typeof window !== 'object') {
			throw new Error(`Date override window at index ${i} must be an object`)
		}

		validateDateOverrideWindow(window, i)

		const start = parseTimeToMinutes(window.start, false)
		const end = parseTimeToMinutes(window.end, true)
		intervals.push({ start, end, index: i })
	}

	intervals.sort((a, b) => a.start - b.start)
	for (let i = 1; i < intervals.length; i++) {
		const previous = intervals[i - 1]!
		const current = intervals[i]!
		if (current.start < previous.end) {
			throw new Error(
				`Overlapping date override windows: window ${current.index} overlaps with window ${previous.index}`
			)
		}
	}
}
