# Date Override Feature Spec

Related technical design: [Date Override - Approach A Design](./date-override-approach-a-design.md)

## 1) Feature Summary

Date Override allows a host to define availability behavior for one specific calendar date, replacing normal weekly availability for that date.

This feature helps hosts handle exceptions such as holidays, travel days, one-off extended hours, or schedule corrections.

## 2) Problem Statement

Weekly availability is not enough for real-world scheduling because hosts often need day-specific exceptions. Without date overrides, hosts must either:
- leave inaccurate availability visible, or
- modify weekly patterns for one-off situations.

Date Override solves this by enabling precise per-date control.

## 3) Goals

- Let hosts create one-off availability for any specific date.
- Let hosts mark a date fully unavailable.
- Let hosts remove an override and immediately return to weekly behavior.
- Keep override behavior predictable for hosts and bookers.

## 4) Non-Goals

- Team-based override coordination.
- Capacity/seat management inside a date override.
- Cross-date override windows (for example one window spanning midnight).
- Recurring override templates in MVP.

## 5) Users and Permissions

- Schedule Owner:
  - Can create, update, and delete date overrides on their schedule.
- Organization Admin:
  - Can create, update, and delete date overrides on schedules they are authorized to manage.
- Booker:
  - Cannot manage overrides.
  - Only sees resulting slot availability.

## 6) Core User Stories

1. As a host, I can set custom hours for one date without editing my weekly schedule.
2. As a host, I can mark one date fully unavailable.
3. As a host, I can remove a date override and return to normal weekly availability for that date.
4. As a booker, I see slots that reflect override decisions correctly.
5. As a host/admin, I can trust that override changes are reflected quickly in booking availability.

## 7) Feature Behavior

### 7.1 Override Precedence

- If a date override exists for a date, it fully replaces weekly availability for that date.
- If no date override exists, weekly availability applies.

### 7.2 Full-Day Unavailable

- A date override can represent a fully unavailable day.
- On a fully unavailable date, no bookable slots should be presented.

### 7.3 Revert Behavior

- Deleting a date override restores weekly availability rules for that date.
- Revert should be immediate from a user perspective.

### 7.4 Date Granularity

- Override is managed at per-date granularity.
- One date has one override state:
  - custom windows, or
  - full-day unavailable.

## 8) Timezone and Date Behavior (Product)

- The override date is interpreted in the schedule’s timezone.
- Bookers may view slots in a different timezone.
- Product behavior should remain predictable around daylight saving transitions.
- Override windows are same-date windows and do not cross midnight.

## 9) UX Requirements

- Host can clearly see when a date is overridden.
- Host can edit or delete an existing override with minimal friction.
- Full-day unavailable state should be explicit and not ambiguous.
- UI should communicate that date override replaces weekly behavior for that date.

## 10) Validation and Rules (Product-Level)

- Invalid time windows should be rejected.
- Overlapping windows in the same date override should be rejected.
- Date override actions should be idempotent from a user perspective:
  - updating the same values does not create confusing duplicate outcomes,
  - deleting a non-existing override returns a safe, clear result.

## 12) Risks and Edge Cases

- Host confusion about why weekly hours are not shown on overridden dates.
- Timezone confusion when host and booker are in different regions.
- DST-related date perception issues.
- Silent stale availability after override change.

## 13) Mitigations

- Explicit UI messaging: “Date override replaces weekly availability for this date.”
- Clear timezone labeling in host and booker views.
- Fast reflection of override changes in visible slots.
- Deterministic behavior and messages for create/update/delete actions.

## 14) Acceptance Criteria

1. Host/admin can create a date override with custom windows for a date.
2. Host/admin can mark a date as fully unavailable.
3. Existing date override can be updated.
4. Existing date override can be deleted.
5. After delete, weekly availability is visible again for that date.
6. Booker-facing slot visibility reflects override precedence correctly.
7. Full-day unavailable override results in zero slots for that date.
8. Override actions are auditable.
