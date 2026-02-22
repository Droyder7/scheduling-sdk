**`users`**
Purpose: host identity + timezone-of-truth (since no `schedules` table).

- `id`: primary identity for ownership and FKs.
- `timezone`: required to interpret `weekday`, `date_local`, and local-time windows correctly (especially DST).
- `created_at`, `updated_at`: audit trail and operational debugging.

**`event_types`**
Purpose: booking configuration per host (even if one per host in MVP).

- `id`: event type identity.
- `host_user_id`: owner host; used to resolve availability and booking scope.
- `duration_minutes`: slot length rule.
- `buffer_before_minutes`: padding before meeting, affects effective busy time.
- `buffer_after_minutes`: padding after meeting, affects effective busy time.
- `created_at`, `updated_at`: change tracking.

**`availability_rules`**
Purpose: stores actual availability windows (weekly or per-date override windows).

- `id`: row identity.
- `host_user_id`: whose availability this rule belongs to.
- `type` (`WEEKLY` | `DATE_OVERRIDE`): rule mode.
- `weekday`: used only for weekly rules (0..6).
- `date_local`: used only for date overrides (`YYYY-MM-DD` in host timezone).
- `start_time_local`, `end_time_local`: local window boundaries.
- `is_available`: supports future negative/closed windows without schema change.
- `created_at`, `updated_at`: mutation history.

Key checks/indexes rationale:
- shape check ensures weekly uses `weekday` and override uses `date_local`.
- time-order check ensures `start < end`.
- host+type+weekday/date indexes make slot resolution efficient.

**`availability_override_days`**
Purpose: explicit override marker per date, including “override with zero windows”.

- `id`: row identity.
- `host_user_id`: owner host.
- `date_local`: overridden date.
- `is_full_day_unavailable`: explicit closed-day intent.
- `created_at`, `updated_at`: tracking.

Why separate table:
- distinguishes:
  - no override exists (fallback to weekly), vs
  - override exists with no windows (full-day unavailable).
- unique `(host_user_id, date_local)` enforces one logical override record per date.

**`bookings`**
Purpose: durable source of truth for blocked time.

- `id`: booking identity.
- `event_type_id`: links booking to event configuration.
- `host_user_id`: conflict checks are host-scoped.
- `booker_email`: minimal booker identity/contact for MVP.
- `start_utc`, `end_utc`: canonical booking interval in UTC.
- `status` (`CONFIRMED` | `CANCELLED`): lifecycle and conflict eligibility.
- `created_at`, `updated_at`: auditability.

Key constraints/indexes rationale:
- `start_utc < end_utc` protects interval integrity.
- host/status/time index supports fast overlap/conflict checks.
- event_type/time index supports event-type queries/reporting.