# Scheduling SDK Implementation Guide (Schema-Based)

This guide shows how to implement `scheduling-sdk` in an app that uses the schema in `docs/spec/schema.ts`.

## 1. Architecture Mapping

Use this mapping between DB tables and SDK concepts:

- `users.timezone` -> `AvailabilityScheduler` constructor timezone.
- `availability_rules` with `type = WEEKLY` -> `WeeklyAvailability.schedules`.
- `availability_override_days` + `availability_rules` with `type = DATE_OVERRIDE` -> `setDateOverride(...)` or `setDateOverrideUnavailable(...)`.
- `bookings` (`CONFIRMED`) -> `BusyTime[]` via `addBusyTimes(...)`.
- `event_types` -> slot options (`slotDuration`) and booking padding strategy.

## 2. Data Loading Strategy

For one host + event type + query range:

1. Load host timezone from `users`.
2. Load weekly rules (`availability_rules.type = WEEKLY`).
3. Load date override markers (`availability_override_days`) for dates intersecting local query range.
4. Load override windows (`availability_rules.type = DATE_OVERRIDE`) for those same local dates.
5. Load confirmed bookings overlapping `[startUtc, endUtc)`.

## 3. Weekly Rules -> SDK `WeeklyAvailability`

Convert weekday numbers (`0..6`) to SDK day strings:

- `0 sunday`
- `1 monday`
- `2 tuesday`
- `3 wednesday`
- `4 thursday`
- `5 friday`
- `6 saturday`

Group rows into:

```ts
type WeeklyAvailability = {
  schedules: Array<{ days: DayOfWeek[]; start: string; end: string }>
}
```

Use `start_time_local` and `end_time_local` as `HH:mm` strings.

## 4. Override Rules -> SDK Date Overrides

For each `availability_override_days` row:

- If `is_full_day_unavailable = true`: call `setDateOverrideUnavailable(dateLocal)`.
- Else load DATE_OVERRIDE rows for that `dateLocal` and call:

```ts
scheduler.setDateOverride(dateLocal, windows)
```

Map each override window:

- `start = start_time_local`
- `end = end_time_local`
- `isAvailable = is_available`

Important behavior:

- Override exists -> replaces weekly availability for that date.
- No override marker row -> weekly rules apply.
- Override marker with no windows -> full-day unavailable behavior (if your app allows it).

## 5. Bookings -> SDK Busy Times

Load overlapping confirmed bookings:

```sql
status = 'CONFIRMED'
AND start_utc < :endUtc
AND end_utc > :startUtc
```

Convert each row to:

```ts
{ start: booking.startUtc, end: booking.endUtc }
```

If you use `event_types.buffer_before_minutes` and `buffer_after_minutes`, apply them before passing to SDK or use SDK `padding` if symmetric logic is acceptable.

## 6. End-to-End Service Flow

```ts
import { AvailabilityScheduler } from 'scheduling-sdk'

export async function getBookableSlots(params: {
  hostUserId: string
  eventTypeId: string
  startUtc: Date
  endUtc: Date
}) {
  const { hostUserId, eventTypeId, startUtc, endUtc } = params

  const host = await db.query.users.findFirst({ where: eq(users.id, hostUserId) })
  if (!host) throw new Error('Host not found')

  const weeklyRows = await db.query.availabilityRules.findMany({
    where: and(eq(availabilityRules.hostUserId, hostUserId), eq(availabilityRules.type, 'WEEKLY')),
  })
  const weeklyAvailability = mapWeeklyRowsToSdk(weeklyRows)

  const scheduler = new AvailabilityScheduler(weeklyAvailability, host.timezone)

  const localDateRange = toLocalDateRange(startUtc, endUtc, host.timezone) // YYYY-MM-DD bounds

  const overrideDays = await db.query.availabilityOverrideDays.findMany({
    where: and(
      eq(availabilityOverrideDays.hostUserId, hostUserId),
      gte(availabilityOverrideDays.dateLocal, localDateRange.start),
      lte(availabilityOverrideDays.dateLocal, localDateRange.end)
    ),
  })

  const overrideRuleRows = await db.query.availabilityRules.findMany({
    where: and(
      eq(availabilityRules.hostUserId, hostUserId),
      eq(availabilityRules.type, 'DATE_OVERRIDE'),
      gte(availabilityRules.dateLocal, localDateRange.start),
      lte(availabilityRules.dateLocal, localDateRange.end)
    ),
  })

  applyOverridesToScheduler(scheduler, overrideDays, overrideRuleRows)

  const bookings = await db.query.bookings.findMany({
    where: and(
      eq(bookings.hostUserId, hostUserId),
      eq(bookings.eventTypeId, eventTypeId),
      eq(bookings.status, 'CONFIRMED'),
      lt(bookings.startUtc, endUtc),
      gt(bookings.endUtc, startUtc)
    ),
  })
  scheduler.addBusyTimes(bookings.map(b => ({ start: b.startUtc, end: b.endUtc })))

  const eventType = await db.query.eventTypes.findFirst({ where: eq(eventTypes.id, eventTypeId) })
  if (!eventType) throw new Error('Event type not found')

  return scheduler.findAvailableSlots(startUtc, endUtc, {
    slotDuration: eventType.durationMinutes,
    slotSplit: eventType.durationMinutes,
  })
}
```

## 7. Write-Side Patterns (Overrides)

Use transactions for create/update/delete.

Create/update override for one date:

1. Upsert `availability_override_days(host_user_id, date_local, is_full_day_unavailable)`.
2. Delete existing `availability_rules` rows with `type = DATE_OVERRIDE` for that date.
3. Insert new DATE_OVERRIDE rows.

Delete override:

1. Delete DATE_OVERRIDE rows for that date.
2. Delete `availability_override_days` row for that date.

## 8. Validation Rules to Enforce

- `date_local` must be host-local `YYYY-MM-DD`.
- `start_time_local < end_time_local`.
- No overlapping windows per date for same availability polarity.
- Keep windows same-date only (no cross-midnight).
- Only `CONFIRMED` bookings block slots.

## 9. Caching and Invalidation

Cache inputs by `(hostUserId, localDateRange, timezone)`:

- weekly rows
- override markers
- override windows
- confirmed bookings

Invalidate on:

- availability rule change
- override day change
- booking status/time change
- host timezone change

## 10. Operational Checklist

- Always pass host timezone to `AvailabilityScheduler`.
- Convert query range to local-date bounds before fetching overrides.
- Apply overrides before adding bookings.
- Keep DB and SDK semantics aligned with override precedence.
- Add integration tests for DST transition dates and UTC boundary dates.
