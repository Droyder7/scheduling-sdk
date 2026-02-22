import { describe, expect, test } from 'bun:test'
import { validateDateOverride, validateDateOverrideDateKey } from '../../src/validators/date-override.validator'

describe('Date Override Validator', () => {
	describe('validateDateOverrideDateKey', () => {
		test('accepts valid YYYY-MM-DD keys', () => {
			expect(() => validateDateOverrideDateKey('2024-01-15')).not.toThrow()
			expect(() => validateDateOverrideDateKey('2024-02-29')).not.toThrow()
		})

		test('rejects invalid key formats', () => {
			expect(() => validateDateOverrideDateKey('2024-1-15')).toThrow()
			expect(() => validateDateOverrideDateKey('15-01-2024')).toThrow()
			expect(() => validateDateOverrideDateKey('2024/01/15')).toThrow()
		})

		test('rejects invalid calendar dates', () => {
			expect(() => validateDateOverrideDateKey('2024-02-30')).toThrow()
			expect(() => validateDateOverrideDateKey('2023-02-29')).toThrow()
		})
	})

	describe('validateDateOverride', () => {
		test('accepts unavailable overrides', () => {
			expect(() => validateDateOverride({ type: 'unavailable' })).not.toThrow()
		})

		test('accepts valid custom overrides', () => {
			expect(() =>
				validateDateOverride({
					type: 'custom',
					windows: [
						{ start: '09:00', end: '12:00' },
						{ start: 13 * 60, end: '17:00' },
					],
				})
			).not.toThrow()
		})

		test('rejects custom override with empty windows', () => {
			expect(() => validateDateOverride({ type: 'custom', windows: [] })).toThrow('cannot be empty')
		})

		test('rejects invalid time windows', () => {
			expect(() =>
				validateDateOverride({
					type: 'custom',
					windows: [{ start: '17:00', end: '09:00' }],
				})
			).toThrow('must be before end')

			expect(() =>
				validateDateOverride({
					type: 'custom',
					windows: [{ start: '24:00', end: '24:00' }],
				})
			).toThrow()
		})

		test('rejects overlapping windows', () => {
			expect(() =>
				validateDateOverride({
					type: 'custom',
					windows: [
						{ start: '09:00', end: '12:00' },
						{ start: '11:30', end: '13:00' },
					],
				})
			).toThrow('Overlapping date override windows')
		})

		test('accepts 24:00 end of day for end time', () => {
			expect(() =>
				validateDateOverride({
					type: 'custom',
					windows: [{ start: '23:00', end: '24:00' }],
				})
			).not.toThrow()
		})
	})
})
