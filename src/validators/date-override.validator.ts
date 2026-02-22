import type { DateOverrideRule } from '../types/availability.types'

const DATE_LOCAL_REGEX = /^\d{4}-\d{2}-\d{2}$/

function isValidTimeFormat(time: string): boolean {
	const timeRegex = /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/
	return timeRegex.test(time)
}

function parseTime(time: string | number): number {
	if (typeof time === 'number') return time
	const parts = time.split(':').map(Number)
	const hours = parts[0] ?? 0
	const minutes = parts[1] ?? 0
	return hours * 60 + minutes
}

export function validateDateLocal(dateLocal: string): void {
	if (!DATE_LOCAL_REGEX.test(dateLocal)) {
		throw new Error(`Invalid dateLocal "${dateLocal}". Expected YYYY-MM-DD format.`)
	}

	const [yearRaw, monthRaw, dayRaw] = dateLocal.split('-')
	const year = Number(yearRaw)
	const month = Number(monthRaw)
	const day = Number(dayRaw)
	const date = new Date(Date.UTC(year, month - 1, day))

	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day
	) {
		throw new Error(`Invalid dateLocal "${dateLocal}". Must be a real calendar date.`)
	}
}

export function validateDateOverrideRules(dateLocal: string, rules: DateOverrideRule[]): void {
	validateDateLocal(dateLocal)

	if (!Array.isArray(rules) || rules.length === 0) {
		throw new Error('Date override rules must be a non-empty array')
	}

	const normalizedAvailable: Array<{ start: number; end: number; index: number }> = []
	const normalizedUnavailable: Array<{ start: number; end: number; index: number }> = []

	for (let i = 0; i < rules.length; i++) {
		const rule = rules[i]
		if (!rule || typeof rule !== 'object') {
			throw new Error(`Date override rule at index ${i} must be an object`)
		}

		if (rule.dateLocal !== dateLocal) {
			throw new Error(
				`Date override rule at index ${i} has dateLocal "${rule.dateLocal}" but expected "${dateLocal}"`
			)
		}

		if (typeof rule.start === 'string' && !isValidTimeFormat(rule.start)) {
			throw new Error(`Date override rule at index ${i}: start must be in HH:mm format (e.g., "09:00")`)
		}
		if (typeof rule.end === 'string' && !isValidTimeFormat(rule.end)) {
			throw new Error(`Date override rule at index ${i}: end must be in HH:mm format (e.g., "17:00")`)
		}
		if (typeof rule.start === 'number' && (rule.start < 0 || rule.start >= 1440)) {
			throw new Error(`Date override rule at index ${i}: start must be between 0 and 1439 minutes`)
		}
		if (typeof rule.end === 'number' && (rule.end < 0 || rule.end >= 1440)) {
			throw new Error(`Date override rule at index ${i}: end must be between 0 and 1439 minutes`)
		}
		if (
			(typeof rule.start !== 'string' && typeof rule.start !== 'number') ||
			(typeof rule.end !== 'string' && typeof rule.end !== 'number')
		) {
			throw new Error(`Date override rule at index ${i}: start/end must be string (HH:mm) or number (minutes)`)
		}
		if (rule.isAvailable !== undefined && typeof rule.isAvailable !== 'boolean') {
			throw new Error(`Date override rule at index ${i}: isAvailable must be a boolean when provided`)
		}

		const startMinutes = parseTime(rule.start)
		const endMinutes = parseTime(rule.end)

		if (startMinutes >= endMinutes) {
			throw new Error(
				`Date override rule at index ${i}: start time (${rule.start}) must be before end time (${rule.end})`
			)
		}

		const normalizedRule = { start: startMinutes, end: endMinutes, index: i }
		if (rule.isAvailable === false) {
			normalizedUnavailable.push(normalizedRule)
		} else {
			normalizedAvailable.push(normalizedRule)
		}
	}

	const validateNoOverlap = (rulesByType: Array<{ start: number; end: number; index: number }>, typeLabel: string): void => {
		rulesByType.sort((a, b) => a.start - b.start)
		for (let i = 1; i < rulesByType.length; i++) {
			const prev = rulesByType[i - 1]!
			const current = rulesByType[i]!
			if (current.start < prev.end) {
				throw new Error(
					`Overlapping ${typeLabel} date override rules for ${dateLocal}: rule ${current.index} overlaps with rule ${prev.index}`
				)
			}
		}
	}

	validateNoOverlap(normalizedAvailable, 'available')
	validateNoOverlap(normalizedUnavailable, 'unavailable')
}
