# Scheduling SDK Implementation Guide (Backed by `docs/spec/schema.ts`)

## 1) Purpose

This document explains how to implement the scheduling SDK in an application that uses the database schema defined in:

- `docs/spec/schema.ts`

It translates table-level design into concrete service architecture, repository contracts, runtime data transformations, API behavior, and testing requirements.

## 2) Scope

This guide covers:

- Mapping database records to SDK types (`WeeklyAvailability`, `DateOverride`, `BusyTime`)
- Read/write flows for weekly availability, date overrides, and bookings
- Transaction-safe write semantics for overrides
- Slot search orchestration using `AvailabilityScheduler`
- Validation, authorization, timezone/DST, and observability guidance

This guide does not define UI implementation details.

## 3) Source Model Summary

### 3.1 Core tables

- `users`
  - Source of host timezone (`timezone`)
- `event_types`
  - Scheduling options input (duration and buffers)
- `availability_rules`
  - Stores both weekly rules and date-override windows (`type` discriminator)
- `availability_override_days`
  - Marker row for date override state and full-day unavailability
- `bookings`
  - Existing reservations converted to busy times

### 3.2 Key schema constraints to preserve

- `availability_rules_local_time_order_check` enforces `start_time_local < end_time_local`
- `availability_rules_scope_by_type_check` enforces weekly/date scope integrity
- `availability_override_days_host_date_uidx` enforces one override marker per host+date
- `bookings_utc_range_check` enforces valid booking intervals

These constraints should remain intact and be treated as invariants.

## 4) SDK Contract Alignment

From SDK docs (`docs/api-reference.md`):

- Weekly availability:
  - `WeeklyAvailability = { schedules: DaySchedule[] }`
  - `DaySchedule = { days: DayOfWeek[]; start: "HH:mm"; end: "HH:mm" }`
- Date override:
  - `{ type: 'unavailable' }`
  - `{ type: 'custom'; windows: TimeWindow[] }`
- Runtime orchestration:
  - Use `AvailabilityScheduler(availability?, timezone?, existingBusyTimes?)`
  - Apply overrides via `setDateOverride(date, override)`
  - Query slots via `findAvailableSlots(startUtc, endUtc, options)`

### 4.1 Override precedence (required)

- If override exists for a local date, it fully replaces weekly availability for that date.
- If no override exists, weekly availability applies.
- If weekly availability is undefined, overrides still apply on overridden dates (policy from spec docs).

## 5) Recommended Architecture

Use four layers:

1. API/controller layer
2. Domain/service layer
3. Repository/data-access layer
4. Mapper/adapter utilities (DB rows <-> SDK types)

### 5.1 Why this split

- Isolates DB-specific details from scheduling logic
- Keeps `AvailabilityScheduler` composition deterministic and testable
- Makes it straightforward to add caching later without changing domain logic

## 6) Repository Contracts

Define a repository interface similar to:

```ts
interface SchedulingRepository {
  getHostTimezone(hostUserId: string): Promise<string>

  getEventType(eventTypeId: string): Promise<{
    id: string
    hostUserId: string
    durationMinutes: number
    bufferBeforeMinutes: number
    bufferAfterMinutes: number
  }>

  getWeeklyRules(hostUserId: string): Promise<Array<{
    weekday: number
    startTimeLocal: string // HH:mm:ss or HH:mm depending driver
    endTimeLocal: string
  }>>

  getDateOverrideDays(
    hostUserId: string,
    fromLocalDate: string,
    toLocalDate: string
  ): Promise<Array<{
    dateLocal: string
    isFullDayUnavailable: boolean
  }>>

  getDateOverrideWindows(
    hostUserId: string,
    fromLocalDate: string,
    toLocalDate: string
  ): Promise<Array<{
    dateLocal: string
    startTimeLocal: string
    endTimeLocal: string
  }>>

  getConfirmedBookings(
    hostUserId: string,
    fromUtc: Date,
    toUtc: Date
  ): Promise<Array<{
    startUtc: Date
    endUtc: Date
  }>>

  upsertDateOverride(
    hostUserId: string,
    dateLocal: string,
    override: DateOverrideInput
  ): Promise<void>

  deleteDateOverride(hostUserId: string, dateLocal: string): Promise<void>
}
```

Notes:

- Keep write methods transactional.
- Accept already-normalized input in repository writes.

## 7) Mapping Rules (DB -> SDK)

### 7.1 Weekday mapping

`availability_rules.weekday` is `0..6`. The SDK day names should be mapped consistently.

Use a single canonical map in one utility:

```ts
const weekdayToDay: Record<number, DayOfWeek> = {
  0: 'sunday',
  1: 'monday',
  2: 'tuesday',
  3: 'wednesday',
  4: 'thursday',
  5: 'friday',
  6: 'saturday',
}
```

Do not duplicate this map in multiple modules.

### 7.2 Weekly rules -> `WeeklyAvailability`

Input rows are rule-per-day-per-window. SDK format allows grouping multiple days with same window.

Algorithm:

1. Filter `availability_rules` where `type='WEEKLY'`
2. Normalize local times to `HH:mm`
3. Group by `(startTime, endTime)`
4. Aggregate corresponding `days[]`
5. Sort days in deterministic order (Monday..Sunday or Sunday..Saturday, but consistent)
6. Return `undefined` if no weekly rules

### 7.3 Override rows -> `DateOverride`

For each `availability_override_days` row:

- If `is_full_day_unavailable=true`:
  - `DateOverride = { type: 'unavailable' }`
- Else:
  - Load matching `availability_rules` rows where:
    - `type='DATE_OVERRIDE'`
    - same `host_user_id`
    - same `date_local`
  - Map to `{ type: 'custom', windows: [{ start, end }, ...] }`

Important behavior:

- Marker row can exist with zero windows by design.
- For integration consistency, treat marker + zero windows as unavailable unless your product explicitly uses a separate semantic.

### 7.4 Bookings -> busy times

Convert rows from `bookings` where `status='CONFIRMED'`:

```ts
busyTimes = rows.map(r => ({ start: r.startUtc, end: r.endUtc }))
```

Filter query by overlap condition:

- `booking.start_utc < queryEnd`
- `booking.end_utc > queryStart`

## 8) Slot Search Read Flow

Implement one orchestrator method, for example:

```ts
findHostSlots(input: {
  hostUserId: string
  eventTypeId: string
  startUtc: Date
  endUtc: Date
  slotSplitMinutes?: number
})
```

### 8.1 Steps

1. Load `event_type` and validate host ownership
2. Load host timezone from `users`
3. Derive local date range in host timezone (for override fetch)
4. Fetch weekly rules
5. Fetch override marker rows and windows in local date range
6. Fetch confirmed bookings in UTC range
7. Map DB data into SDK inputs
8. Build scheduler:

```ts
const scheduler = new AvailabilityScheduler(weeklyAvailability, hostTimezone, busyTimes)
```

9. Apply overrides:

```ts
for (const { date, override } of overrides) {
  scheduler.setDateOverride(date, override)
}
```

10. Compute options from `event_types`:

- `slotDuration = durationMinutes`
- `padding = bufferBeforeMinutes + bufferAfterMinutes`
- `slotSplit = slotSplitMinutes ?? durationMinutes` (or product-defined cadence)

11. Call `findAvailableSlots` and return result

### 8.2 Caching opportunities (optional)

- Cache weekly availability per host (short TTL, invalidate on weekly update)
- Cache timezone per host
- Do not cache overrides aggressively unless invalidation is reliable

## 9) Write Flow: Weekly Availability

Recommended API behavior:

- Replace-all strategy per host for weekly rules:
  - validate payload
  - transaction:
    - delete current `WEEKLY` rows
    - insert new `WEEKLY` rows

Validation before write:

- At least one schedule
- Valid days
- Valid `HH:mm`
- `start < end`
- No overlaps per day

## 10) Write Flow: Date Overrides

### 10.1 Upsert override (transactional)

For `PUT /availability/overrides/:date`:

1. Validate date (`YYYY-MM-DD`) and payload
2. Begin transaction
3. Upsert `availability_override_days` for `(host_user_id, date_local)`
4. Delete existing `DATE_OVERRIDE` windows for host/date
5. If `override.type='unavailable'`:
  - set `is_full_day_unavailable=true`
  - insert zero windows
6. If `override.type='custom'`:
  - set `is_full_day_unavailable=false`
  - insert one `DATE_OVERRIDE` row per window
7. Commit

### 10.2 Delete override (transactional, idempotent)

For `DELETE /availability/overrides/:date`:

- Delete marker row from `availability_override_days`
- Delete all matching `DATE_OVERRIDE` windows
- Return success even when no row existed

This matches product requirement for safe idempotency.

## 11) Validation and Guardrails

### 11.1 Service-level validation (in addition to DB checks)

- Strict date format for override key (`YYYY-MM-DD`)
- `custom.windows` must be non-empty
- No overlapping windows for same override date
- Reject cross-midnight semantics at API layer
- Ownership/authorization checks

### 11.2 Authorization model

- Host can manage own availability
- Admin can manage allowed hosts
- Booker cannot mutate schedule

Enforce in service layer before repository write calls.

## 12) Timezone and DST Requirements

### 12.1 Rules

- Interpret `date_local`, `start_time_local`, `end_time_local` in host timezone
- Keep booking storage and comparisons in UTC
- Convert local-date query bounds to UTC carefully

### 12.2 DST scenarios to test

- Spring forward (missing local hour)
- Fall back (repeated local hour)
- Query range crossing UTC day boundaries while local date remains same

Use deterministic timezone libraries and avoid ad-hoc offset math.

## 13) Suggested API Surface

### 13.1 Read endpoints

- `GET /hosts/:hostId/availability/slots`
- `GET /hosts/:hostId/availability/weekly`
- `GET /hosts/:hostId/availability/overrides?from=YYYY-MM-DD&to=YYYY-MM-DD`

### 13.2 Write endpoints

- `PUT /hosts/:hostId/availability/weekly`
- `PUT /hosts/:hostId/availability/overrides/:date`
- `DELETE /hosts/:hostId/availability/overrides/:date`

### 13.3 Suggested response behaviors

- Always return normalized times
- Expose effective timezone in responses
- Return idempotent success on delete of missing override

## 14) Observability and Audit

Schema declares `audit_entity_type` enum (`schedule`, `availability_override`, `booking`) but no table in this file. If audit logging exists elsewhere, record:

- actor id
- host id
- action (`create`, `update`, `delete`)
- entity type
- before/after payload snapshot
- timestamp

Emit metrics:

- slot query latency
- override upsert/delete latency
- validation failure counts
- booking conflict rejection count

## 15) Performance Notes

- Keep indexes from schema; they match read patterns:
  - `availability_rules_host_type_weekday_idx`
  - `availability_rules_host_type_date_local_idx`
  - `bookings_host_status_start_end_idx`
  - `bookings_event_type_start_end_idx`
- Use range-bounded queries, never load full host history
- Group mapper work in-memory once per request

## 16) End-to-End Pseudocode

```ts
async function findSlots(input: FindSlotsInput): Promise<TimeSlot[]> {
  const eventType = await repo.getEventType(input.eventTypeId)
  if (eventType.hostUserId !== input.hostUserId) throw new Error('eventType/host mismatch')

  const timezone = await repo.getHostTimezone(input.hostUserId)

  const { fromLocalDate, toLocalDate } = toLocalDateRange(input.startUtc, input.endUtc, timezone)

  const [weeklyRows, overrideDays, overrideWindows, bookings] = await Promise.all([
    repo.getWeeklyRules(input.hostUserId),
    repo.getDateOverrideDays(input.hostUserId, fromLocalDate, toLocalDate),
    repo.getDateOverrideWindows(input.hostUserId, fromLocalDate, toLocalDate),
    repo.getConfirmedBookings(input.hostUserId, input.startUtc, input.endUtc),
  ])

  const weekly = mapWeeklyRowsToSdk(weeklyRows)
  const dateOverrides = mapOverrideRowsToSdk(overrideDays, overrideWindows)
  const busyTimes = bookings.map(b => ({ start: b.startUtc, end: b.endUtc }))

  const scheduler = new AvailabilityScheduler(weekly, timezone, busyTimes)

  for (const { date, override } of dateOverrides) {
    scheduler.setDateOverride(date, override)
  }

  return scheduler.findAvailableSlots(input.startUtc, input.endUtc, {
    slotDuration: eventType.durationMinutes,
    padding: eventType.bufferBeforeMinutes + eventType.bufferAfterMinutes,
    slotSplit: input.slotSplitMinutes ?? eventType.durationMinutes,
  })
}
```

## 17) Minimum Test Matrix

### 17.1 Mapper tests

- Weekday integer to day string mapping correctness
- Weekly grouping by identical time windows
- Override marker + windows conversion
- Booking row overlap filter

### 17.2 Service tests

- Override precedence over weekly rules
- Full-day unavailable returns zero slots
- Delete override reverts to weekly behavior
- Override-only scheduling when weekly is undefined
- Buffer and duration options wired from `event_types`

### 17.3 Temporal edge tests

- DST spring-forward date
- DST fall-back date
- Timezone mismatch between host/booker representation

### 17.4 Transactional tests

- Upsert override is atomic
- Partial write rollback on insert failure
- Delete override is idempotent

## 18) Rollout Plan

1. Implement mapper utilities and repository methods
2. Add override write transactions and validation
3. Integrate slot orchestrator with SDK
4. Add test matrix above
5. Add metrics and audit hooks
6. Run staged rollout with logging of effective inputs/outputs

## 19) Implementation Checklist

- [ ] Repository methods defined and covered by tests
- [ ] Weekly mapper returns deterministic `WeeklyAvailability`
- [ ] Override mapper handles full-day unavailable and custom windows
- [ ] Slot orchestrator uses host timezone and UTC booking ranges
- [ ] Override write path is transactional and idempotent
- [ ] API validation rejects overlapping/custom invalid windows
- [ ] Authorization enforced for all mutations
- [ ] DST-focused integration tests passing
- [ ] Observability and audit events emitted

