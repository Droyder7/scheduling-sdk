# Date Override - Approach A Design (Override-Aware Availability to Busy Times)

## 1) Purpose

This document defines the implementation design for Date Override in `AvailabilityScheduler` using **Approach A**.

Approach A extends the existing architecture by introducing an override-aware availability layer before busy-time generation, while keeping slot generation, overlap filtering, and validation pipelines intact.

## 2) Scope and Decision

### 2.1 Chosen Approach

- Use override-aware availability resolution when building effective availability for a query range.
- Convert effective availability to busy times.
- Reuse existing scheduling flow after that conversion.

### 2.2 Policy Decision for `availability === undefined`

This design adopts **Policy B**:

- Date overrides remain active even when weekly `availability` is undefined.
- If no weekly availability exists, overrides alone can define available windows for specific dates.
- Dates without overrides continue to behave like standard `Scheduler` behavior (subject to manual busy times and options).

Rationale:

- Supports one-off availability without requiring a weekly template.
- Preserves flexibility for API consumers managing only exception-based schedules.

## 3) Current Baseline Architecture

`AvailabilityScheduler.findAvailableSlots(...)` currently:

1. Option normalization and validation.
2. Build availability-derived busy times from weekly schedules.
3. Merge with manual busy times.
4. Delegate to core scheduling logic (`Scheduler`) or optimized K-overlap path.

## 4) Target Architecture

### 4.1 High-Level Data Flow

1. Resolve effective availability windows per local date:
   - override windows if override exists,
   - otherwise weekly windows if weekly availability exists,
   - otherwise no availability constraints for that date (Policy B fallback).
2. Convert effective availability windows to UTC intervals.
3. Derive availability-derived busy times only for constrained dates/ranges.
4. Combine with manual busy times.
5. Continue existing padding/merge/filter or K-overlap algorithms unchanged.

### 4.2 Precedence

- Override on a date fully replaces weekly availability for that date.
- Deleting override returns date behavior to weekly availability (if defined).
- With `availability === undefined`, override still applies on overridden dates (Policy B).

## 5) Proposed Data Model

```ts
export type DateOverride =
  | { type: 'unavailable' }
  | { type: 'custom'; windows: Array<{ start: string | number; end: string | number }> }

// Keyed by local date in scheduler timezone, e.g. "2026-03-12"
private dateOverrides: Map<string, DateOverride>
```

### 5.1 Date Key Format

- Canonical key: `YYYY-MM-DD`.
- Interpretation is always in scheduler timezone.

## 6) Public API Additions

Recommended additions to `AvailabilityScheduler`:

- `setDateOverride(date: string, override: DateOverride): void`
- `setDateOverrides(overrides: Array<{ date: string; override: DateOverride }>): void` (optional)
- `getDateOverride(date: string): DateOverride | undefined`
- `removeDateOverride(date: string): void` (idempotent no-op if missing)
- `clearDateOverrides(): void` (optional)

Behavioral notes:

- Mutations are deterministic and idempotent.
- Last write wins for repeated `setDateOverride` on the same date.

## 7) Algorithm Design

### 7.1 Effective Availability Resolution

For each local date intersecting query range:

1. Check `dateOverrides.get(localDate)`.
2. If present:
   - `unavailable`: effective windows = empty.
   - `custom`: effective windows = override windows.
3. Else if weekly availability exists:
   - effective windows = weekly windows for day-of-week.
4. Else (`availability === undefined` and no override):
   - effective windows = unconstrained for this date (Policy B).

### 7.2 Constraint Strategy Under Policy B

To avoid changing core scheduler semantics:

- Build availability-derived busy times only for dates that are constrained by either:
  - weekly availability, or
  - date override.
- Dates with no weekly availability and no override contribute no availability-derived busy times.

This keeps non-availability behavior equivalent to base scheduler on unconstrained dates.

### 7.3 UTC Conversion and Busy Derivation

- Convert local windows to UTC intervals with existing timezone helpers.
- Merge availability intervals for stability.
- Compute complement busy intervals only inside constrained date segments.
- Clip to `[startTime, endTime]`.

## 8) Validation Rules

Date override validation should enforce:

- Date format is strict `YYYY-MM-DD`.
- `custom.windows` must be non-empty.
- `start < end` for every window.
- No overlapping windows within the same date override.
- No cross-midnight windows (inferred by time-only same-date model and `start < end`).
- `removeDateOverride` on non-existing key is safe no-op.

## 9) Timezone and DST Handling

- Date keys are interpreted in scheduler timezone.
- Window conversion uses timezone-aware helpers.
- DST transitions are handled by conversion layer; tests must cover:
  - spring-forward missing local times,
  - fall-back repeated local times,
  - query ranges spanning UTC date boundaries.

## 10) Complexity and Performance

Let:

- `D`: local dates in query,
- `S`: weekly schedules,
- `W`: override windows in range,
- `I`: total effective intervals.

Expected complexity:

- Window resolution: `O(D * S)` naive or `O(D + W)` with pre-indexed weekly schedules by weekday.
- Interval processing/merge: `O(I log I)`.
- Existing slot pipeline complexity remains unchanged.

Performance recommendation:

- Pre-index weekly schedules by weekday when availability is set/updated.

## 11) Backward Compatibility

- Existing `Scheduler` behavior remains unchanged.
- Existing `AvailabilityScheduler` behavior remains unchanged when no date overrides are present.
- New API is additive.

## 12) Risks and Mitigations

Risk: Incorrect constrained/unconstrained segmentation under Policy B.
Mitigation: Explicit tests where only some dates in range have overrides.

Risk: Timezone date-key mismatch.
Mitigation: Centralized date-key utility and exhaustive timezone tests.

Risk: Drift between standard and K-overlap paths.
Mitigation: Shared preprocessing output passed to both paths; parity tests.
