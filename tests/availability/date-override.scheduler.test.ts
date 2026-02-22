import { describe, expect, test } from 'bun:test'
import { AvailabilityScheduler } from '../../src/availability/scheduler'
import type { WeeklyAvailability } from '../../src/types/availability.types'

function toIsoPairs(slots: Array<{ start: Date; end: Date }>): string[] {
	return slots.map(slot => `${slot.start.toISOString()}|${slot.end.toISOString()}`)
}

describe('AvailabilityScheduler Date Override', () => {
	test('supports set/get/remove/clear and protects internal state', () => {
		const scheduler = new AvailabilityScheduler()
		expect(() => scheduler.removeDateOverride('2024-01-15')).not.toThrow()

		scheduler.setDateOverride('2024-01-15', {
			type: 'custom',
			windows: [{ start: '09:00', end: '12:00' }],
		})
		const override = scheduler.getDateOverride('2024-01-15')
		expect(override).toBeDefined()
		expect(override?.type).toBe('custom')

		if (override?.type === 'custom') {
			override.windows[0]!.start = '01:00'
		}
		const unchanged = scheduler.getDateOverride('2024-01-15')
		expect(unchanged).toEqual({
			type: 'custom',
			windows: [{ start: '09:00', end: '12:00' }],
		})

		scheduler.removeDateOverride('2024-01-15')
		expect(scheduler.getDateOverride('2024-01-15')).toBeUndefined()

		scheduler.setDateOverride('2024-01-16', { type: 'unavailable' })
		scheduler.clearDateOverrides()
		expect(scheduler.getDateOverride('2024-01-16')).toBeUndefined()
	})

	test('setDateOverrides supports batch updates with last-write-wins', () => {
		const scheduler = new AvailabilityScheduler()

		scheduler.setDateOverrides([
			{ date: '2024-01-15', override: { type: 'custom', windows: [{ start: '09:00', end: '12:00' }] } },
			{ date: '2024-01-15', override: { type: 'unavailable' } },
		])

		expect(scheduler.getDateOverride('2024-01-15')).toEqual({ type: 'unavailable' })
	})

	test('custom date override replaces weekly availability for same date', () => {
		const weekly: WeeklyAvailability = {
			schedules: [{ days: ['monday'], start: '09:00', end: '17:00' }],
		}
		const scheduler = new AvailabilityScheduler(weekly, 'UTC')
		scheduler.setDateOverride('2024-01-15', {
			type: 'custom',
			windows: [{ start: '13:00', end: '15:00' }],
		})

		const slots = scheduler.findAvailableSlots(
			new Date('2024-01-15T08:00:00Z'),
			new Date('2024-01-15T18:00:00Z'),
			{ slotDuration: 60, slotSplit: 60 }
		)

		expect(toIsoPairs(slots)).toEqual([
			'2024-01-15T13:00:00.000Z|2024-01-15T14:00:00.000Z',
			'2024-01-15T14:00:00.000Z|2024-01-15T15:00:00.000Z',
		])
	})

	test('unavailable date override yields zero slots', () => {
		const weekly: WeeklyAvailability = {
			schedules: [{ days: ['monday'], start: '09:00', end: '17:00' }],
		}
		const scheduler = new AvailabilityScheduler(weekly, 'UTC')
		scheduler.setDateOverride('2024-01-15', { type: 'unavailable' })

		const slots = scheduler.findAvailableSlots(
			new Date('2024-01-15T09:00:00Z'),
			new Date('2024-01-15T17:00:00Z'),
			{ slotDuration: 60 }
		)
		expect(slots).toHaveLength(0)
	})

	test('removing override restores weekly behavior', () => {
		const weekly: WeeklyAvailability = {
			schedules: [{ days: ['monday'], start: '09:00', end: '11:00' }],
		}
		const scheduler = new AvailabilityScheduler(weekly, 'UTC')
		scheduler.setDateOverride('2024-01-15', { type: 'unavailable' })
		scheduler.removeDateOverride('2024-01-15')

		const slots = scheduler.findAvailableSlots(
			new Date('2024-01-15T08:00:00Z'),
			new Date('2024-01-15T12:00:00Z'),
			{ slotDuration: 60, slotSplit: 60 }
		)
		expect(toIsoPairs(slots)).toEqual([
			'2024-01-15T09:00:00.000Z|2024-01-15T10:00:00.000Z',
			'2024-01-15T10:00:00.000Z|2024-01-15T11:00:00.000Z',
		])
	})

	test('Policy B: override-only scheduling works when availability is undefined', () => {
		const scheduler = new AvailabilityScheduler(undefined, 'UTC')
		scheduler.setDateOverride('2024-01-15', {
			type: 'custom',
			windows: [{ start: '09:00', end: '11:00' }],
		})

		const slots = scheduler.findAvailableSlots(
			new Date('2024-01-15T00:00:00Z'),
			new Date('2024-01-15T23:59:59Z'),
			{ slotDuration: 60, slotSplit: 60 }
		)

		expect(toIsoPairs(slots)).toEqual([
			'2024-01-15T09:00:00.000Z|2024-01-15T10:00:00.000Z',
			'2024-01-15T10:00:00.000Z|2024-01-15T11:00:00.000Z',
		])
	})

	test('Policy B: unconstrained dates still behave like base scheduler', () => {
		const scheduler = new AvailabilityScheduler(undefined, 'UTC')
		scheduler.setDateOverride('2024-01-15', { type: 'unavailable' })

		const slots = scheduler.findAvailableSlots(
			new Date('2024-01-16T09:00:00Z'),
			new Date('2024-01-16T12:00:00Z'),
			{ slotDuration: 60, slotSplit: 60 }
		)

		expect(toIsoPairs(slots)).toEqual([
			'2024-01-16T09:00:00.000Z|2024-01-16T10:00:00.000Z',
			'2024-01-16T10:00:00.000Z|2024-01-16T11:00:00.000Z',
			'2024-01-16T11:00:00.000Z|2024-01-16T12:00:00.000Z',
		])
	})

	test('strict parity: standard and maxOverlaps=0 paths produce identical results with overrides', () => {
		const scheduler = new AvailabilityScheduler(undefined, 'UTC')
		scheduler.setDateOverride('2024-01-15', {
			type: 'custom',
			windows: [{ start: '09:00', end: '13:00' }],
		})
		scheduler.addBusyTime({ start: new Date('2024-01-15T10:00:00Z'), end: new Date('2024-01-15T11:00:00Z') })

		const base = scheduler.findAvailableSlots(
			new Date('2024-01-15T08:00:00Z'),
			new Date('2024-01-15T14:00:00Z'),
			{ slotDuration: 60, slotSplit: 60 }
		)
		const k0 = scheduler.findAvailableSlots(
			new Date('2024-01-15T08:00:00Z'),
			new Date('2024-01-15T14:00:00Z'),
			{ slotDuration: 60, slotSplit: 60, maxOverlaps: 0 }
		)

		expect(toIsoPairs(k0)).toEqual(toIsoPairs(base))
	})

	test('timezone date key is interpreted in scheduler timezone', () => {
		const scheduler = new AvailabilityScheduler(undefined, 'America/New_York')
		scheduler.setDateOverride('2024-01-15', {
			type: 'custom',
			windows: [{ start: '09:00', end: '10:00' }],
		})

		const slots = scheduler.findAvailableSlots(
			new Date('2024-01-15T12:00:00Z'),
			new Date('2024-01-15T16:00:00Z'),
			{ slotDuration: 60, slotSplit: 60 }
		)

		expect(toIsoPairs(slots)).toEqual(['2024-01-15T14:00:00.000Z|2024-01-15T15:00:00.000Z'])
	})
})
