import { Scheduler } from '../core/scheduler'
import { weeklyAvailabilityToBusyTimes } from '../helpers/availability/converter'
import { convertTimeStringToUTC } from '../helpers/time/timezone'
import type { AvailabilityOverrideDay, DateOverrideRule, WeeklyAvailability } from '../types/availability.types'
import type { BusyTime, SchedulingOptions, TimeSlot } from '../types/scheduling.types'
import { validateWeeklyAvailability } from '../validators/availability.validator'
import { validateDateLocal, validateDateOverrideRules } from '../validators/date-override.validator'
import { validateOptions } from '../validators/options.validator'

/**
 * Enhanced scheduler that combines weekly availability patterns with traditional busy time management.
 * Allows you to define recurring weekly schedules while still supporting one-off busy times.
 *
 * @example
 * ```typescript
 * // Create scheduler with business hours
 * const availability = {
 *   schedules: [
 *     { days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], start: '09:00', end: '17:00' }
 *   ]
 * }
 * const scheduler = new AvailabilityScheduler(availability)
 *
 * // Add a one-off meeting
 * scheduler.addBusyTime({
 *   start: new Date('2024-01-15T14:00:00Z'),
 *   end: new Date('2024-01-15T15:30:00Z')
 * })
 *
 * // Find available slots
 * const slots = scheduler.findAvailableSlots(startDate, endDate, options)
 * ```
 */
export class AvailabilityScheduler {
	private scheduler: Scheduler
	private availability?: WeeklyAvailability
	private timezone: string
	private availabilityOverrideDays: Map<string, AvailabilityOverrideDay>
	private dateOverrideRules: Map<string, DateOverrideRule[]>
	private weeklyBusyTimesCache: Map<number, BusyTime[]>
	private readonly localDateFormatter: Intl.DateTimeFormat

	/**
	 * Creates a new AvailabilityScheduler with optional weekly availability pattern and existing busy times.
	 *
	 * @param availability - Optional weekly availability pattern defining when slots are available
	 * @param timezone - IANA timezone identifier (e.g., "America/New_York"). Defaults to UTC.
	 * @param existingBusyTimes - Optional array of existing busy times to include
	 *
	 * @throws {Error} If the availability pattern or timezone is invalid
	 *
	 * @example
	 * ```typescript
	 * // Create with availability and timezone
	 * const scheduler = new AvailabilityScheduler({
	 *   schedules: [{ days: ['monday'], start: '09:00', end: '17:00' }]
	 * }, 'America/New_York')
	 *
	 * // Create with availability, timezone, and existing busy times
	 * const busyTimes = [{ start: new Date('2024-01-01T10:00:00Z'), end: new Date('2024-01-01T11:00:00Z') }]
	 * const scheduler = new AvailabilityScheduler(availability, 'Europe/London', busyTimes)
	 *
	 * // Create empty scheduler (behaves like standard Scheduler)
	 * const scheduler = new AvailabilityScheduler()
	 * ```
	 */
	constructor(availability?: WeeklyAvailability, timezone?: string, existingBusyTimes: BusyTime[] = []) {
		validateWeeklyAvailability(availability)
		this.availability = availability ? this.cloneWeeklyAvailability(availability) : undefined
		this.timezone = this.resolveAndValidateTimezone(timezone)
		this.scheduler = new Scheduler(existingBusyTimes)
		this.availabilityOverrideDays = new Map()
		this.dateOverrideRules = new Map()
		this.weeklyBusyTimesCache = new Map()
		this.localDateFormatter = new Intl.DateTimeFormat('en-CA', {
			timeZone: this.timezone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
		})
	}

	/**
	 * Sets or updates the weekly availability pattern.
	 * This completely replaces any existing availability pattern.
	 *
	 * @param availability - The new weekly availability pattern
	 *
	 * @throws {Error} If the availability pattern is invalid
	 *
	 * @example
	 * ```typescript
	 * // Set initial availability
	 * scheduler.setAvailability({
	 *   schedules: [
	 *     { days: ['monday', 'tuesday'], start: '09:00', end: '17:00' }
	 *   ]
	 * })
	 *
	 * // Update to different schedule
	 * scheduler.setAvailability({
	 *   schedules: [
	 *     { days: ['monday', 'tuesday', 'wednesday'], start: '08:00', end: '16:00' }
	 *   ]
	 * })
	 * ```
	 */
	setAvailability(availability: WeeklyAvailability): void {
		validateWeeklyAvailability(availability)
		this.availability = this.cloneWeeklyAvailability(availability)
		this.invalidateWeeklyBusyTimesCache()
	}

	/**
	 * Returns the current weekly availability pattern.
	 *
	 * @returns The current availability pattern, or undefined if none is set
	 *
	 * @example
	 * ```typescript
	 * const currentAvailability = scheduler.getAvailability()
	 * if (currentAvailability) {
	 *   console.log(`Found ${currentAvailability.schedules.length} schedules`)
	 * } else {
	 *   console.log('No availability pattern set')
	 * }
	 * ```
	 */
	getAvailability(): WeeklyAvailability | undefined {
		return this.availability ? this.cloneWeeklyAvailability(this.availability) : undefined
	}

	/**
	 * Sets custom availability windows for one local date.
	 * This creates or updates an override marker for the date and replaces any existing override windows.
	 * The date override fully replaces weekly availability for that date.
	 *
	 * Note: if all provided windows are `isAvailable: false`, the date has no available windows and is treated
	 * as fully unavailable for slot generation.
	 *
	 * @param dateLocal - Local date in YYYY-MM-DD format (interpreted in scheduler timezone)
	 * @param windows - One or more same-day availability windows
	 *
	 * @throws {Error} If date format is invalid, windows are invalid, or windows overlap
	 */
	setDateOverride(
		dateLocal: string,
		windows: Array<{ start: string | number; end: string | number; isAvailable?: boolean }>
	): void {
		const rules: DateOverrideRule[] = windows.map(window => ({
			dateLocal,
			start: window.start,
			end: window.end,
			isAvailable: window.isAvailable,
		}))
		validateDateOverrideRules(dateLocal, rules)

		this.availabilityOverrideDays.set(dateLocal, { dateLocal, isFullDayUnavailable: false })
		this.dateOverrideRules.set(
			dateLocal,
			rules.map(rule => ({ ...rule }))
		)
	}

	/**
	 * Sets a date override as fully unavailable.
	 * This creates or updates an override marker and clears override windows for that date.
	 *
	 * @param dateLocal - Local date in YYYY-MM-DD format (interpreted in scheduler timezone)
	 * @throws {Error} If date format is invalid
	 */
	setDateOverrideUnavailable(dateLocal: string): void {
		validateDateLocal(dateLocal)
		this.availabilityOverrideDays.set(dateLocal, { dateLocal, isFullDayUnavailable: true })
		this.dateOverrideRules.delete(dateLocal)
	}

	/**
	 * Sets multiple date overrides in one operation.
	 * Validates all entries first, then applies updates to avoid partial mutations.
	 *
	 * Rules:
	 * - If `isFullDayUnavailable` is true, windows are ignored and the date becomes fully unavailable.
	 * - If windows are omitted or empty, the marker is kept but ignored during slot generation and weekly rules apply.
	 * - Otherwise windows are validated and set with the same behavior as `setDateOverride`.
	 */
	setDateOverrides(
		overrides: Array<{
			dateLocal: string
			isFullDayUnavailable?: boolean
			windows?: Array<{ start: string | number; end: string | number; isAvailable?: boolean }>
		}>
	): void {
		if (!Array.isArray(overrides)) {
			throw new Error('Date overrides must be an array')
		}

		const normalized: Array<
			| { dateLocal: string; mode: 'full-day-unavailable' }
			| { dateLocal: string; mode: 'fallback-to-weekly' }
			| { dateLocal: string; mode: 'windows'; rules: DateOverrideRule[] }
		> = []

		for (const override of overrides) {
			if (!override || typeof override !== 'object') {
				throw new Error('Each date override must be an object')
			}

			validateDateLocal(override.dateLocal)

			if (override.isFullDayUnavailable === true) {
				normalized.push({ dateLocal: override.dateLocal, mode: 'full-day-unavailable' })
				continue
			}

			const windows = override.windows ?? []
			if (windows.length === 0) {
				normalized.push({ dateLocal: override.dateLocal, mode: 'fallback-to-weekly' })
				continue
			}

			const rules: DateOverrideRule[] = windows.map(window => ({
				dateLocal: override.dateLocal,
				start: window.start,
				end: window.end,
				isAvailable: window.isAvailable,
			}))
			validateDateOverrideRules(override.dateLocal, rules)
			normalized.push({ dateLocal: override.dateLocal, mode: 'windows', rules })
		}

		for (const item of normalized) {
			if (item.mode === 'full-day-unavailable') {
				this.availabilityOverrideDays.set(item.dateLocal, {
					dateLocal: item.dateLocal,
					isFullDayUnavailable: true,
				})
				this.dateOverrideRules.delete(item.dateLocal)
				continue
			}

			if (item.mode === 'fallback-to-weekly') {
				this.availabilityOverrideDays.set(item.dateLocal, {
					dateLocal: item.dateLocal,
					isFullDayUnavailable: false,
				})
				this.dateOverrideRules.delete(item.dateLocal)
				continue
			}

			this.availabilityOverrideDays.set(item.dateLocal, {
				dateLocal: item.dateLocal,
				isFullDayUnavailable: false,
			})
			this.dateOverrideRules.set(
				item.dateLocal,
				item.rules.map(rule => ({ ...rule }))
			)
		}
	}

	/**
	 * Removes a date override marker and its windows for the specified local date.
	 * After removal, weekly availability applies again for that date.
	 *
	 * @param dateLocal - Local date in YYYY-MM-DD format (interpreted in scheduler timezone)
	 * @throws {Error} If date format is invalid
	 */
	removeDateOverride(dateLocal: string): void {
		validateDateLocal(dateLocal)
		this.availabilityOverrideDays.delete(dateLocal)
		this.dateOverrideRules.delete(dateLocal)
	}

	/**
	 * Clears all date overrides.
	 */
	clearDateOverrides(): void {
		this.availabilityOverrideDays.clear()
		this.dateOverrideRules.clear()
	}

	/**
	 * Returns the date override state for one date, if present.
	 *
	 * @param dateLocal - Local date in YYYY-MM-DD format
	 */
	getDateOverride(
		dateLocal: string
	): { overrideDay: AvailabilityOverrideDay; overrideRules: DateOverrideRule[] } | undefined {
		validateDateLocal(dateLocal)
		const overrideDay = this.availabilityOverrideDays.get(dateLocal)
		if (!overrideDay) return undefined

		const overrideRules = this.dateOverrideRules.get(dateLocal) ?? []
		return {
			overrideDay: { ...overrideDay },
			overrideRules: overrideRules.map(rule => ({ ...rule })),
		}
	}

	/**
	 * Returns all date override markers and rules.
	 * This mirrors the internal storage model of separate override days and date-scoped rules.
	 */
	getDateOverrides(): { overrideDays: AvailabilityOverrideDay[]; overrideRules: DateOverrideRule[] } {
		const overrideDays = Array.from(this.availabilityOverrideDays.values()).map(day => ({ ...day }))
		const overrideRules = Array.from(this.dateOverrideRules.values())
			.flat()
			.map(rule => ({ ...rule }))
		return { overrideDays, overrideRules }
	}

	/**
	 * Adds a single busy time that will be combined with availability-based restrictions.
	 * Use this for one-off appointments, meetings, or exceptions to the regular schedule.
	 *
	 * @param busyTime - The busy time to add
	 *
	 * @example
	 * ```typescript
	 * // Block out a specific appointment
	 * scheduler.addBusyTime({
	 *   start: new Date('2024-01-15T14:00:00Z'),
	 *   end: new Date('2024-01-15T15:30:00Z')
	 * })
	 *
	 * // Block out a vacation day
	 * scheduler.addBusyTime({
	 *   start: new Date('2024-01-20T00:00:00Z'),
	 *   end: new Date('2024-01-21T00:00:00Z')
	 * })
	 * ```
	 */
	addBusyTime(busyTime: BusyTime): void {
		this.scheduler.addBusyTimes([busyTime])
	}

	/**
	 * Adds multiple busy times at once that will be combined with availability-based restrictions.
	 * More efficient than calling addBusyTime multiple times.
	 *
	 * @param busyTimes - Array of busy times to add
	 *
	 * @example
	 * ```typescript
	 * const appointments = [
	 *   { start: new Date('2024-01-15T10:00:00Z'), end: new Date('2024-01-15T11:00:00Z') },
	 *   { start: new Date('2024-01-15T15:00:00Z'), end: new Date('2024-01-15T16:00:00Z') },
	 *   { start: new Date('2024-01-16T09:00:00Z'), end: new Date('2024-01-16T10:30:00Z') }
	 * ]
	 * scheduler.addBusyTimes(appointments)
	 * ```
	 */
	addBusyTimes(busyTimes: BusyTime[]): void {
		this.scheduler.addBusyTimes(busyTimes)
	}

	/**
	 * Removes all manually added busy times.
	 * Does NOT affect availability-based busy times from the weekly pattern.
	 *
	 * @example
	 * ```typescript
	 * // Add some appointments
	 * scheduler.addBusyTime(appointment1)
	 * scheduler.addBusyTime(appointment2)
	 *
	 * // Clear all manual busy times (availability pattern still applies)
	 * scheduler.clearBusyTimes()
	 *
	 * // Now only availability-based restrictions remain
	 * const slots = scheduler.findAvailableSlots(start, end, options)
	 * ```
	 */
	clearBusyTimes(): void {
		this.scheduler.clearBusyTimes()
	}

	/**
	 * Returns all manually added busy times.
	 * Does NOT include busy times generated from the availability pattern.
	 *
	 * @returns Array of manually added busy times
	 *
	 * @example
	 * ```typescript
	 * const manualBusyTimes = scheduler.getBusyTimes()
	 * console.log(`${manualBusyTimes.length} manual appointments`)
	 *
	 * // This does not include busy times from availability pattern
	 * // To see all effective busy times, use findAvailableSlots and check gaps
	 * ```
	 */
	getBusyTimes(): BusyTime[] {
		return this.scheduler.getBusyTimes()
	}

	/**
	 * Finds available time slots within the specified range, considering both availability patterns and manually added busy times.
	 *
	 * If no availability pattern is set, behaves like the standard Scheduler.
	 * If availability is set, only returns slots within available periods defined by the weekly pattern.
	 *
	 * @param startTime - Start of the search range
	 * @param endTime - End of the search range
	 * @param options - Slot generation options (duration, split, offset, padding)
	 *
	 * @returns Array of available time slots (sorted by start time ascending)
	 *
	 * @throws {Error} If time range or options are invalid
	 *
	 * @example
	 * ```typescript
	 * // Find 1-hour slots with no overlap (traditional behavior)
	 * const slots = scheduler.findAvailableSlots(
	 *   new Date('2024-01-15T08:00:00Z'),
	 *   new Date('2024-01-15T18:00:00Z'),
	 *   {
	 *     slotDuration: 60,      // 60-minute slots
	 *     slotSplit: 60,         // No overlap (slots start every 60 minutes)
	 *     padding: 15            // 15-minute buffer around busy times
	 *   }
	 * )
	 *
	 * // Find slots allowing single overlap (K-overlaps with K=1)
	 * const overlappingSlots = scheduler.findAvailableSlots(
	 *   new Date('2024-01-15T09:00:00Z'),
	 *   new Date('2024-01-15T17:00:00Z'),
	 *   {
	 *     slotDuration: 30,      // 30-minute slots
	 *     slotSplit: 15,         // Slots start every 15 minutes
	 *     maxOverlaps: 1         // Allow up to 1 overlapping busy time
	 *   }
	 * )
	 *
	 * // Multi-day search with flexible scheduling (allow 2 overlaps)
	 * const weekSlots = scheduler.findAvailableSlots(
	 *   new Date('2024-01-15T00:00:00Z'),  // Monday
	 *   new Date('2024-01-19T23:59:59Z'),  // Friday
	 *   {
	 *     slotDuration: 60,
	 *     slotSplit: 60,
	 *     maxOverlaps: 2         // Allow up to 2 overlapping appointments
	 *   }
	 * )
	 *
	 * // Timezone-aware scheduling with overlaps
	 * const timezoneSlots = scheduler.findAvailableSlots(
	 *   new Date('2024-01-15T08:00:00Z'),
	 *   new Date('2024-01-15T18:00:00Z'),
	 *   {
	 *     slotDuration: 45,
	 *     padding: 10,
	 *     maxOverlaps: 1,        // Allow single overlap
	 *     // Availability pattern respects scheduler's timezone
	 *     // Manual busy times + availability restrictions combined
	 *   }
	 * )
	 * ```
	 */
	findAvailableSlots(startTime: Date, endTime: Date, options: SchedulingOptions): TimeSlot[] {
		// Normalize options to ensure timezone is present when earliest/latest are provided
		const needsTimezone = options.earliestTime !== undefined || options.latestTime !== undefined
		const normalizedOptions: SchedulingOptions = needsTimezone
			? { ...options, timezone: options.timezone ?? this.timezone }
			: options

		// Validate options early
		validateOptions(normalizedOptions)

		if (!this.availability && this.availabilityOverrideDays.size === 0) {
			return this.scheduler.findAvailableSlots(startTime, endTime, normalizedOptions)
		}

		// Generate availability-based busy times for the requested range
		const availabilityBusyTimes = this.generateAvailabilityBusyTimes(startTime, endTime)
		const manualBusyTimes = this.scheduler.getBusyTimes()

		// Traditional approach: create temporary scheduler
		const allBusyTimes = [...manualBusyTimes, ...availabilityBusyTimes]
		const tempScheduler = new Scheduler(allBusyTimes)
		return tempScheduler.findAvailableSlots(startTime, endTime, normalizedOptions)
	}

	/**
	 * Resolves and validates the timezone using fallback logic.
	 * Priority: provided timezone > environment variable > UTC
	 *
	 * @param timezone - Optional timezone to validate
	 * @returns Validated timezone string
	 * @throws {Error} If timezone is invalid
	 * @private
	 */
	private resolveAndValidateTimezone(timezone?: string): string {
		if (timezone !== undefined) {
			return this.validateTimezone(timezone)
		}
		const fallbackTimezone = process.env.SCHEDULING_TIMEZONE || 'UTC'
		return fallbackTimezone === 'UTC' ? fallbackTimezone : this.validateTimezone(fallbackTimezone)
	}

	/**
	 * Validates a timezone string using Intl.DateTimeFormat.
	 *
	 * @param timezone - Timezone to validate
	 * @returns The validated timezone
	 * @throws {Error} If timezone is invalid
	 * @private
	 */
	private validateTimezone(timezone: string): string {
		if (timezone === '') {
			throw new Error(`Invalid timezone: ${timezone}. Must be a valid IANA timezone identifier.`)
		}

		try {
			new Intl.DateTimeFormat('en-US', { timeZone: timezone })
			return timezone
		} catch {
			throw new Error(`Invalid timezone: ${timezone}. Must be a valid IANA timezone identifier.`)
		}
	}

	/**
	 * Generates busy times from availability patterns for the given time range.
	 *
	 * @param startTime - Start of the search range
	 * @param endTime - End of the search range
	 * @returns Array of busy times representing unavailable periods
	 * @private
	 */
	private generateAvailabilityBusyTimes(startTime: Date, endTime: Date): BusyTime[] {
		const weeklyBusyTimes = this.availability
			? this.generateWeeklyAvailabilityBusyTimes(startTime, endTime)
			: []
		if (this.availabilityOverrideDays.size === 0) {
			return weeklyBusyTimes
		}

		const applicableOverrides: Array<{
			dateLocal: string
			overrideDay: AvailabilityOverrideDay
			effectiveRange: { start: Date; end: Date }
		}> = []
		const overrideRanges: BusyTime[] = []

		for (const dateLocal of this.listLocalDatesInRange(startTime, endTime)) {
			const overrideDay = this.availabilityOverrideDays.get(dateLocal)
			if (!overrideDay) continue
			if (!overrideDay.isFullDayUnavailable && (this.dateOverrideRules.get(dateLocal)?.length ?? 0) === 0) {
				continue
			}

			const localDayRange = this.getUtcRangeForLocalDate(dateLocal)
			const effectiveRange = this.intersectRanges(localDayRange.start, localDayRange.end, startTime, endTime)
			if (!effectiveRange) continue

			applicableOverrides.push({ dateLocal, overrideDay, effectiveRange })
			overrideRanges.push({ start: effectiveRange.start, end: effectiveRange.end })
		}

		// Override precedence: remove weekly-derived busy segments for all overridden dates in one pass.
		const effectiveBusyTimes = this.subtractRangesFromBusyTimes(weeklyBusyTimes, overrideRanges)

		for (const { dateLocal, overrideDay, effectiveRange } of applicableOverrides) {
			const overrideBusyTimes = this.computeOverrideBusyTimes(dateLocal, overrideDay, effectiveRange.start, effectiveRange.end)
			effectiveBusyTimes.push(...overrideBusyTimes)
		}

		return effectiveBusyTimes
	}

	private generateWeeklyAvailabilityBusyTimes(startTime: Date, endTime: Date): BusyTime[] {
		const firstWeekStart = this.getMonday(startTime)
		const lastWeekStart = this.getMonday(endTime)
		const allBusyTimes: BusyTime[] = []

		for (
			let weekStart = new Date(firstWeekStart);
			weekStart <= lastWeekStart;
			weekStart.setDate(weekStart.getDate() + 7)
		) {
			const weekStartKey = weekStart.getTime()
			const cached = this.weeklyBusyTimesCache.get(weekStartKey)
			const weekBusyTimes = cached
				? cached.map(interval => ({ start: new Date(interval.start), end: new Date(interval.end) }))
				: weeklyAvailabilityToBusyTimes(this.availability!, new Date(weekStart), this.timezone)

			if (!cached) {
				this.weeklyBusyTimesCache.set(
					weekStartKey,
					weekBusyTimes.map(interval => ({ start: new Date(interval.start), end: new Date(interval.end) }))
				)
			}

			const filteredBusyTimes = this.filterBusyTimesToRange(weekBusyTimes, startTime, endTime)
			allBusyTimes.push(...filteredBusyTimes)
		}

		return allBusyTimes
	}

	private computeOverrideBusyTimes(
		dateLocal: string,
		overrideDay: AvailabilityOverrideDay,
		rangeStart: Date,
		rangeEnd: Date
	): BusyTime[] {
		if (overrideDay.isFullDayUnavailable) {
			return [{ start: new Date(rangeStart), end: new Date(rangeEnd) }]
		}

		const localDayRange = this.getUtcRangeForLocalDate(dateLocal)
		const dateRules = this.dateOverrideRules.get(dateLocal) ?? []
		if (dateRules.length === 0) {
			return [{ start: new Date(rangeStart), end: new Date(rangeEnd) }]
		}

		const localDateParts = this.parseDateLocal(dateLocal)
		const localDate = this.createLocalDateFromParts(localDateParts.year, localDateParts.month, localDateParts.day)
		const nextLocalDate = this.createLocalDateFromParts(localDateParts.year, localDateParts.month, localDateParts.day + 1)

		const availableRules = dateRules.filter(rule => rule.isAvailable !== false)
		const unavailableRules = dateRules.filter(rule => rule.isAvailable === false)
		if (availableRules.length === 0) {
			return [{ start: new Date(rangeStart), end: new Date(rangeEnd) }]
		}

		const availabilityIntervals = availableRules.map(rule => this.convertRuleToUtcInterval(rule, localDate, nextLocalDate))
		const unavailableIntervals = unavailableRules.map(rule => this.convertRuleToUtcInterval(rule, localDate, nextLocalDate))

		const mergedAvailability = this.mergeIntervals(availabilityIntervals)
		const busyForLocalDay = this.complementIntervals(localDayRange.start, localDayRange.end, mergedAvailability)
		const combinedBusy = this.mergeIntervals([...busyForLocalDay, ...unavailableIntervals])
		return this.filterBusyTimesToRange(combinedBusy, rangeStart, rangeEnd)
	}

	private convertRuleToUtcInterval(rule: DateOverrideRule, localDate: Date, nextLocalDate: Date): BusyTime {
		const start = convertTimeStringToUTC(rule.start, localDate, this.timezone)

		let end: Date
		const endIsEndOfDay = this.toMinutes(rule.end) === 1439
		if (endIsEndOfDay && this.timezone !== 'UTC') {
			end = convertTimeStringToUTC('00:00', nextLocalDate, this.timezone)
		} else {
			end = convertTimeStringToUTC(rule.end, localDate, this.timezone)
		}

		return { start, end }
	}

	private mergeIntervals(intervals: BusyTime[]): BusyTime[] {
		if (intervals.length === 0) return []
		const sorted = intervals
			.map(interval => ({ start: new Date(interval.start), end: new Date(interval.end) }))
			.sort((a, b) => a.start.getTime() - b.start.getTime())

		const merged: BusyTime[] = [sorted[0]!]
		for (let i = 1; i < sorted.length; i++) {
			const current = sorted[i]!
			const last = merged[merged.length - 1]!
			if (current.start.getTime() <= last.end.getTime()) {
				if (current.end.getTime() > last.end.getTime()) {
					last.end = current.end
				}
			} else {
				merged.push(current)
			}
		}
		return merged
	}

	private complementIntervals(start: Date, end: Date, availabilityIntervals: BusyTime[]): BusyTime[] {
		const busy: BusyTime[] = []
		let cursor = start.getTime()
		const rangeEnd = end.getTime()

		for (const availability of availabilityIntervals) {
			const s = Math.max(availability.start.getTime(), start.getTime())
			const e = Math.min(availability.end.getTime(), rangeEnd)
			if (s >= e) continue

			if (cursor < s) {
				busy.push({ start: new Date(cursor), end: new Date(s) })
			}
			cursor = Math.max(cursor, e)
			if (cursor >= rangeEnd) break
		}

		if (cursor < rangeEnd) {
			busy.push({ start: new Date(cursor), end: new Date(rangeEnd) })
		}
		return busy
	}

	private subtractRangesFromBusyTimes(busyTimes: BusyTime[], ranges: BusyTime[]): BusyTime[] {
		if (ranges.length === 0) {
			return busyTimes.map(busy => ({ start: new Date(busy.start), end: new Date(busy.end) }))
		}

		const mergedRanges = this.mergeIntervals(ranges)
		const sortedBusyTimes = this.mergeIntervals(busyTimes)
		const out: BusyTime[] = []
		let rangeIndex = 0

		for (const busy of sortedBusyTimes) {
			let segmentStart = busy.start.getTime()
			const segmentEnd = busy.end.getTime()

			while (rangeIndex < mergedRanges.length && mergedRanges[rangeIndex]!.end.getTime() <= segmentStart) {
				rangeIndex++
			}

			let currentRangeIndex = rangeIndex
			while (currentRangeIndex < mergedRanges.length) {
				const currentRange = mergedRanges[currentRangeIndex]!
				const rangeStart = currentRange.start.getTime()
				const rangeEnd = currentRange.end.getTime()

				if (rangeStart >= segmentEnd) break

				if (segmentStart < rangeStart) {
					out.push({ start: new Date(segmentStart), end: new Date(Math.min(rangeStart, segmentEnd)) })
				}

				segmentStart = Math.max(segmentStart, rangeEnd)
				if (segmentStart >= segmentEnd) break

				currentRangeIndex++
			}

			if (segmentStart < segmentEnd) {
				out.push({ start: new Date(segmentStart), end: new Date(segmentEnd) })
			}
		}

		return out
	}

	private intersectRanges(
		aStart: Date,
		aEnd: Date,
		bStart: Date,
		bEnd: Date
	): { start: Date; end: Date } | undefined {
		const start = new Date(Math.max(aStart.getTime(), bStart.getTime()))
		const end = new Date(Math.min(aEnd.getTime(), bEnd.getTime()))
		return start < end ? { start, end } : undefined
	}

	private getUtcRangeForLocalDate(dateLocal: string): { start: Date; end: Date } {
		const { year, month, day } = this.parseDateLocal(dateLocal)
		const localDate = this.createLocalDateFromParts(year, month, day)
		const nextLocalDate = this.createLocalDateFromParts(year, month, day + 1)
		return {
			start: convertTimeStringToUTC('00:00', localDate, this.timezone),
			end: convertTimeStringToUTC('00:00', nextLocalDate, this.timezone),
		}
	}

	private parseDateLocal(dateLocal: string): { year: number; month: number; day: number } {
		const [yearRaw, monthRaw, dayRaw] = dateLocal.split('-')
		const year = Number(yearRaw)
		const month = Number(monthRaw)
		const day = Number(dayRaw)
		return { year, month, day }
	}

	private createLocalDateFromParts(year: number, month: number, day: number): Date {
		// Intentionally uses local Date constructor because convertTimeStringToUTC consumes
		// local calendar getters (getFullYear/getMonth/getDate) to build wall-clock dates.
		return new Date(year, month - 1, day)
	}

	private toMinutes(time: string | number): number {
		if (typeof time === 'number') return time
		const [hoursRaw, minutesRaw] = time.split(':')
		const hours = Number(hoursRaw)
		const minutes = Number(minutesRaw)
		return hours * 60 + minutes
	}

	private listLocalDatesInRange(startTime: Date, endTime: Date): string[] {
		const startLocal = this.getLocalDateForUtcInstant(startTime)
		const endLocal = this.getLocalDateForUtcInstant(endTime)

		const { year: startYear, month: startMonth, day: startDay } = this.parseDateLocal(startLocal)
		const { year: endYear, month: endMonth, day: endDay } = this.parseDateLocal(endLocal)

		const cursor = new Date(Date.UTC(startYear, startMonth - 1, startDay))
		const endCursor = new Date(Date.UTC(endYear, endMonth - 1, endDay))
		const dates: string[] = []

		while (cursor <= endCursor) {
			const year = cursor.getUTCFullYear()
			const month = String(cursor.getUTCMonth() + 1).padStart(2, '0')
			const day = String(cursor.getUTCDate()).padStart(2, '0')
			dates.push(`${year}-${month}-${day}`)
			cursor.setUTCDate(cursor.getUTCDate() + 1)
		}

		return dates
	}

	private getLocalDateForUtcInstant(date: Date): string {
		return this.localDateFormatter.format(date)
	}

	private invalidateWeeklyBusyTimesCache(): void {
		this.weeklyBusyTimesCache.clear()
	}

	private cloneWeeklyAvailability(availability: WeeklyAvailability): WeeklyAvailability {
		return {
			schedules: availability.schedules.map(schedule => ({
				days: [...schedule.days],
				start: schedule.start,
				end: schedule.end,
			})),
		}
	}

	/**
	 * Filters busy times to only include portions that intersect with the given range.
	 *
	 * @param busyTimes - Busy times to filter
	 * @param startTime - Start of the range
	 * @param endTime - End of the range
	 * @returns Filtered busy times clipped to the range
	 * @private
	 */
	private filterBusyTimesToRange(busyTimes: BusyTime[], startTime: Date, endTime: Date): BusyTime[] {
		return busyTimes
			.filter(busyTime => busyTime.start < endTime && busyTime.end > startTime)
			.map(busyTime => ({
				start: new Date(Math.max(busyTime.start.getTime(), startTime.getTime())),
				end: new Date(Math.min(busyTime.end.getTime(), endTime.getTime())),
			}))
	}

	/**
	 * Gets the Monday of the week containing the given date.
	 * Used internally for week-based availability processing.
	 *
	 * @param date - Any date within the week
	 * @returns The Monday (start of day) for that week
	 * @private
	 */
	private getMonday(date: Date): Date {
		const day = date.getUTCDay()
		const diff = day === 0 ? -6 : 1 - day // Sunday = 0, Monday = 1
		const monday = new Date(date)
		monday.setUTCDate(date.getUTCDate() + diff)
		monday.setUTCHours(0, 0, 0, 0)
		return monday
	}

}
