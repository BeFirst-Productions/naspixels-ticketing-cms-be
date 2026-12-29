// The data model from docs/SCAFFOLD.md §3. Column names are camelCase here and snake_case in Postgres (casing: "snake_case").
import { sql } from "drizzle-orm";
import {
  boolean, check, customType, foreignKey, index, integer, jsonb, pgEnum, pgTable, smallint, text, timestamp, unique, uniqueIndex, uuid, date,
} from "drizzle-orm/pg-core";

const citext = customType<{ data: string }>({ dataType: () => "citext" });
const at = () => timestamp({ withTimezone: true });
const id = () => uuid().primaryKey().defaultRandom();
const stamps = {
  createdAt: at().notNull().defaultNow(),
  updatedAt: at().notNull().defaultNow().$onUpdate(() => new Date()),
};

export const role = pgEnum("role", ["admin", "supervisor", "technician", "customer"]);
export const ticketStatus = pgEnum("ticket_status", ["new", "under_review", "assigned", "accepted", "in_progress", "on_hold", "resolved", "closed", "reopened"]);
export const priority = pgEnum("priority", ["low", "medium", "high", "critical"]);
export const attachmentKind = pgEnum("attachment_kind", ["complaint", "before", "after", "report"]);
export const visitMode = pgEnum("visit_mode", ["onsite", "remote", "phone"]);
// "escalated" is no longer written; it stays so the history of tickets escalated before the feature went still reads
export const eventType = pgEnum("event_type", ["status_change", "assigned", "comment", "priority", "escalated", "attachment"]);

// the company: its people, emails and phones live on its showrooms, and each showroom has its own login
export const customers = pgTable("customers", {
  id: id(),
  companyName: text().notNull(),
  address: text(),
  notes: text(),
  isActive: boolean().notNull().default(true),
  ...stamps,
});

export const users = pgTable("users", {
  id: id(),
  email: citext().notNull().unique(),
  passwordHash: text().notNull(),
  role: role().notNull(),
  fullName: text().notNull(),
  phone: text(),
  customerId: uuid().references(() => customers.id),
  // a customer login belongs to one showroom and sees only it (migrations/0004)
  showroomId: uuid(),
  isActive: boolean().notNull().default(true),
  mustChangePassword: boolean().notNull().default(true),
  tempPasswordExpiresAt: at(),
  failedLogins: smallint().notNull().default(0),
  lockedUntil: at(),
  lastLoginAt: at(),
  ...stamps,
}, (t) => [
  // a customer login always belongs to a customer, and staff never do
  check("users_customer_link", sql`(${t.role} = 'customer') = (${t.customerId} is not null)`),
  check("users_showroom_link", sql`(${t.role} = 'customer') = (${t.showroomId} is not null)`),
  // the showroom must be the login's own company's
  foreignKey({ columns: [t.showroomId, t.customerId], foreignColumns: [showrooms.id, showrooms.customerId] }),
  index().on(t.customerId),
  index().on(t.showroomId),
]);

export const sessions = pgTable("sessions", {
  id: id(),
  userId: uuid().notNull().references(() => users.id, { onDelete: "cascade" }),
  refreshTokenHash: text().notNull().unique(),
  userAgent: text(),
  ip: text(),
  expiresAt: at().notNull(),
  revokedAt: at(),
  replacedBy: uuid(),
  ...stamps,
}, (t) => [index().on(t.userId)]);

export const passwordTokens = pgTable("password_tokens", {
  id: id(),
  userId: uuid().notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text().notNull().unique(),
  purpose: text().notNull().default("reset"),
  expiresAt: at().notNull(),
  usedAt: at(),
  ...stamps,
});

export const showrooms = pgTable("showrooms", {
  id: id(),
  customerId: uuid().notNull().references(() => customers.id),
  name: text().notNull(),
  address: text(),
  city: text(),
  emirate: text(),
  mapUrl: text(),
  contactPerson: text(),
  contactPhone: text(),
  ...stamps,
}, (t) => [index().on(t.customerId), unique().on(t.id, t.customerId)]);

// the desk's list of devices (the Devices page): what a device is, with no company or showroom. Adding one to a showroom
// copies its name, model and pixel pitch into the installed unit, and an edit here updates every unit made from it.
export const deviceCatalog = pgTable("device_catalog", {
  id: id(),
  name: text().notNull(),
  model: text(),
  pixelPitch: text(),
  ...stamps,
});

export const devices = pgTable("devices", {
  id: id(),
  customerId: uuid().notNull().references(() => customers.id),
  showroomId: uuid().notNull().references(() => showrooms.id),
  // null only for units added before the device list existed and never matched to it
  catalogId: uuid().references(() => deviceCatalog.id),
  name: text().notNull(),
  model: text(),
  serialNumber: text().notNull().unique(),
  pixelPitch: text(),
  size: text(),
  installDate: date(),
  warrantyUntil: date(),
  qrToken: text().notNull().unique(),
  notes: text(),
  ...stamps,
}, (t) => [index().on(t.customerId), index().on(t.showroomId), index().on(t.catalogId)]);

export const complaintCategories = pgTable("complaint_categories", {
  id: id(),
  name: text().notNull().unique(),
  isActive: boolean().notNull().default(true),
  ...stamps,
});

export const tickets = pgTable("tickets", {
  id: id(),
  // the default comes from migrations/0000_bootstrap.sql; a generated column would be NULL inside the BEFORE guard trigger
  ticketNo: text().notNull().unique().default(sql`app.next_ticket_no()`),
  customerId: uuid().notNull().references(() => customers.id),
  showroomId: uuid().notNull().references(() => showrooms.id),
  deviceId: uuid().notNull().references(() => devices.id),
  categoryId: uuid().notNull().references(() => complaintCategories.id),
  title: text().notNull(),
  description: text().notNull(),
  priority: priority().notNull().default("medium"),
  status: ticketStatus().notNull().default("new"),
  assignedTechnicianId: uuid().references(() => users.id),
  createdBy: uuid().notNull().references(() => users.id),
  validatedAt: at(),
  assignedAt: at(),
  acceptedAt: at(),
  startedAt: at(),
  resolvedAt: at(),
  closedAt: at(),
  reopenCount: integer().notNull().default(0),
  resolutionSummary: text(),
  customerRating: smallint(),
  customerFeedback: text(),
  closureConfirmedBy: uuid().references(() => users.id),
  ...stamps,
}, (t) => [
  check("tickets_rating_range", sql`${t.customerRating} between 1 and 5`),
  index().on(t.status),
  index().on(t.customerId),
  index().on(t.assignedTechnicianId),
  index().on(t.createdAt),
  index().on(t.deviceId), // the technician device policy looks tickets up by device
]);

// append-only: no update or delete policies in step 3
export const ticketEvents = pgTable("ticket_events", {
  id: id(),
  ticketId: uuid().notNull().references(() => tickets.id),
  actorId: uuid().references(() => users.id),
  type: eventType().notNull(),
  fromStatus: ticketStatus(),
  toStatus: ticketStatus(),
  note: text(),
  isInternal: boolean().notNull().default(false),
  meta: jsonb().$type<Record<string, unknown>>(),
  ...stamps,
}, (t) => [index().on(t.ticketId, t.createdAt)]);

export const ticketAttachments = pgTable("ticket_attachments", {
  id: id(),
  ticketId: uuid().notNull().references(() => tickets.id),
  kind: attachmentKind().notNull(),
  r2Key: text().notNull().unique(),
  mime: text().notNull(),
  sizeBytes: integer().notNull(),
  width: integer(),
  height: integer(),
  uploadedBy: uuid().notNull().references(() => users.id),
  confirmedAt: at(),
  ...stamps,
}, (t) => [index().on(t.ticketId)]);

export const technicianVisits = pgTable("technician_visits", {
  id: id(),
  ticketId: uuid().notNull().references(() => tickets.id),
  technicianId: uuid().notNull().references(() => users.id),
  mode: visitMode().notNull().default("onsite"),
  scheduledFor: at(),
  arrivedAt: at(),
  completedAt: at(),
  notes: text(),
  ...stamps,
}, (t) => [index().on(t.ticketId), index().on(t.technicianId, t.scheduledFor)]);

export const notifications = pgTable("notifications", {
  id: id(),
  userId: uuid().notNull().references(() => users.id, { onDelete: "cascade" }),
  ticketId: uuid().references(() => tickets.id),
  type: text().notNull(),
  title: text().notNull(),
  body: text(),
  readAt: at(),
  ...stamps,
}, (t) => [index().on(t.userId, t.createdAt)]);

// the browsers and phones that get a person's alerts as notifications (Web Push); app_system only, like sessions
export const pushSubscriptions = pgTable("push_subscriptions", {
  id: id(),
  userId: uuid().notNull().references(() => users.id, { onDelete: "cascade" }),
  endpoint: text().notNull().unique(),
  p256dh: text().notNull(),
  auth: text().notNull(),
  ...stamps,
}, (t) => [index().on(t.userId)]);

// append-only: non-ticket actions (account_created, invite_sent, invite_resent, user_deactivated, settings_changed, …)
export const auditLog = pgTable("audit_log", {
  id: id(),
  actorId: uuid().references(() => users.id),
  action: text().notNull(),
  entity: text().notNull(),
  entityId: uuid(),
  meta: jsonb().$type<Record<string, unknown>>(),
  ...stamps,
}, (t) => [index().on(t.createdAt)]);

export const settings = pgTable("settings", {
  id: id(),
  singleton: boolean().notNull().default(true),
  closureRequiresAdmin: boolean().notNull().default(false),
  reopenWindowDays: integer().notNull().default(7),
  tempPasswordTtlHours: integer().notNull().default(72),
  ...stamps,
}, (t) => [
  // one row only: singleton is always true and unique
  check("settings_singleton", sql`${t.singleton}`),
  uniqueIndex().on(t.singleton),
]);
