// Notifications (docs/SCAFFOLD.md §8). After a ticket move commits, the people §8 names get an alert in the app and on
// their devices, and everyone who can see the ticket gets a live nudge to reload it (GET /api/events). It runs as app_system:
// the actor can't read the recipients' rows (a customer can't see admins), and n_own blocks writing alerts for others.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout } from "node:timers/promises";
import { and, count, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { customers, notifications, pushSubscriptions, showrooms, tickets, users, type Db, type Tx } from "@nas/db";
import type { Push } from "./push.ts";
import { waitUntil } from "@vercel/functions";

// kind: a key of RULES; anything else tells nobody. formerTechnicianId: who lost the job ("unassigned" only)
export type TicketEvent = { ticketId: string; kind: string; note: string | null; formerTechnicianId?: string };
export type Live = { type: "ticket"; id: string } | { type: "notification" };
// "admins" is the service desk: admins and supervisors alike
type Who = "admins" | "customer" | "technician";
type Person = { id: string; role: string; name: string };
type Info = NonNullable<Awaited<ReturnType<ReturnType<typeof lookup>>>>;

// §8 by what happened: who gets the alert, in the app and on their devices. No email: the owner chose
// notifications only (26 Dec 2026), and email is for sign-in alone (invites, password resets).
// Going under review tells only the customer: other admins needn't hear that a colleague opened it. Nobody is ever told
// of their own move. "unassigned" goes to the technician who lost the job, who no longer sees the ticket.
const RULES: Record<string, Who[]> = {
  new: ["admins"],
  under_review: ["customer"],
  assigned: ["technician", "customer", "admins"],
  unassigned: ["technician"],
  accepted: ["admins", "customer"],
  in_progress: ["customer", "admins"],
  on_hold: ["customer", "admins"],
  resolved: ["customer", "admins"],
  closed: ["customer", "admins", "technician"],
  reopened: ["admins", "technician", "customer"],
  comment: ["customer", "admins", "technician"],
  note: ["admins", "technician"],
  visit: ["customer", "admins"],
  priority: ["admins", "technician"],
  confirmed: ["admins"],
  rating: ["admins", "technician"],
};

const after = (note: string | null, prefix: string) => note?.startsWith(prefix) ? note.slice(prefix.length) : note;
const sentence = (s: string) => `${s[0].toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? "" : "."}`;

// what the alert says; the ticket number is in every title, so a notification stands on its own
const clip = (s: string) => (s.length > 300 ? `${s.slice(0, 299)}…` : s);

function words(kind: string, who: Who, t: Info, e: TicketEvent | null, actor: Person | undefined): { title: string; body: string | null } {
  // a customer sees the desk as one, as on the ticket itself
  const by = !actor || (who === "customer" && actor.role !== "technician") ? "The service desk" : actor.name;
  const where = `${t.customer}, ${t.showroom}`;
  switch (kind) {
    case "new": return { title: `New complaint ${t.no}`, body: `${where}: ${t.title}` };
    case "under_review": return { title: `${t.no} is under review`, body: "The service desk is checking your complaint and will assign a technician." };
    case "assigned": return who === "technician"
      ? { title: `New job ${t.no}`, body: `${where}: ${t.title}` }
      : { title: `Technician assigned to ${t.no}`, body: `${t.tech ?? "A technician"} will take care of it.` };
    case "unassigned": return { title: `${t.no} is no longer your job`, body: `The service desk gave it to ${t.tech ?? "another technician"}. ${where}.` };
    case "comment": return { title: `${by} commented on ${t.no}`, body: e?.note ? clip(e.note) : null };
    case "note": return { title: `${by} added an internal note on ${t.no}`, body: e?.note ? clip(e.note) : null };
    case "visit": return { title: `Visit booked for ${t.no}`, body: e?.note ? sentence(after(e.note, "Visit booked for ")!) : null };
    case "priority": return { title: `Priority changed on ${t.no}`, body: e?.note ? sentence(e.note) : null };
    case "confirmed": return { title: `${t.no} is ready to close`, body: "The customer confirmed the fix. Approve the closure." };
    case "rating": return { title: `New rating on ${t.no}`, body: e?.note ? clip(e.note) : null };
    case "accepted": return { title: `${t.tech ?? "The technician"} accepted ${t.no}`, body: e?.note ? sentence(e.note) : "A visit will be booked." };
    case "in_progress": return { title: `${e?.note === "Work resumed" ? "Work resumed" : "Work started"} on ${t.no}`, body: `${t.tech ?? "The technician"} is working on it.` };
    case "on_hold": return { title: `${t.no} is on hold`, body: sentence(after(e?.note ?? null, "On hold: ") ?? "paused") };
    case "resolved": return who === "customer"
      ? { title: `${t.no} is resolved`, body: "Check the fix, then confirm it or report it again." }
      : { title: `${t.no} is resolved`, body: t.resolution };
    case "closed": return { title: `${t.no} is closed`, body: e?.note ? sentence(e.note) : null };
    // the last kind RULES lets through: reopened
    default: return { title: `${t.no} was reopened`, body: e?.note ? sentence(e.note) : null };
  }
}

const ALERTS = { admins: "/admin/alerts", customer: "/portal/alerts", technician: "/tech/alerts" };
const HREF = { admins: "/admin/tickets/", customer: "/portal/tickets/", technician: "/tech/jobs/" };

function lookup(sys: Db) {
  const tech = alias(users, "tech");
  return async (id: string) => (await sys.select({
    id: tickets.id, no: tickets.ticketNo, title: tickets.title, showroomId: tickets.showroomId, techId: tickets.assignedTechnicianId,
    customer: customers.companyName, showroom: showrooms.name, resolution: tickets.resolutionSummary, tech: tech.fullName,
  }).from(tickets)
    .innerJoin(customers, eq(customers.id, tickets.customerId))
    .innerJoin(showrooms, eq(showrooms.id, tickets.showroomId))
    .leftJoin(tech, eq(tech.id, tickets.assignedTechnicianId))
    .where(eq(tickets.id, id)))[0];
}

export function notifier({ sys, push, log }: { sys: Db; push?: Push; log: { error: (o: object, msg: string) => void } }) {
  const bus = new EventEmitter().setMaxListeners(0);
  const info = lookup(sys);
  const pending = new Set<Promise<void>>();

  // everyone who can see the ticket: every admin and supervisor, the login of the ticket's showroom, its technician
  const audience = (t: Info) => sys.select({ id: users.id, role: users.role, name: users.fullName }).from(users).where(and(
    eq(users.isActive, true),
    or(inArray(users.role, ["admin", "supervisor"]), and(eq(users.role, "customer"), eq(users.showroomId, t.showroomId)), t.techId ? eq(users.id, t.techId) : sql`false`),
  ));
  const whoIs = (p: { id: string; role: string }, t: Info): Who | null =>
    p.role === "customer" ? "customer" : p.role === "technician" ? (p.id === t.techId ? "technician" : null) : "admins";

  // one device that can't be reached stops nothing else; the alert in the app is already saved
  async function toDevices(to: { id: string; title: string; body: string | null; href: string }[]) {
    if (!push) return;
    const found = await sys.select().from(pushSubscriptions).where(inArray(pushSubscriptions.userId, to.map((p) => p.id)));
    await Promise.all(found.map(async (d) => {
      const { title, body, href } = to.find((p) => p.id === d.userId)!;
      const message = { id: randomUUID(), title, body, url: href };
      let answer = await push.send(d, message);
      for (const ms of push.waits) {
        if (answer !== "busy") break;
        await setTimeout(ms);
        // they may have signed out meanwhile, or someone else signed in on this device
        const [still] = await sys.select({ id: pushSubscriptions.id }).from(pushSubscriptions).where(and(eq(pushSubscriptions.id, d.id), eq(pushSubscriptions.userId, d.userId)));
        if (!still) return;
        answer = await push.send(d, message);
      }
      if (answer === "gone") await sys.delete(pushSubscriptions).where(eq(pushSubscriptions.id, d.id));
      if (answer === "busy") log.error({ user: d.userId }, "device notification given up: the push service kept failing");
    }).map((p) => p.catch((err) => log.error({ err }, "device notification failed"))));
  }

  async function send(kind: string, t: Info, people: Person[], e: TicketEvent, actorId: string) {
    const rule = RULES[kind];
    if (!rule) return;
    const to = people.flatMap((p) => {
      const who = kind === "unassigned" ? "technician" : whoIs(p, t);
      const lost = kind === "unassigned";
      return who && rule.includes(who) && p.id !== actorId
        ? [{ ...p, who, href: lost ? "/tech/jobs" : `${HREF[who]}${t.id}`, ticketId: lost ? null : t.id, ...words(kind, who, t, e, people.find((x) => x.id === actorId)) }] : [];
    });
    if (!to.length) return;
    await sys.insert(notifications).values(to.map((p) => ({ userId: p.id, ticketId: p.ticketId, type: kind, title: p.title, body: p.body })));
    for (const p of to) bus.emit(p.id, { type: "notification" } satisfies Live);
    await toDevices(to);
  }

  async function dispatch(events: TicketEvent[], actorId: string) {
    for (const ticketId of new Set(events.map((e) => e.ticketId))) {
      const t = await info(ticketId);
      if (!t) continue;
      const people = await audience(t);
      for (const p of people) bus.emit(p.id, { type: "ticket", id: ticketId } satisfies Live);
      for (const e of events.filter((x) => x.ticketId === ticketId)) {
        const to = !e.formerTechnicianId ? people : await sys.select({ id: users.id, role: users.role, name: users.fullName })
          .from(users).where(and(eq(users.id, e.formerTechnicianId), eq(users.isActive, true)));
        await send(e.kind, t, to, e, actorId);
      }
    }
  }

  const track = (p: Promise<void>) => {
    const q = p.catch((err) => log.error({ err }, "notifications failed"));
    // the dev site on Vercel freezes a function once its response is sent; this keeps it running until the alerts are out (no-op elsewhere)
    waitUntil(q);
    pending.add(q);
    void q.finally(() => pending.delete(q));
  };

  // a message an admin wrote (modules/messages.ts): `log` records it with the alerts, and the devices follow without holding
  // up the answer, which says how many they are
  async function message(to: Person[], m: { title: string; body: string | null }, log: (tx: Tx, devices: number) => Promise<unknown>) {
    const ids = to.map((p) => p.id);
    const devices = await sys.transaction(async (tx) => {
      const [{ n }] = push ? await tx.select({ n: count() }).from(pushSubscriptions).where(inArray(pushSubscriptions.userId, ids)) : [{ n: 0 }];
      await tx.insert(notifications).values(ids.map((userId) => ({ userId, type: "message", ...m })));
      await log(tx, n);
      return n;
    });
    for (const id of ids) bus.emit(id, { type: "notification" } satisfies Live);
    track(toDevices(to.map((p) => ({ id: p.id, ...m, href: ALERTS[p.role === "customer" || p.role === "technician" ? p.role : "admins"] }))));
    return devices;
  }

  return {
    message,
    // other work a response doesn't wait for (the password email), so a shutdown does
    track,
    // after a request's ticket moves have committed (app.ts, onResponse)
    ticket: (events: TicketEvent[], actorId: string) => track(dispatch(events, actorId)),
    subscribe(userId: string, fn: (m: Live) => void) {
      bus.on(userId, fn);
      return () => void bus.off(userId, fn);
    },
    // tests wait for the alerts of the requests they made
    settle: () => Promise.all(pending).then(() => {}),
  };
}
export type Notifier = ReturnType<typeof notifier>;
