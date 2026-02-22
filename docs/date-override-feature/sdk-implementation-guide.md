# Scheduling SDK Implementation Guide (Schema-Based)

This guide shows how to implement `scheduling-sdk` in an app that uses the schema in `docs/spec/schema.ts`.

## 1. Architecture Mapping

| DB table / column | SDK concept |
|---|---|
| `users.timezone` | `AvailabilityScheduler` constructor `timezone` parameter |
| `availability_rules` (`type = WEEKLY`) | `WeeklyAvailability.schedules` (array of `DaySchedule`) |
| `availability_override_days` + `availability_rules` (`type = DATE_OVERRIDE`) | `setDateOverride(dateLocal, windows)` or `setDateOverrideUnavailable(dateLocal)` |
| `bookings` (`status = CONFIRMED`) | `BusyTime[]` via `addBusyTimes(...)` |
| `event_types.duration_minutes` | `SchedulingOptions.slotDuration` |
| `event_types.buffer_before_minutes` / `buffer_after_minutes` | Manual padding per busy time (see [Section 5](#5-bookings---sdk-busy-times)) |

### SchedulingOptions reference

All options accepted by `findAvailableSlots`:

| Option | Type | Default | Notes |
|---|---|---|---|
| `slotDuration` | `number` | *(required)* | Slot length in minutes |
| `slotSplit` | `number` | `slotDuration` | Interval between slot start times (enables overlapping slots when < duration) |
| `padding` | `number` | `0` | **Symmetric** buffer before and after each busy time |
| `offset` | `number` | `0` | Minutes offset from standard time boundaries (e.g., 5 → slots at :05, :35) |
| `maxOverlaps` | `number` | `undefined` | Allow up to K overlapping busy times per slot (for group / parallel scheduling) |
| `earliestTime` | `string \| number` | `undefined` | Earliest local start time for slots (requires `timezone`) |
| `latestTime` | `string \| number` | `undefined` | Latest local start time for slots (requires `timezone`) |
| `timezone` | `string` | `undefined` | IANA timezone for `earliestTime`/`latestTime` filtering. Auto-filled from scheduler timezone when those options are set. |

## 2. Data Loading Strategy

For one host + event type + query range:

1. Load host timezone from `users`.
2. Load weekly rules (`availability_rules.type = WEEKLY`).
3. Load date override markers (`availability_override_days`) for dates intersecting the **local** query range.
4. Load override windows (`availability_rules.type = DATE_OVERRIDE`) for those same local dates.
5. Load **all** confirmed bookings for the host overlapping `[startUtc, endUtc)` — across every event type (prevents double-booking).
6. Load the target event type for slot configuration.

> **Why all bookings?** Filtering bookings by a single `eventTypeId` would miss conflicts from other event types on the same host. Always query by `hostUserId` to guarantee accurate availability.

## 3. Weekly Rules → SDK `WeeklyAvailability`

### Weekday number → SDK day string

| DB `weekday` | SDK `DayOfWeek` |
|---|---|
| 0 | `'sunday'` |
| 1 | `'monday'` |
| 2 | `'tuesday'` |
| 3 | `'wednesday'` |
| 4 | `'thursday'` |
| 5 | `'friday'` |
| 6 | `'saturday'` |

### Conversion helper

Group DB rows sharing the same `(start_time_local, end_time_local)` into a single `DaySchedule`. The SDK accepts both `HH:mm` strings and minutes-from-midnight numbers for `start`/`end`.

```ts
import type { DayOfWeek, WeeklyAvailability } from 'scheduling-sdk'

const WEEKDAY_MAP: Record<number, DayOfWeek> = {
  0: 'sunday', 1: 'monday', 2: 'tuesday', 3: 'wednesday',
  4: 'thursday', 5: 'friday', 6: 'saturday',
}

type WeeklyRuleRow = {
  weekday: number | null
  startTimeLocal: string  // "HH:mm:ss" from DB time column
  endTimeLocal: string
}

function mapWeeklyRowsToSdk(rows: WeeklyRuleRow[]): WeeklyAvailability {
  // Group by (start, end) to minimize schedule entries
  const groups = new Map<string, DayOfWeek[]>()
  for (const row of rows) {
    if (row.weekday === null) continue
    const day = WEEKDAY_MAP[row.weekday]
    if (!day) continue
    // Trim seconds from DB time columns ("09:00:00" -> "09:00")
    const start = row.startTimeLocal.slice(0, 5)
    const end = row.endTimeLocal.slice(0, 5)
    const key = `${start}-${end}`
    const existing = groups.get(key)
    if (existing) {
      existing.push(day)
    } else {
      groups.set(key, [day])
    }
  }

  const schedules = Array.from(groups.entries()).map(([key, days]) => {
    const [start, end] = key.split('-') as [string, string]
    return { days, start, end }
  })

  return { schedules }
}
```

## 4. Override Rules → SDK Date Overrides

### Applying overrides

For each `availability_override_days` row intersecting the query range:

- If `is_full_day_unavailable = true` → call `scheduler.setDateOverrideUnavailable(dateLocal)`.
- Otherwise → collect matching `DATE_OVERRIDE` rows and call `scheduler.setDateOverride(dateLocal, windows)`.

```ts
import type { AvailabilityScheduler } from 'scheduling-sdk'

type OverrideDayRow = {
  dateLocal: string      // "YYYY-MM-DD"
  isFullDayUnavailable: boolean
}

type OverrideRuleRow = {
  dateLocal: string
  startTimeLocal: string // "HH:mm:ss"
  endTimeLocal: string
  isAvailable: boolean
}

function applyOverridesToScheduler(
  scheduler: AvailabilityScheduler,
  overrideDays: OverrideDayRow[],
  overrideRules: OverrideRuleRow[]
): void {
  // Index rules by date
  const rulesByDate = new Map<string, OverrideRuleRow[]>()
  for (const rule of overrideRules) {
    const existing = rulesByDate.get(rule.dateLocal)
    if (existing) {
      existing.push(rule)
    } else {
      rulesByDate.set(rule.dateLocal, [rule])
    }
  }

  for (const day of overrideDays) {
    if (day.isFullDayUnavailable) {
      scheduler.setDateOverrideUnavailable(day.dateLocal)
      continue
    }

    const rules = rulesByDate.get(day.dateLocal) ?? []
    if (rules.length === 0) {
      // Override marker with no windows → ignore marker and keep weekly behavior
      continue
    }

    scheduler.setDateOverride(
      day.dateLocal,
      rules.map(r => ({
        start: r.startTimeLocal.slice(0, 5),  // "HH:mm"
        end: r.endTimeLocal.slice(0, 5),
        isAvailable: r.isAvailable,
      }))
    )
  }
}
```

### Override precedence

| State | Behavior |
|---|---|
| No `availability_override_days` row for date | Weekly rules apply |
| Override marker with `is_full_day_unavailable = true` | Entire day blocked, no slots |
| Override marker with windows | Override windows **replace** weekly availability for that date |
| Override marker with zero windows | Marker is ignored; weekly rules apply |

### Managing overrides at runtime

The SDK also provides:

- `scheduler.removeDateOverride(dateLocal)` — reverts to weekly rules for that date.
- `scheduler.clearDateOverrides()` — removes all overrides.
- `scheduler.getDateOverride(dateLocal)` — returns override state for a single date.
- `scheduler.getDateOverrides()` — returns all override markers and rules.
- `scheduler.setDateOverrides(overrides)` — validates and applies multiple date overrides in one call.

> If an override marker exists with no windows, it is ignored and weekly rules apply for that date.
> If all windows for a date are `isAvailable: false`, that date has no available windows and behaves as fully unavailable.

## 5. Bookings → SDK Busy Times

### Loading bookings

Query **all** confirmed bookings for the host that overlap the query range:

```sql
SELECT * FROM bookings
WHERE host_user_id = :hostUserId
  AND status = 'CONFIRMED'
  AND start_utc < :endUtc
  AND end_utc > :startUtc
```

Convert each row and pass to the scheduler:

```ts
scheduler.addBusyTimes(
  bookingRows.map(b => ({ start: b.startUtc, end: b.endUtc }))
)
```

### Handling asymmetric buffers

The SDK's `padding` option applies **symmetrically** (same minutes before and after every busy time). The DB schema stores **asymmetric** buffers per event type (`buffer_before_minutes`, `buffer_after_minutes`).

**Option A — Expand busy times before passing to SDK** (recommended for asymmetric buffers):

```ts
const busyTimes = bookingRows.map(b => ({
  start: new Date(b.startUtc.getTime() - eventType.bufferBeforeMinutes * 60_000),
  end: new Date(b.endUtc.getTime() + eventType.bufferAfterMinutes * 60_000),
}))
scheduler.addBusyTimes(busyTimes)
// Do NOT also set options.padding — buffers are already applied
```

**Option B — Use SDK `padding`** (when before = after):

```ts
// Only works if bufferBeforeMinutes === bufferAfterMinutes
scheduler.addBusyTimes(bookingRows.map(b => ({ start: b.startUtc, end: b.endUtc })))
const slots = scheduler.findAvailableSlots(startUtc, endUtc, {
  slotDuration: eventType.durationMinutes,
  padding: eventType.bufferBeforeMinutes,
})
```

### Clearing and inspecting busy times

- `scheduler.clearBusyTimes()` — removes all manually added busy times (availability-derived restrictions remain).
- `scheduler.getBusyTimes()` — returns only the manually added busy times.

## 6. End-to-End Service Flow

```ts
import { AvailabilityScheduler } from 'scheduling-sdk'
import { and, eq, gt, gte, lt, lte } from 'drizzle-orm'
import { db } from './db'
import {
  users, eventTypes, availabilityRules,
  availabilityOverrideDays, bookings,
} from './schema'

export async function getBookableSlots(params: {
  hostUserId: string
  eventTypeId: string
  startUtc: Date
  endUtc: Date
}) {
  const { hostUserId, eventTypeId, startUtc, endUtc } = params

  // 1. Load host
  const host = await db.query.users.findFirst({
    where: eq(users.id, hostUserId),
  })
  if (!host) throw new Error('Host not found')

  // 2. Load event type
  const eventType = await db.query.eventTypes.findFirst({
    where: eq(eventTypes.id, eventTypeId),
  })
  if (!eventType) throw new Error('Event type not found')

  // 3. Build weekly availability
  const weeklyRows = await db.query.availabilityRules.findMany({
    where: and(
      eq(availabilityRules.hostUserId, hostUserId),
      eq(availabilityRules.type, 'WEEKLY')
    ),
  })
  const weeklyAvailability = mapWeeklyRowsToSdk(weeklyRows)

  // 4. Create scheduler
  const scheduler = new AvailabilityScheduler(weeklyAvailability, host.timezone)

  // 5. Load and apply date overrides
  const localDateRange = toLocalDateRange(startUtc, endUtc, host.timezone)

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

  // 6. Load ALL confirmed bookings for host (not just this event type)
  const confirmedBookings = await db.query.bookings.findMany({
    where: and(
      eq(bookings.hostUserId, hostUserId),
      eq(bookings.status, 'CONFIRMED'),
      lt(bookings.startUtc, endUtc),
      gt(bookings.endUtc, startUtc)
    ),
  })

  // 7. Apply asymmetric buffers and add busy times
  scheduler.addBusyTimes(
    confirmedBookings.map(b => ({
      start: new Date(b.startUtc.getTime() - eventType.bufferBeforeMinutes * 60_000),
      end: new Date(b.endUtc.getTime() + eventType.bufferAfterMinutes * 60_000),
    }))
  )

  // 8. Find available slots
  return scheduler.findAvailableSlots(startUtc, endUtc, {
    slotDuration: eventType.durationMinutes,
    slotSplit: eventType.durationMinutes,
  })
}
```

### `toLocalDateRange` helper

Converts a UTC `[start, end)` range into local `YYYY-MM-DD` bounds for override queries:

```ts
function toLocalDateRange(
  startUtc: Date,
  endUtc: Date,
  timezone: string
): { start: string; end: string } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  return {
    start: fmt.format(startUtc),  // "YYYY-MM-DD"
    end: fmt.format(endUtc),
  }
}
```

## 7. Write-Side Patterns (Overrides)

Use transactions for create/update/delete to keep the marker table and rule rows consistent.

### Create / update override for a date

```ts
async function upsertDateOverride(
  hostUserId: string,
  dateLocal: string,
  windows: Array<{ start: string; end: string; isAvailable?: boolean }>,
  isFullDayUnavailable: boolean
) {
  await db.transaction(async (tx) => {
    // 1. Upsert override marker
    await tx
      .insert(availabilityOverrideDays)
      .values({ id: generateId(), hostUserId, dateLocal, isFullDayUnavailable })
      .onConflictDoUpdate({
        target: [availabilityOverrideDays.hostUserId, availabilityOverrideDays.dateLocal],
        set: { isFullDayUnavailable, updatedAt: new Date() },
      })

    // 2. Delete old DATE_OVERRIDE rules for this date
    await tx.delete(availabilityRules).where(
      and(
        eq(availabilityRules.hostUserId, hostUserId),
        eq(availabilityRules.type, 'DATE_OVERRIDE'),
        eq(availabilityRules.dateLocal, dateLocal)
      )
    )

    // 3. Insert new rules (skip if full-day unavailable)
    if (!isFullDayUnavailable && windows.length > 0) {
      await tx.insert(availabilityRules).values(
        windows.map(w => ({
          id: generateId(),
          hostUserId,
          type: 'DATE_OVERRIDE' as const,
          weekday: null,
          dateLocal,
          startTimeLocal: w.start,
          endTimeLocal: w.end,
          isAvailable: w.isAvailable ?? true,
        }))
      )
    }
  })
}
```

### Delete override for a date

```ts
async function deleteDateOverride(hostUserId: string, dateLocal: string) {
  await db.transaction(async (tx) => {
    await tx.delete(availabilityRules).where(
      and(
        eq(availabilityRules.hostUserId, hostUserId),
        eq(availabilityRules.type, 'DATE_OVERRIDE'),
        eq(availabilityRules.dateLocal, dateLocal)
      )
    )
    await tx.delete(availabilityOverrideDays).where(
      and(
        eq(availabilityOverrideDays.hostUserId, hostUserId),
        eq(availabilityOverrideDays.dateLocal, dateLocal)
      )
    )
  })
}
```

## 8. Validation Rules to Enforce

The SDK exports validators you can reuse server-side:

```ts
import {
  validateWeeklyAvailability,
  validateDateLocal,
  validateDateOverrideRules,
  validateOptions,
  validateTimeRange,
} from 'scheduling-sdk'
```

### Rules to enforce at the API / DB boundary

| Rule | Where enforced |
|---|---|
| `date_local` is a valid `YYYY-MM-DD` calendar date | `validateDateLocal(dateLocal)` |
| `start_time_local < end_time_local` | DB check constraint + `validateDateOverrideRules(...)` |
| No overlapping windows per date for same availability polarity (available/unavailable) | `validateDateOverrideRules(...)` |
| Windows stay within a single local date (no cross-midnight) | `validateDateOverrideRules(...)` (rejects `start >= end`) |
| Only `CONFIRMED` bookings block slots | Query filter (`status = 'CONFIRMED'`) |
| `weekday` is `0..6` for WEEKLY rules, `NULL` for DATE_OVERRIDE | DB check constraint |
| `date_local` is `NULL` for WEEKLY, non-NULL for DATE_OVERRIDE | DB check constraint |

## 9. Caching and Invalidation

Cache inputs keyed by `(hostUserId, localDateRange, timezone)`:

- Weekly rules (rarely change)
- Override markers + windows (change on override write)
- Confirmed bookings (change on booking create/cancel)

Invalidate on:

| Event | Invalidation scope |
|---|---|
| Availability rule CRUD | Host's weekly cache |
| Override day CRUD | Host's override cache for affected dates |
| Booking status/time change | Host's booking cache for affected date range |
| Host timezone change | **All** caches for that host |

> **Tip:** Weekly rules change infrequently — use a longer TTL. Bookings change often — use a shorter TTL or event-driven invalidation.

## 10. Advanced Features

### Group / parallel scheduling with `maxOverlaps`

Allow a host to accept multiple concurrent bookings (e.g., group classes):

```ts
scheduler.findAvailableSlots(startUtc, endUtc, {
  slotDuration: 60,
  maxOverlaps: 3,  // Slot is available if ≤3 bookings overlap it
})
```

### Fine-grained slot start times with `slotSplit`

Generate overlapping slot windows for flexible booking:

```ts
scheduler.findAvailableSlots(startUtc, endUtc, {
  slotDuration: 60,   // 60-minute slots
  slotSplit: 15,       // New slot starts every 15 min → 9:00, 9:15, 9:30, ...
})
```

### Restricting bookable hours with `earliestTime` / `latestTime`

Narrow the daily window beyond what weekly availability defines:

```ts
scheduler.findAvailableSlots(startUtc, endUtc, {
  slotDuration: 30,
  earliestTime: '10:00',  // No slots starting before 10 AM local
  latestTime: '16:00',    // No slots starting at or after 4 PM local
  // timezone auto-filled from scheduler when omitted
})
```

## 11. Operational Checklist

- [ ] Always pass host timezone to `AvailabilityScheduler` constructor.
- [ ] Convert UTC query range to local-date bounds (`toLocalDateRange`) before fetching overrides.
- [ ] Apply overrides **before** adding bookings — override precedence happens during `findAvailableSlots`.
- [ ] Query bookings by `hostUserId` only — do **not** filter by `eventTypeId` to avoid double-booking.
- [ ] Apply asymmetric buffers by expanding busy time ranges before `addBusyTimes(...)`.
- [ ] Add integration tests for DST transition dates and UTC midnight boundary dates.
- [ ] Trim DB `time` column values from `HH:mm:ss` to `HH:mm` before passing to SDK.
- [ ] Handle `23:59` as effective end-of-day — the SDK treats it as midnight of the next day in non-UTC timezones.
