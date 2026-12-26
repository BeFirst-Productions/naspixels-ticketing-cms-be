// Reports (docs/SCAFFOLD.md §9). Each is a table of columns and rows over the same filtered tickets, sent as JSON for the
// reports page and the dashboard, or as Excel or PDF. Staff only; RLS shows staff every ticket.
import { and, asc, desc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import { alias, type SelectedFields } from "drizzle-orm/pg-core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { customers, devices, priority, showrooms, tickets, users, withUser, type Tx } from "@nas/db";
import { fail, perUser, type Deps } from "../app.ts";
import { reportPdf, reportXlsx, type Col, type Report } from "../export.ts";
import { isStaff } from "./tickets.ts";

const blank = (v: unknown) => (v === "" ? undefined : v);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-31.");
const Filters = z.object({
  from: z.preprocess(blank, Day.optional()),
  to: z.preprocess(blank, Day.optional()),
  customerId: z.preprocess(blank, z.uuid().optional()),
  showroomId: z.preprocess(blank, z.uuid().optional()),
  technicianId: z.preprocess(blank, z.uuid().optional()),
  model: z.preprocess(blank, z.string().trim().max(100).optional()),
  priority: z.preprocess(blank, z.enum(priority.enumValues).optional()),
  format: z.enum(["json", "xlsx", "pdf"]).default("json"),
});
type F = z.infer<typeof Filters>;
type Row = Record<string, unknown>;

const tech = alias(users, "tech");
// days are UAE days: "to" takes in the whole of its day
const day = (s: string) => new Date(`${s}T00:00:00+04:00`);
const model = sql<string>`coalesce(${devices.model}, ${devices.name})`;
const where = (f: F) => [
  f.from ? gte(tickets.createdAt, day(f.from)) : undefined,
  f.to ? lt(tickets.createdAt, new Date(day(f.to).getTime() + 864e5)) : undefined,
  f.customerId ? eq(tickets.customerId, f.customerId) : undefined,
  f.showroomId ? eq(tickets.showroomId, f.showroomId) : undefined,
  f.technicianId ? eq(tickets.assignedTechnicianId, f.technicianId) : undefined,
  f.model ? eq(model, f.model) : undefined,
  f.priority ? eq(tickets.priority, f.priority) : undefined,
];
const q = (tx: Tx, cols: SelectedFields, f: F, ...extra: (SQL | undefined)[]) => tx.select(cols).from(tickets)
  .innerJoin(customers, eq(customers.id, tickets.customerId))
  .innerJoin(showrooms, eq(showrooms.id, tickets.showroomId))
  .innerJoin(devices, eq(devices.id, tickets.deviceId))
  .leftJoin(tech, eq(tech.id, tickets.assignedTechnicianId))
  .where(and(...where(f), ...extra))
  .$dynamic();

const open = sql`${tickets.status} not in ('resolved', 'closed')`;
const done = sql`${tickets.status} in ('resolved', 'closed')`;
const n = (filter?: SQL) => (filter ? sql`count(*) filter (where ${filter})` : sql`count(*)`).mapWith(Number);
// over the resolved or closed ones: hours from filing to the fix
const hours = sql`round((avg(extract(epoch from ${tickets.resolvedAt} - ${tickets.createdAt}) / 3600) filter (where ${done}))::numeric, 1)`.mapWith(Number);

const STATUS: Record<string, string> = {
  new: "New", under_review: "Under review", assigned: "Assigned", accepted: "Accepted", in_progress: "In progress",
  on_hold: "On hold", resolved: "Resolved", closed: "Closed", reopened: "Reopened",
};
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const labels = (rows: Row[]) => rows.map((r) => ({
  ...r,
  ...(typeof r.status === "string" ? { status: STATUS[r.status] } : {}),
  ...(typeof r.priority === "string" ? { priority: cap(r.priority) } : {}),
}));

// the columns a ticket list shows; id is for links on the page, not a column
const listCols = { id: tickets.id, ticketNo: tickets.ticketNo, title: tickets.title, customer: customers.companyName, showroom: showrooms.name, priority: tickets.priority, status: tickets.status, technician: tech.fullName };
const LIST: Col[] = [{ key: "ticketNo", label: "Ticket" }, { key: "title", label: "Complaint" }, { key: "customer", label: "Company" }, { key: "showroom", label: "Showroom" },
  { key: "priority", label: "Priority" }, { key: "status", label: "Status" }, { key: "technician", label: "Technician" }];
const c = (key: string, label: string, kind?: Col["kind"]): Col => ({ key, label, kind });

const REPORTS: Record<string, { title: string; columns: Col[]; run: (tx: Tx, f: F) => Promise<Row[]> }> = {
  summary: {
    title: "Summary",
    columns: [c("open", "Open", "num"), c("unassigned", "Unassigned", "num"), c("reopened", "Reopened", "num"), c("done", "Resolved or closed", "num")],
    run: (tx, f) => q(tx, { open: n(open), unassigned: n(sql`${open} and ${tickets.assignedTechnicianId} is null`), reopened: n(sql`${tickets.status} = 'reopened'`), done: n(done) }, f),
  },
  "by-month": {
    title: "Complaints by month",
    columns: [c("month", "Month"), c("complaints", "Complaints", "num"), c("open", "Still open", "num")],
    run: (tx, f) => {
      const key = sql`to_char(${tickets.createdAt} at time zone 'Asia/Dubai', 'YYYY-MM')`;
      // key (2026-12) sorts and matches; month (Dec 2026) reads
      return q(tx, { month: sql<string>`to_char(${tickets.createdAt} at time zone 'Asia/Dubai', 'Mon YYYY')`, key: sql<string>`${key}`, complaints: n(), open: n(open) }, f)
        .groupBy(key, sql`1`).orderBy(key);
    },
  },
  "pending-by-priority": {
    title: "Pending by priority",
    columns: [c("priority", "Priority"), c("open", "Open", "num"), c("unassigned", "Unassigned", "num")],
    run: (tx, f) => q(tx, { priority: tickets.priority, open: n(), unassigned: n(sql`${tickets.assignedTechnicianId} is null`) }, f, open)
      .groupBy(tickets.priority).orderBy(desc(tickets.priority)),
  },
  "by-customer": {
    title: "Tickets by company and showroom",
    columns: [c("customer", "Company"), c("showroom", "Showroom"), c("tickets", "Tickets", "num"), c("open", "Open", "num")],
    run: (tx, f) => q(tx, { customer: customers.companyName, showroom: showrooms.name, tickets: n(), open: n(open) }, f)
      .groupBy(customers.id, showrooms.id).orderBy(asc(customers.companyName), asc(showrooms.name)),
  },
  "by-model": {
    title: "Tickets by device model",
    columns: [c("model", "Model"), c("tickets", "Tickets", "num"), c("open", "Open", "num"), c("reopened", "Reopened", "num")],
    run: (tx, f) => q(tx, { model, tickets: n(), open: n(open), reopened: n(sql`${tickets.reopenCount} > 0`) }, f)
      .groupBy(model).orderBy(sql`2 desc`, model),
  },
  technicians: {
    title: "Technicians: assigned and completed",
    columns: [c("technician", "Technician"), c("assigned", "Assigned", "num"), c("open", "Open", "num"), c("completed", "Completed", "num"),
      c("avgHours", "Average time to fix", "hours")],
    run: (tx, f) => q(tx, { technician: sql<string>`${tech.fullName}`, assigned: n(), open: n(open), completed: n(done), avgHours: hours }, f,
      sql`${tickets.assignedTechnicianId} is not null`).groupBy(tech.id, tech.fullName).orderBy(asc(tech.fullName)),
  },
  "resolution-time": {
    title: "Average resolution time",
    columns: [c("priority", "Priority"), c("resolved", "Resolved or closed", "num"), c("avgHours", "Average time to fix", "hours")],
    run: (tx, f) => q(tx, { priority: tickets.priority, resolved: n(done), avgHours: hours }, f, done)
      .groupBy(tickets.priority).orderBy(desc(tickets.priority)),
  },
  reopened: {
    title: "Reopened tickets",
    columns: [...LIST, c("reopened", "Times reopened", "num"), c("createdAt", "Filed", "date")],
    run: (tx, f) => q(tx, { ...listCols, reopened: tickets.reopenCount, createdAt: tickets.createdAt }, f, sql`${tickets.reopenCount} > 0`)
      .orderBy(desc(tickets.createdAt)),
  },
  "customer-history": {
    title: "Company history",
    columns: [c("ticketNo", "Ticket"), c("createdAt", "Filed", "date"), c("showroom", "Showroom"), c("device", "Device"), c("title", "Complaint"),
      c("status", "Status"), c("technician", "Technician"), c("resolvedAt", "Resolved", "date"), c("rating", "Rating", "num")],
    run: (tx, f) => {
      if (!f.customerId) throw fail(400, "CUSTOMER_REQUIRED");
      return q(tx, { id: tickets.id, ticketNo: tickets.ticketNo, createdAt: tickets.createdAt, showroom: showrooms.name, device: devices.name, title: tickets.title,
        status: tickets.status, technician: tech.fullName, resolvedAt: tickets.resolvedAt, rating: tickets.customerRating }, f).orderBy(desc(tickets.createdAt));
    },
  },
};
export const REPORT_NAMES = Object.keys(REPORTS);

const say = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
// a file is named for the UAE day it was made: 2026-12-10
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" });

// what the filters were, in words, for the top of an exported file
async function about(tx: Tx, f: F) {
  const name = async (table: typeof customers | typeof showrooms | typeof users, id: string | undefined) => {
    if (!id) return null;
    const col = table === customers ? customers.companyName : table === showrooms ? showrooms.name : users.fullName;
    return (await tx.select({ v: col }).from(table).where(inArray(table.id, [id])))[0]?.v ?? "unknown";
  };
  const parts = [
    f.from || f.to ? `filed ${f.from ? `from ${say.format(new Date(f.from))} ` : ""}${f.to ? `to ${say.format(new Date(f.to))}` : "until now"}` : "all dates",
    f.customerId && `customer ${await name(customers, f.customerId)}`,
    f.showroomId && `showroom ${await name(showrooms, f.showroomId)}`,
    f.model && `model ${f.model}`,
    f.technicianId && `technician ${await name(users, f.technicianId)}`,
    f.priority && `${f.priority} priority`,
  ].filter(Boolean);
  return `Tickets ${parts.join(", ")}.`;
}

export function reportRoutes(app: FastifyInstance, { db }: Deps) {
  app.addHook("preHandler", async (req, reply) => {
    if (!isStaff(req.user!.role)) return reply.code(403).send({ error: "FORBIDDEN" });
  });

  // the dashboard and the reports page read JSON; only a file is costly to make
  const files = perUser("export", 10, "1 minute", (req) => !["xlsx", "pdf"].includes((req.query as { format?: string }).format ?? ""));
  app.get("/reports/:name", files, async (req, reply) => {
    const { name } = z.object({ name: z.string() }).parse(req.params);
    const def = REPORTS[name];
    if (!def) throw fail(404, "NOT_FOUND");
    const f = Filters.parse(req.query);
    const { rows, words } = await withUser(db, req.user!, async (tx) => ({
      rows: labels(await def.run(tx, f)),
      words: f.format === "json" ? "" : await about(tx, f),
    }));
    const report: Report = { title: def.title, columns: def.columns, rows };
    if (f.format === "json") return report;
    const file = `${name}-${today.format(new Date())}.${f.format}`;
    reply.header("content-disposition", `attachment; filename="${file}"`);
    if (f.format === "xlsx") {
      return reply.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").send(await reportXlsx(report, words));
    }
    return reply.type("application/pdf").send(await reportPdf(report, words));
  });
}
