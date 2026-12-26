// Tickets (docs/SCAFFOLD.md §6, §7): complaints, the customer's confirm / reopen / rating, the service desk's moves, and the files.
// Everything runs under withUser, so RLS picks the tickets, and the guard trigger limits which columns a role may change.
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, notInArray, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  attachmentKind, complaintCategories, ticketStatus, customers, devices, priority, settings, showrooms, technicianVisits, ticketAttachments,
  ticketEvents, tickets, users, visitMode, withUser, type AuthUser, type Tx,
} from "@nas/db";
import { fail, perUser, type Deps } from "../app.ts";
import { EXT, MAX_BYTES } from "../storage.ts";

type Status = (typeof ticketStatus.enumValues)[number];
type Settings = { closureRequiresAdmin: boolean; reopenWindowDays: number };
type Current = { status: Status; closedAt: Date | null; closureConfirmedBy: string | null };

export const isStaff = (role: AuthUser["role"]) => role === "admin" || role === "supervisor";
// route options for what a supervisor may not do
export const adminOnly = {
  preHandler: async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.user!.role !== "admin") return reply.code(403).send({ error: "FORBIDDEN" });
  },
};
const isOpen = (status: Status) => status !== "resolved" && status !== "closed";

// The rows of the transition table (§6) for each role. RLS already limits a technician to their own jobs.
// The same status can mean two moves: "closed" from under_review is a rejection, from resolved an approved closure.
export function next(t: Current, role: AuthUser["role"], s: Settings, now = new Date()): Status[] {
  const inWindow = !!t.closedAt && now.getTime() - t.closedAt.getTime() < s.reopenWindowDays * 864e5;
  const reopen: Status[] = t.status === "resolved" || (t.status === "closed" && inWindow) ? ["reopened"] : [];
  if (isStaff(role)) {
    if (t.status === "under_review") return ["assigned", "closed"];
    if (t.status === "assigned" || t.status === "accepted" || t.status === "reopened") return ["assigned"];
    return [...(t.status === "resolved" && s.closureRequiresAdmin ? ["closed" as const] : []), ...reopen];
  }
  if (role === "technician") {
    if (t.status === "assigned") return ["accepted"];
    if (t.status === "accepted" || t.status === "on_hold") return ["in_progress"];
    return t.status === "in_progress" ? ["on_hold", "resolved"] : [];
  }
  if (role !== "customer") return [];
  // with closure_requires_admin the customer's confirmation is recorded once, and the service desk closes the ticket
  return [...(t.status === "resolved" && !(s.closureRequiresAdmin && t.closureConfirmedBy) ? ["closed" as const] : []), ...reopen];
}

// the inbox shows a line, not the whole complaint: its first sentence, cut at a word near 80 characters
export function titleFrom(description: string) {
  const first = description.trim().split(/\n|(?<=[.!?])\s/)[0].replace(/[.!?]+$/, "");
  if (first.length <= 80) return first;
  return `${first.slice(0, 80).replace(/\s+\S*$/, "")}…`;
}

const Id = z.object({ id: z.uuid() });
const New = z.object({
  deviceId: z.uuid("Choose the device."),
  categoryId: z.uuid("Pick the closest match."),
  description: z.string().trim().min(10, "Write at least a sentence: where on the screen, and since when.").max(4000),
});
const Rating = z.coerce.number().int().min(1, "Choose a rating.").max(5);
const Note = z.string().trim().max(2000);
// the form's datetime-local value, read as UAE time (UTC+4 all year, no daylight saving)
const When = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "Pick a date and time.").transform((s) => new Date(`${s}:00+04:00`));
const Mode = z.enum(visitMode.enumValues);
const HOLD = { parts: "waiting for parts", customer: "waiting for the customer", access: "waiting for site access" } as const;
const say = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const Move = z.discriminatedUnion("to", [
  // a rejection (from under_review) carries the reason the customer reads in `note`
  z.object({ to: z.literal("closed"), rating: Rating.optional(), feedback: Note.optional(), note: Note.optional() }),
  z.object({ to: z.literal("reopened"), note: Note.min(3, "Tell the technician what came back.") }),
  z.object({ to: z.literal("assigned"), technicianId: z.uuid("Pick the technician who takes this job."), priority: z.enum(priority.enumValues).optional() }),
  // the technician's moves; a visit time is optional when accepting
  z.object({ to: z.literal("accepted"), visitAt: z.literal("").or(When).optional(), mode: Mode.optional() }),
  z.object({ to: z.literal("in_progress") }),
  z.object({ to: z.literal("on_hold"), reason: z.enum(Object.keys(HOLD) as (keyof typeof HOLD)[], "Pick what the job is waiting for.") }),
  z.object({ to: z.literal("resolved"), note: Note.min(10, "Say what you changed, so the next visit starts from it."), mode: Mode }),
]);
const Presign = z.object({
  kind: z.enum(attachmentKind.enumValues),
  mime: z.enum(Object.keys(EXT) as [string, ...string[]], "Send photos (JPEG, PNG, WebP, HEIC) or a PDF."),
  size: z.int().positive().max(MAX_BYTES, "Each file can be up to 10 MB."),
});
const PER_KIND = 8;
const PAGE = 50;

export function ticketRoutes(app: FastifyInstance, { db, storage }: Deps) {
  const rls = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>) => withUser(db, req.user!, fn);
  const tech = alias(users, "tech");
  const settingsOf = async (tx: Tx): Promise<Settings> =>
    (await tx.select({ closureRequiresAdmin: settings.closureRequiresAdmin, reopenWindowDays: settings.reopenWindowDays }).from(settings))[0]
    ?? { closureRequiresAdmin: false, reopenWindowDays: 7 };
  // clock_timestamp, not the transaction's now(), so two events of one move keep their order
  // and noted on the request, so the notifier hears of it after the commit (app.ts, onResponse)
  // `kind` picks who is told and how (notify.ts, RULES): the new status or the event's type, unless said otherwise
  const event = (tx: Tx, req: FastifyRequest, ticketId: string, values: Omit<typeof ticketEvents.$inferInsert, "ticketId" | "actorId">,
    kind: string = values.type === "status_change" ? values.toStatus! : values.type) => {
    req.events.push({ ticketId, kind, note: values.note ?? null });
    return tx.insert(ticketEvents).values({ ticketId, actorId: req.user!.id, createdAt: sql`clock_timestamp()`, ...values });
  };
  const rated = (rating: number, feedback?: string) => `${rating} out of 5${feedback ? `: ${feedback}` : ""}`;
  // staff-only moves; RLS and the guard trigger would refuse them anyway, this says so before any write
  const staffOnly = (req: FastifyRequest) => { if (!isStaff(req.user!.role)) throw fail(403, "FORBIDDEN"); };

  app.get("/categories", (req) => rls(req, (tx) =>
    tx.select({ id: complaintCategories.id, name: complaintCategories.name }).from(complaintCategories)
      .where(eq(complaintCategories.isActive, true)).orderBy(asc(complaintCategories.name))));

  const visitAt = sql<Date | null>`(select ${technicianVisits.scheduledFor} from ${technicianVisits} where ${technicianVisits.ticketId} = ${tickets.id}
    and ${technicianVisits.completedAt} is null and ${technicianVisits.scheduledFor} is not null order by ${technicianVisits.scheduledFor} limit 1)`;
  const row = {
    id: tickets.id, ticketNo: tickets.ticketNo, title: tickets.title, status: tickets.status, priority: tickets.priority,
    createdAt: tickets.createdAt,
    customer: customers.companyName, showroom: showrooms.name, device: devices.name, model: devices.model, technician: tech.fullName,
    // the next visit still to happen (RLS on visits follows the ticket)
    visitAt: visitAt.mapWith(technicianVisits.scheduledFor),
  };
  // the technician's name shows only where RLS lets the caller read their user row (customers: their own tickets' technicians)
  const listed = (tx: Tx) => tx.select(row).from(tickets)
    .innerJoin(customers, eq(customers.id, tickets.customerId))
    .innerJoin(showrooms, eq(showrooms.id, tickets.showroomId))
    .innerJoin(devices, eq(devices.id, tickets.deviceId))
    .leftJoin(tech, eq(tech.id, tickets.assignedTechnicianId));

  // the lists the pages show as tabs, each with its count
  const open = sql`${tickets.status} not in ('resolved', 'closed')`;
  const VIEWS = {
    all: sql`true`,
    open,
    new: sql`${tickets.status} in ('new', 'under_review')`,
    unassigned: sql`${open} and ${tickets.assignedTechnicianId} is null`,
    reopened: sql`${tickets.status} = 'reopened'`,
    done: sql`${tickets.status} in ('resolved', 'closed')`,
    resolved: sql`${tickets.status} = 'resolved'`,
    closed: sql`${tickets.status} = 'closed'`,
    active: sql`${open} and ${tickets.status} <> 'on_hold'`,
    hold: sql`${tickets.status} = 'on_hold'`,
  };
  // by the next visit, which means a lookup per ticket: only for a technician, whose tickets are few
  const TECH_VIEWS = {
    today: sql`(${visitAt} at time zone 'Asia/Dubai')::date = (now() at time zone 'Asia/Dubai')::date`,
    visits: sql`${open} and ${visitAt} is not null`,
  };
  const List = z.object({
    view: z.enum([...Object.keys(VIEWS), ...Object.keys(TECH_VIEWS)] as (keyof typeof VIEWS | keyof typeof TECH_VIEWS)[]).default("all"),
    q: z.string().trim().max(200).default(""),
    page: z.coerce.number().int().min(1).max(100_000).default(1),
  });

  // one page of a list, newest first ("visits": soonest first). `total` counts what the view and the search match.
  app.get("/tickets", (req) => {
    const { view, q, page: asked } = List.parse(req.query);
    const views: Partial<Record<typeof view, SQL>> = req.user!.role === "technician" ? { ...VIEWS, ...TECH_VIEWS } : VIEWS;
    const picked = views[view];
    if (!picked) throw fail(400, "UNKNOWN_VIEW");
    return rls(req, async (tx) => {
      const [counts] = await tx.select(Object.fromEntries(Object.entries(views).map(([k, v]) => [k, sql`count(*) filter (where ${v})`.mapWith(Number)]))).from(tickets);
      const match = and(picked, q ? sql`strpos(lower(concat_ws(' ', ${tickets.ticketNo}, ${tickets.title}, ${customers.companyName})), lower(${q})) > 0` : undefined);
      const total = q
        ? (await tx.select({ n: sql`count(*)`.mapWith(Number) }).from(tickets).innerJoin(customers, eq(customers.id, tickets.customerId)).where(match))[0].n
        : counts[view];
      // a list that got shorter since the link was made: its last page
      const page = Math.min(asked, Math.max(1, Math.ceil(total / PAGE)));
      const rows = await listed(tx).where(match)
        // the id settles ties, so a ticket never shows on two pages
        .orderBy(...(view === "visits" ? [asc(visitAt)] : [desc(tickets.createdAt)]), desc(tickets.id)).limit(PAGE).offset((page - 1) * PAGE);
      return { rows, total, page, pageSize: PAGE, counts };
    });
  });

  // the dashboard's queue: open tickets, the most urgent priority first, the oldest first within it
  app.get("/tickets/queue", (req) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(6) }).parse(req.query);
    return rls(req, (tx) => listed(tx).where(notInArray(tickets.status, ["resolved", "closed"])).orderBy(desc(tickets.priority), asc(tickets.createdAt)).limit(limit));
  });

  app.post("/tickets", perUser("ticket", 30, "10 minutes"), (req) => {
    const body = New.parse(req.body);
    return rls(req, async (tx) => {
      const [d] = await tx.select({ customerId: devices.customerId, showroomId: devices.showroomId }).from(devices).where(eq(devices.id, body.deviceId));
      if (!d) throw fail(400, "UNKNOWN_DEVICE");
      if (!(await tx.$count(complaintCategories, and(eq(complaintCategories.id, body.categoryId), eq(complaintCategories.isActive, true))))) {
        throw fail(400, "UNKNOWN_CATEGORY");
      }
      // RLS checks the rest: a customer files only for their own device and showroom, unassigned, as new
      const [t] = await tx.insert(tickets).values({
        ...d, deviceId: body.deviceId, categoryId: body.categoryId, title: titleFrom(body.description), description: body.description,
        createdBy: req.user!.id,
      }).returning({ id: tickets.id, ticketNo: tickets.ticketNo });
      await event(tx, req, t.id, { type: "status_change", toStatus: "new", note: "Complaint submitted" });
      return t;
    });
  });

  app.get("/tickets/:id", (req) => {
    const { id } = Id.parse(req.params);
    const me = req.user!;
    return rls(req, async (tx) => {
      // a new complaint goes under review when the service desk first opens it (§6)
      if (isStaff(me.role)) {
        const [opened] = await tx.update(tickets).set({ status: "under_review" })
          .where(and(eq(tickets.id, id), eq(tickets.status, "new"))).returning({ id: tickets.id });
        if (opened) await event(tx, req, id, { type: "status_change", fromStatus: "new", toStatus: "under_review" });
      }
      const actor = alias(users, "actor");
      const [t] = await tx.select({
        ...row, description: tickets.description, resolutionSummary: tickets.resolutionSummary, closedAt: tickets.closedAt,
        customerRating: tickets.customerRating, customerFeedback: tickets.customerFeedback, closureConfirmedBy: tickets.closureConfirmedBy,
        category: complaintCategories.name, techId: tech.id, techPhone: tech.phone,
        place: { address: showrooms.address, city: showrooms.city, emirate: showrooms.emirate, mapUrl: showrooms.mapUrl, contactPerson: showrooms.contactPerson, contactPhone: showrooms.contactPhone },
        unit: {
          id: devices.id, model: devices.model, serialNumber: devices.serialNumber, warrantyUntil: devices.warrantyUntil,
          pixelPitch: devices.pixelPitch, size: devices.size, installDate: devices.installDate,
        },
      }).from(tickets)
        .innerJoin(customers, eq(customers.id, tickets.customerId))
        .innerJoin(showrooms, eq(showrooms.id, tickets.showroomId))
        .innerJoin(devices, eq(devices.id, tickets.deviceId))
        .innerJoin(complaintCategories, eq(complaintCategories.id, tickets.categoryId))
        .leftJoin(tech, eq(tech.id, tickets.assignedTechnicianId))
        .where(eq(tickets.id, id));
      if (!t) throw fail(404, "NOT_FOUND");

      // RLS hides internal notes from customers; a name they can't read shows as the service desk
      const events = await tx.select({
        id: ticketEvents.id, at: ticketEvents.createdAt, type: ticketEvents.type, fromStatus: ticketEvents.fromStatus, toStatus: ticketEvents.toStatus,
        note: ticketEvents.note, meta: ticketEvents.meta, internal: ticketEvents.isInternal, actorId: ticketEvents.actorId, actorName: actor.fullName,
      }).from(ticketEvents).leftJoin(actor, eq(actor.id, ticketEvents.actorId)).where(eq(ticketEvents.ticketId, id)).orderBy(asc(ticketEvents.createdAt));
      const files = await tx.select({ id: ticketAttachments.id, kind: ticketAttachments.kind, mime: ticketAttachments.mime }).from(ticketAttachments)
        .where(and(eq(ticketAttachments.ticketId, id), sql`${ticketAttachments.confirmedAt} is not null`)).orderBy(asc(ticketAttachments.createdAt));
      const visits = await tx.select({
        id: technicianVisits.id, scheduledFor: technicianVisits.scheduledFor, mode: technicianVisits.mode, completedAt: technicianVisits.completedAt,
      }).from(technicianVisits).where(eq(technicianVisits.ticketId, id)).orderBy(asc(technicianVisits.createdAt));
      const visit = visits.at(-1);

      const { techId, techPhone, technician, closureConfirmedBy, ...rest } = t;
      const s = await settingsOf(tx);
      return {
        ...rest,
        technician: technician ? { id: techId, name: technician, phone: techPhone } : null,
        closureConfirmed: !!closureConfirmedBy,
        visit: visit ?? null,
        visits,
        events: events.map(({ actorId, actorName, ...e }) => ({ ...e, by: actorId === me.id ? "You" : actorName ?? "NAS Pixels service desk" })),
        attachments: files.map((f) => ({ ...f, url: `/api/files/${f.id}` })),
        next: next(t, me.role, s),
        reopenUntil: t.status === "closed" && t.closedAt ? new Date(t.closedAt.getTime() + s.reopenWindowDays * 864e5) : null,
        canRate: me.role === "customer" && t.status === "closed" && t.customerRating === null,
      };
    });
  });

  app.post("/tickets/:id/transition", (req) => {
    const { id } = Id.parse(req.params);
    const move = Move.parse(req.body);
    const me = req.user!;
    return rls(req, async (tx) => {
      const [t] = await tx.select({
        status: tickets.status, closedAt: tickets.closedAt, closureConfirmedBy: tickets.closureConfirmedBy, priority: tickets.priority,
        technicianId: tickets.assignedTechnicianId, startedAt: tickets.startedAt,
      }).from(tickets).where(eq(tickets.id, id)).for("update");
      if (!t) throw fail(404, "NOT_FOUND");
      const s = await settingsOf(tx);
      if (!next(t, me.role, s).includes(move.to)) throw fail(409, "ILLEGAL_TRANSITION");
      const now = new Date();
      const moved = (note: string | null) => event(tx, req, id, { type: "status_change", fromStatus: t.status, toStatus: move.to, note });

      // ── the technician's moves; the guard trigger lets them change only the status and its timestamps ──
      if (move.to === "accepted") {
        await tx.update(tickets).set({ status: "accepted", acceptedAt: now }).where(eq(tickets.id, id));
        if (move.visitAt) await tx.insert(technicianVisits).values({ ticketId: id, technicianId: me.id, scheduledFor: move.visitAt, mode: move.mode ?? "onsite" });
        await moved(move.visitAt ? `Technician accepted the job, visit booked for ${say.format(move.visitAt)}` : null);
        return { status: "accepted" };
      }
      if (move.to === "in_progress") {
        await tx.update(tickets).set({ status: "in_progress", startedAt: t.startedAt ?? now }).where(eq(tickets.id, id));
        await moved(t.status === "on_hold" ? "Work resumed" : null);
        return { status: "in_progress" };
      }
      if (move.to === "on_hold") {
        await tx.update(tickets).set({ status: "on_hold" }).where(eq(tickets.id, id));
        // the customer's tracker shows the reason after "On hold: " (components/ticket-parts.tsx, Progress)
        await moved(`On hold: ${HOLD[move.reason]}`);
        return { status: "on_hold" };
      }
      if (move.to === "resolved") {
        const after = await tx.$count(ticketAttachments, and(eq(ticketAttachments.ticketId, id), eq(ticketAttachments.kind, "after"), sql`${ticketAttachments.confirmedAt} is not null`));
        if (!after) throw fail(400, "AFTER_PHOTO_REQUIRED");
        await tx.update(tickets).set({ status: "resolved", resolvedAt: now, resolutionSummary: move.note }).where(eq(tickets.id, id));
        // the visit that did it: the booked one still open, or a new entry when nothing was booked
        const [open] = await tx.select({ id: technicianVisits.id }).from(technicianVisits)
          .where(and(eq(technicianVisits.ticketId, id), eq(technicianVisits.technicianId, me.id), sql`${technicianVisits.completedAt} is null`))
          .orderBy(desc(technicianVisits.createdAt)).limit(1);
        if (open) await tx.update(technicianVisits).set({ completedAt: now, mode: move.mode }).where(eq(technicianVisits.id, open.id));
        else await tx.insert(technicianVisits).values({ ticketId: id, technicianId: me.id, mode: move.mode, completedAt: now });
        await moved(null);
        return { status: "resolved" };
      }

      if (move.to === "assigned") {
        const [who] = await tx.select({ name: users.fullName }).from(users)
          .where(and(eq(users.id, move.technicianId), eq(users.role, "technician"), eq(users.isActive, true)));
        if (!who) throw fail(400, "UNKNOWN_TECHNICIAN");
        // a reopened ticket may go back to the same technician; a reassignment must change who does it
        const reassign = t.status === "assigned" || t.status === "accepted";
        if (reassign && move.technicianId === t.technicianId) throw fail(409, "SAME_TECHNICIAN");
        const p = move.priority ?? t.priority;
        const validating = t.status === "under_review";
        const repriced = validating || p !== t.priority;
        await tx.update(tickets).set({
          status: "assigned", assignedTechnicianId: move.technicianId, assignedAt: now, acceptedAt: null,
          ...(validating ? { validatedAt: now } : {}),
          ...(repriced ? { priority: p } : {}),
        }).where(eq(tickets.id, id));
        if (repriced) {
          await event(tx, req, id, {
            type: "priority", isInternal: true, meta: { from: t.priority, to: p },
            note: validating ? `Validated with ${p} priority` : `Priority changed from ${t.priority} to ${p}`,
          }, "with the assignment"); // the assignment below is the news
        }
        await event(tx, req, id, {
          type: "assigned", fromStatus: t.status, toStatus: "assigned", meta: { technicianId: move.technicianId },
          note: `${reassign ? "Reassigned" : "Assigned"} to ${who.name}`,
        });
        if (t.technicianId && t.technicianId !== move.technicianId) req.events.push({ ticketId: id, kind: "unassigned", note: null, formerTechnicianId: t.technicianId });
        return { status: "assigned" };
      }

      if (move.to === "closed" && isStaff(me.role)) {
        if (t.status === "under_review") {
          if (!move.note) throw fail(400, "REASON_REQUIRED");
          await tx.update(tickets).set({ status: "closed", closedAt: now }).where(eq(tickets.id, id));
          await moved(`Closed by the service desk: ${move.note}`);
          return { status: "closed" };
        }
        // resolved, with closure approval on
        await tx.update(tickets).set({ status: "closed", closedAt: now, closureConfirmedBy: t.closureConfirmedBy ?? me.id }).where(eq(tickets.id, id));
        await moved(t.closureConfirmedBy ? "Closure approved by the service desk" : "Closed by the service desk");
        return { status: "closed" };
      }

      if (move.to === "closed") {
        const stars = move.rating ? { customerRating: move.rating, customerFeedback: move.feedback || null } : {};
        if (s.closureRequiresAdmin) {
          await tx.update(tickets).set({ closureConfirmedBy: me.id, ...stars }).where(eq(tickets.id, id));
          await event(tx, req, id, { type: "comment", note: "Customer confirmed the fix; the service desk closes the ticket" }, "confirmed");
          return { status: t.status };
        }
        await tx.update(tickets).set({ status: "closed", closedAt: now, closureConfirmedBy: me.id, ...stars }).where(eq(tickets.id, id));
        await event(tx, req, id, { type: "status_change", fromStatus: t.status, toStatus: "closed", note: "Customer confirmed the fix" });
        // one alert for both: the closing says the rating
        if (move.rating) req.events.at(-1)!.note += `, rated ${rated(move.rating, move.feedback)}`;
        return { status: "closed" };
      }
      await tx.update(tickets).set({ status: "reopened", reopenCount: sql`${tickets.reopenCount} + 1` }).where(eq(tickets.id, id));
      await moved(`${isStaff(me.role) ? "Reopened by the service desk" : "Reported again"}: ${move.note}`);
      return { status: "reopened" };
    });
  });

  // the technician books (or rebooks) a visit while the job is theirs and open
  app.post("/tickets/:id/visits", (req) => {
    const { id } = Id.parse(req.params);
    const { visitAt, mode } = z.object({ visitAt: When, mode: Mode.default("onsite") }).parse(req.body);
    const me = req.user!;
    if (me.role !== "technician") throw fail(403, "FORBIDDEN");
    return rls(req, async (tx) => {
      const [t] = await tx.select({ status: tickets.status }).from(tickets).where(eq(tickets.id, id)).for("update");
      if (!t) throw fail(404, "NOT_FOUND");
      if (!["accepted", "in_progress", "on_hold"].includes(t.status)) throw fail(409, "NOT_ACTIVE");
      const [v] = await tx.insert(technicianVisits).values({ ticketId: id, technicianId: me.id, scheduledFor: visitAt, mode }).returning({ id: technicianVisits.id });
      await event(tx, req, id, { type: "comment", note: `Visit booked for ${say.format(visitAt)}` }, "visit");
      return v;
    });
  });

  // ── the service desk's other moves: priority, notes ──
  app.post("/tickets/:id/priority", (req) => {
    staffOnly(req);
    const { id } = Id.parse(req.params);
    const { priority: p } = z.object({ priority: z.enum(priority.enumValues) }).parse(req.body);
    return rls(req, async (tx) => {
      const [t] = await tx.select({ status: tickets.status, priority: tickets.priority })
        .from(tickets).where(eq(tickets.id, id)).for("update");
      if (!t) throw fail(404, "NOT_FOUND");
      if (!isOpen(t.status)) throw fail(409, "NOT_OPEN");
      if (p === t.priority) return { priority: p };
      await tx.update(tickets).set({ priority: p }).where(eq(tickets.id, id));
      await event(tx, req, id, { type: "priority", isInternal: true, meta: { from: t.priority, to: p }, note: `Priority changed from ${t.priority} to ${p}` });
      return { priority: p };
    });
  });

  // RLS lets anyone who sees the ticket comment, and only staff and technicians write internal notes
  app.post("/tickets/:id/comments", (req) => {
    const { id } = Id.parse(req.params);
    const { note, internal } = z.object({ note: Note.min(1, "Write the note first."), internal: z.boolean().default(false) }).parse(req.body);
    return rls(req, async (tx) => {
      if (!(await tx.$count(tickets, eq(tickets.id, id)))) throw fail(404, "NOT_FOUND");
      const [e] = await event(tx, req, id, { type: "comment", isInternal: internal, note }, internal ? "note" : "comment").returning({ id: ticketEvents.id });
      return e;
    });
  });

  app.post("/tickets/:id/rating", (req) => {
    const { id } = Id.parse(req.params);
    const { rating, feedback } = z.object({ rating: Rating, feedback: z.string().trim().max(2000).optional() }).parse(req.body);
    return rls(req, async (tx) => {
      const [t] = await tx.select({ status: tickets.status, rating: tickets.customerRating }).from(tickets).where(eq(tickets.id, id)).for("update");
      if (!t) throw fail(404, "NOT_FOUND");
      if (req.user!.role !== "customer" || t.status !== "closed") throw fail(409, "NOT_CLOSED");
      if (t.rating !== null) throw fail(409, "ALREADY_RATED");
      await tx.update(tickets).set({ customerRating: rating, customerFeedback: feedback || null }).where(eq(tickets.id, id));
      req.events.push({ ticketId: id, kind: "rating", note: rated(rating, feedback) });
      return { rating };
    });
  });

  // ── files: presign, the browser PUTs, confirm (§7) ──
  app.post("/tickets/:id/attachments/presign", perUser("upload", 60, "10 minutes"), (req) => {
    const { id } = Id.parse(req.params);
    const { kind, mime, size } = Presign.parse(req.body);
    return rls(req, async (tx) => {
      if (!(await tx.$count(tickets, eq(tickets.id, id)))) throw fail(404, "NOT_FOUND");
      if (await tx.$count(ticketAttachments, and(eq(ticketAttachments.ticketId, id), eq(ticketAttachments.kind, kind))) >= PER_KIND) {
        throw fail(409, "TOO_MANY_FILES");
      }
      const key = `tickets/${id}/${kind}/${randomUUID()}.${EXT[mime]}`;
      // RLS decides who uploads what: customers complaint photos, technicians before and after
      const [a] = await tx.insert(ticketAttachments).values({ ticketId: id, kind, r2Key: key, mime, sizeBytes: size, uploadedBy: req.user!.id })
        .returning({ id: ticketAttachments.id });
      return { id: a.id, url: await storage.putUrl(key, mime, size) };
    });
  });

  app.post("/tickets/:id/attachments/:aid/confirm", (req) => {
    const { id, aid } = z.object({ id: z.uuid(), aid: z.uuid() }).parse(req.params);
    return rls(req, async (tx) => {
      const [a] = await tx.select().from(ticketAttachments).where(and(eq(ticketAttachments.id, aid), eq(ticketAttachments.ticketId, id)));
      if (!a) throw fail(404, "NOT_FOUND");
      if (a.confirmedAt) return { id: a.id };
      // the PUT went straight to storage, so check what actually arrived before trusting it
      const got = await storage.head(a.r2Key);
      if (!got) throw fail(400, "NOT_UPLOADED");
      // the declared size passed the 10 MB check, so the file must be exactly that size and type
      if (got.size !== a.sizeBytes || got.mime !== a.mime) {
        await storage.remove(a.r2Key);
        throw fail(400, "BAD_FILE");
      }
      const [done] = await tx.update(ticketAttachments).set({ confirmedAt: new Date() })
        .where(eq(ticketAttachments.id, aid)).returning({ id: ticketAttachments.id });
      // RLS: only the uploader confirms
      if (!done) throw fail(404, "NOT_FOUND");
      await event(tx, req, id, { type: "attachment", meta: { attachmentId: aid, kind: a.kind, mime: a.mime } });
      return done;
    });
  });

  app.get("/files/:id", async (req, reply) => {
    const { id } = Id.parse(req.params);
    const [a] = await rls(req, (tx) => tx.select({ key: ticketAttachments.r2Key }).from(ticketAttachments)
      .where(and(eq(ticketAttachments.id, id), sql`${ticketAttachments.confirmedAt} is not null`)));
    if (!a) throw fail(404, "NOT_FOUND");
    return reply.redirect(await storage.getUrl(a.key));
  });
}
