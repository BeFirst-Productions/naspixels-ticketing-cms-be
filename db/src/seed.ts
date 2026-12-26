// Seeds a fresh database: 1 admin, 1 supervisor, 3 technicians, 2 customers with showrooms and devices, 30 tickets.
// Deterministic (fixed random seed), so every fresh branch gets the same data. Refuses to touch a database that already has users.
import { randomBytes } from "node:crypto";
import { hash } from "@node-rs/argon2";
import { sql } from "drizzle-orm";
import pg from "pg";
import { CATEGORIES } from "./categories.ts";
import { createDb } from "./index.ts";
import * as s from "./schema.ts";

try { process.loadEnvFile("../.env"); } catch {}

const url = process.env.DATABASE_URL_MIGRATE;
const password = process.env.SEED_PASSWORD;
if (!url) throw new Error("DATABASE_URL_MIGRATE is not set (see .env.example).");
if (!password || password.length < 10) throw new Error("SEED_PASSWORD must be set and at least 10 characters (see .env.example).");
if (process.env.NODE_ENV === "production") throw new Error("Refusing to seed with NODE_ENV=production.");

type Status = (typeof s.ticketStatus.enumValues)[number];
type Priority = (typeof s.priority.enumValues)[number];
type Mode = (typeof s.visitMode.enumValues)[number];

// mulberry32: a tiny seeded PRNG
let state = 20261209;
const rand = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)];
const H = 36e5;
const NOW = Date.now();
const ago = (hours: number) => new Date(NOW - hours * H);
const plus = (d: Date, hours: number) => new Date(d.getTime() + hours * H);

const COMPLAINTS: [category: string, title: string, description: string][] = [
  ["Display fault", "Lines on the left section", "Part of the screen shows horizontal lines on the left section since this morning."],
  ["Power", "Wall does not power on", "The video wall stays black after the morning restart."],
  ["Dead pixels", "Dark patch in the lower right corner", "A block of dead pixels in the lower right corner, about 20 cm wide."],
  ["Controller", "Touch does not respond", "The kiosk shows content but ignores touch."],
  ["Content", "Screen shows the wrong playlist", "The evening playlist plays all day."],
  ["Display fault", "Colour shift on two cabinets", "Two cabinets look warmer than the rest."],
  ["Power", "Flicker after rain", "The outdoor screen flickers after rain."],
  ["Dead pixels", "Single dead pixel row", "One row of pixels stays dark."],
  ["Controller", "Screen restarts every hour", "The screen goes black and restarts about once an hour."],
  ["Display fault", "Brightness too low in daylight", "The image is hard to read in the afternoon sun."],
  ["Other", "Loose cabinet frame", "One cabinet on the top row sits out of line with the rest."],
];
const HOLD_REASONS = ["waiting for a spare module", "waiting for the customer", "waiting for site access"];
const RESOLUTIONS = ["Replaced one module and recalibrated the cabinet.", "Reseated the receiving card.", "Replaced the power supply and tested for an hour.", "Updated the controller firmware and reloaded the playlist."];
const FEEDBACK = ["Fixed the same day.", "Quick and tidy work.", null, "Took two visits, but it works now."];

// how many of the 30 tickets end in each status
const PLAN: [Status, number][] = [["new", 3], ["under_review", 3], ["assigned", 4], ["accepted", 3], ["in_progress", 5], ["on_hold", 2], ["resolved", 4], ["closed", 5], ["reopened", 1]];
const PRIORITIES: Priority[] = ["low", "medium", "medium", "high", "high", "critical"];
const ORDER: Status[] = ["new", "under_review", "assigned", "accepted", "in_progress", "resolved", "closed"];

const client = new pg.Client({ connectionString: url });
await client.connect();
const db = createDb(client);

try {
  const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(s.users);
  if (count > 0) throw new Error(`The database already has ${count} users. Seed runs only on a fresh branch.`);

  await db.transaction(async (tx) => {
    const passwordHash = await hash(password);
    const qr = () => randomBytes(16).toString("base64url");

    await tx.insert(s.settings).values({});
    const cats = await tx.insert(s.complaintCategories).values(CATEGORIES.map((name) => ({ name }))).returning();
    const catId = (name: string) => cats.find((c) => c.name === name)!.id;

    const staff = await tx.insert(s.users).values([
      { email: "admin@example.com", fullName: "Admin", role: "admin" as const },
      { email: "supervisor@example.com", fullName: "Supervisor", role: "supervisor" as const },
      { email: "arun@example.com", fullName: "Arun M.", role: "technician" as const },
      { email: "faisal@example.com", fullName: "Faisal R.", role: "technician" as const },
      { email: "joseph@example.com", fullName: "Joseph T.", role: "technician" as const },
    ].map((u) => ({ ...u, passwordHash, mustChangePassword: false }))).returning();
    const supervisor = staff[1];
    const techs = staff.slice(2);

    const [motors, retail] = await tx.insert(s.customers).values([
      { companyName: "Example Motors LLC", address: "Al Quoz Industrial 3, Dubai" },
      { companyName: "Sample Retail Co.", address: "Al Majaz, Sharjah" },
    ]).returning();

    const rooms = await tx.insert(s.showrooms).values([
      { customerId: motors.id, name: "Showroom A", city: "Dubai", emirate: "Dubai", address: "Al Quoz Industrial 3", contactPerson: "Showroom manager" },
      { customerId: motors.id, name: "Showroom B", city: "Dubai", emirate: "Dubai", address: "Deira", contactPerson: "Showroom manager" },
      { customerId: motors.id, name: "Showroom C", city: "Sharjah", emirate: "Sharjah", address: "Al Khan", contactPerson: "Showroom manager" },
      { customerId: retail.id, name: "Mall store", city: "Sharjah", emirate: "Sharjah", address: "Al Majaz", contactPerson: "Store manager" },
      { customerId: retail.id, name: "Warehouse outlet", city: "Ajman", emirate: "Ajman", address: "Al Jurf", contactPerson: "Outlet manager" },
    ]).returning();

    // one login per showroom, which sees only that showroom
    const customerUsers = await tx.insert(s.users).values([
      "service@example.com", "showroom-b@example.com", "showroom-c@example.com", "facilities@example.org", "outlet@example.org",
    ].map((email, i) => ({
      email, fullName: rooms[i].contactPerson!, customerId: rooms[i].customerId, showroomId: rooms[i].id,
      role: "customer" as const, passwordHash, mustChangePassword: false,
    }))).returning();

    // the desk's device list: each seeded unit is its own entry in it
    const units = [
      { showroom: 0, name: "Indoor LED panel", model: "NP-IN P2.5", serialNumber: "SN 20931", pixelPitch: "2.5 mm", size: "4 × 2.25 m", installDate: "2025-03-14", warrantyUntil: "2028-03-14" },
      { showroom: 0, name: "Interactive kiosk", model: "NP-K55", serialNumber: "SN 31208", pixelPitch: "1.8 mm", size: "55 in", installDate: "2025-03-14", warrantyUntil: "2027-03-14" },
      { showroom: 1, name: "Outdoor LED screen", model: "NP-OUT P6", serialNumber: "SN 18855", pixelPitch: "6 mm", size: "6 × 3 m", installDate: "2024-06-02", warrantyUntil: "2026-06-02" },
      { showroom: 2, name: "COB video wall", model: "NP-COB P1.2", serialNumber: "SN 40117", pixelPitch: "1.2 mm", size: "5 × 2.8 m", installDate: "2026-01-20", warrantyUntil: "2029-01-20" },
      { showroom: 3, name: "Window LED screen", model: "NP-IN P3.9", serialNumber: "SN 22410", pixelPitch: "3.9 mm", size: "3 × 2 m", installDate: "2025-09-01", warrantyUntil: "2027-09-01" },
      { showroom: 3, name: "Checkout kiosk", model: "NP-K32", serialNumber: "SN 31877", pixelPitch: "1.5 mm", size: "32 in", installDate: "2025-09-01", warrantyUntil: "2026-09-01" },
      { showroom: 4, name: "Facade LED screen", model: "NP-OUT P8", serialNumber: "SN 19002", pixelPitch: "8 mm", size: "8 × 4 m", installDate: "2024-11-15", warrantyUntil: "2027-11-15" },
    ];
    const rows: (typeof s.devices.$inferInsert)[] = [];
    for (const { showroom, ...d } of units) {
      const [entry] = await tx.insert(s.deviceCatalog).values({ name: d.name, model: d.model, pixelPitch: d.pixelPitch }).returning();
      rows.push({ ...d, catalogId: entry.id, showroomId: rooms[showroom].id, customerId: rooms[showroom].customerId, qrToken: qr() });
    }
    const devices = await tx.insert(s.devices).values(rows).returning();

    // build every ticket's history in memory, then insert them oldest first so NP numbers follow the dates
    const plans = PLAN.flatMap(([status, n]) => Array.from({ length: n }, () => status));
    const drafts = plans.map((final, i) => {
      const done = final === "resolved" || final === "closed" || final === "reopened";
      // closed and reopened tickets reach back five months; open ones arrived in the last three days
      const createdAt = ago(done ? 24 * (10 + rand() * 140) : 1 + rand() * 24 * 3);
      const device = pick(devices);
      const [category, title, description] = pick(COMPLAINTS);
      const prio = PRIORITIES[i % PRIORITIES.length];
      const tech = techs[i % techs.length];
      const owner = customerUsers.find((u) => u.showroomId === device.showroomId)!;
      return { final, createdAt, device, category, title, description, prio, tech, owner, i };
    }).toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

    for (const d of drafts) {
      const target = d.final === "on_hold" ? "in_progress" : d.final === "reopened" ? "closed" : d.final;
      const steps = ORDER.slice(0, ORDER.indexOf(target) + 1);
      // keep every step in the past: open tickets have at most their age to spread over
      const age = (NOW - d.createdAt.getTime()) / H;
      const gap = Math.min(4, age / (steps.length + 2));
      let t = d.createdAt;
      const when: Partial<Record<Status, Date>> = { new: t };
      for (const st of steps.slice(1)) { t = plus(t, gap * (0.5 + rand())); when[st] = t; }
      if (d.final === "on_hold") when.on_hold = plus(t, gap * 0.5);
      if (d.final === "reopened") when.reopened = plus(t, 24);

      const assigned = !!when.assigned;
      const rating = when.closed ? 3 + Math.floor(rand() * 3) : null;
      const [ticket] = await tx.insert(s.tickets).values({
        customerId: d.device.customerId, showroomId: d.device.showroomId, deviceId: d.device.id, categoryId: catId(d.category),
        title: d.title, description: d.description, priority: d.prio, status: d.final, createdBy: d.owner.id,
        assignedTechnicianId: assigned ? d.tech.id : null,
        validatedAt: when.under_review, assignedAt: when.assigned, acceptedAt: when.accepted, startedAt: when.in_progress,
        resolvedAt: when.resolved, closedAt: when.closed, reopenCount: d.final === "reopened" ? 1 : 0,
        resolutionSummary: when.resolved ? pick(RESOLUTIONS) : null,
        customerRating: rating, customerFeedback: rating ? pick(FEEDBACK) : null, closureConfirmedBy: when.closed ? d.owner.id : null,
        createdAt: d.createdAt, updatedAt: when.reopened ?? when.on_hold ?? t,
      }).returning();

      const ev = (at: Date, actorId: string, values: Partial<typeof s.ticketEvents.$inferInsert>) =>
        ({ ticketId: ticket.id, actorId, createdAt: at, updatedAt: at, type: "status_change" as const, ...values });
      const status = (at: Date | undefined, actorId: string, from: Status | null, to: Status, note?: string) =>
        at ? [ev(at, actorId, { fromStatus: from, toStatus: to, note })] : [];

      await tx.insert(s.ticketEvents).values([
        ...status(when.new, d.owner.id, null, "new", "Complaint submitted"),
        ...status(when.under_review, supervisor.id, "new", "under_review"),
        ...(when.under_review ? [ev(when.under_review, supervisor.id, { type: "priority", note: `Priority set to ${d.prio}` })] : []),
        ...(when.assigned ? [ev(when.assigned, supervisor.id, { type: "assigned", fromStatus: "under_review", toStatus: "assigned", note: `Assigned to ${d.tech.fullName}`, meta: { technicianId: d.tech.id } })] : []),
        ...status(when.accepted, d.tech.id, "assigned", "accepted"),
        ...status(when.in_progress, d.tech.id, "accepted", "in_progress", "Work started on site"),
        ...(when.in_progress && d.i % 3 === 0 ? [ev(when.in_progress, supervisor.id, { type: "comment", note: "Spare module reserved from stock", isInternal: true })] : []),
        ...status(when.on_hold, d.tech.id, "in_progress", "on_hold", `On hold: ${pick(HOLD_REASONS)}`),
        ...status(when.resolved, d.tech.id, "in_progress", "resolved", ticket.resolutionSummary ?? undefined),
        ...status(when.closed, d.owner.id, "resolved", "closed", "Customer confirmed the fix"),
        ...status(when.reopened, d.owner.id, "closed", "reopened", "The problem came back"),
      ]);

      if (when.accepted) {
        const mode: Mode = pick(["onsite", "onsite", "onsite", "remote", "phone"] as const);
        await tx.insert(s.technicianVisits).values({
          ticketId: ticket.id, technicianId: d.tech.id, mode,
          scheduledFor: when.in_progress ?? plus(when.accepted, 20),
          arrivedAt: when.in_progress ?? null, completedAt: when.resolved ?? null,
          notes: when.resolved ? ticket.resolutionSummary : null,
        });
      }
    }
  });

  const counts = await db.execute<{ t: string; n: number }>(sql`
    select 'users' t, count(*)::int n from users union all select 'customers', count(*)::int from customers
    union all select 'showrooms', count(*)::int from showrooms union all select 'device_catalog', count(*)::int from device_catalog union all select 'devices', count(*)::int from devices
    union all select 'tickets', count(*)::int from tickets union all select 'ticket_events', count(*)::int from ticket_events
    union all select 'technician_visits', count(*)::int from technician_visits`);
  console.log("Seeded:", counts.rows.map((r) => `${r.n} ${r.t}`).join(", "));
} finally {
  await client.end();
}
