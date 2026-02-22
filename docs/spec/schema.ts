import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  time,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

export const availabilityRuleTypeEnum = pgEnum("availability_rule_type", ["WEEKLY", "DATE_OVERRIDE"]);
export const bookingStatusEnum = pgEnum("booking_status", ["CONFIRMED", "CANCELLED"]);
export const auditEntityTypeEnum = pgEnum("audit_entity_type", ["schedule", "availability_override", "booking"]);

// Placeholder identity tables so this schema can compile and migrate independently.
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  timezone: text("timezone").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const eventTypes = pgTable("event_types", {
  id: text("id").primaryKey(),
  hostUserId: text("host_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  durationMinutes: integer("duration_minutes").notNull(),
  bufferBeforeMinutes: integer("buffer_before_minutes").notNull(),
  bufferAfterMinutes: integer("buffer_after_minutes").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const availabilityRules = pgTable(
  "availability_rules",
  {
    id: text("id").primaryKey(),
    hostUserId: text("host_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: availabilityRuleTypeEnum("type").notNull(),
    weekday: smallint("weekday"),
    dateLocal: date("date_local"),
    startTimeLocal: time("start_time_local", { withTimezone: false }).notNull(),
    endTimeLocal: time("end_time_local", { withTimezone: false }).notNull(),
    isAvailable: boolean("is_available").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("availability_rules_weekday_range_check", sql`${table.weekday} IS NULL OR (${table.weekday} >= 0 AND ${table.weekday} <= 6)`),
    check("availability_rules_local_time_order_check", sql`${table.startTimeLocal} < ${table.endTimeLocal}`),
    check(
      "availability_rules_scope_by_type_check",
      sql`(
        (${table.type} = 'WEEKLY' AND ${table.weekday} IS NOT NULL AND ${table.dateLocal} IS NULL)
        OR
        (${table.type} = 'DATE_OVERRIDE' AND ${table.weekday} IS NULL AND ${table.dateLocal} IS NOT NULL)
      )`
    ),
    index("availability_rules_host_type_weekday_idx").on(table.hostUserId, table.type, table.weekday),
    index("availability_rules_host_type_date_local_idx").on(table.hostUserId, table.type, table.dateLocal),
  ]
);

// We keep a separate marker table so a date override can exist even when it has zero windows.
// Without this row, "no override configured" and "override configured as full-day unavailable" are indistinguishable.
export const availabilityOverrideDays = pgTable(
  "availability_override_days",
  {
    id: text("id").primaryKey(),
    hostUserId: text("host_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    dateLocal: date("date_local").notNull(),
    isFullDayUnavailable: boolean("is_full_day_unavailable").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("availability_override_days_host_date_uidx").on(table.hostUserId, table.dateLocal)]
);

export const bookings = pgTable(
  "bookings",
  {
    id: text("id").primaryKey(),
    eventTypeId: text("event_type_id")
      .notNull()
      .references(() => eventTypes.id, { onDelete: "restrict" }),
    hostUserId: text("host_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    bookerEmail: varchar("booker_email", { length: 320 }).notNull(),
    startUtc: timestamp("start_utc", { withTimezone: true }).notNull(),
    endUtc: timestamp("end_utc", { withTimezone: true }).notNull(),
    status: bookingStatusEnum("status").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("bookings_utc_range_check", sql`${table.startUtc} < ${table.endUtc}`),
    index("bookings_host_status_start_end_idx").on(table.hostUserId, table.status, table.startUtc, table.endUtc),
    index("bookings_event_type_start_end_idx").on(table.eventTypeId, table.startUtc, table.endUtc),
  ]
);
