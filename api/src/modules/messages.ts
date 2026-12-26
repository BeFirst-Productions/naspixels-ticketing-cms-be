// Notifications an admin writes (the Notifications page): to everyone, groups or single people, in the app and on every
// device they turned on. Runs as app_system, which RLS can't stop: adminOnly is the guard.
import type { FastifyInstance } from "fastify";
import { and, asc, count, desc, eq, inArray, ne, or } from "drizzle-orm";
import { z } from "zod";
import { auditLog, customers, pushSubscriptions, showrooms, users } from "@nas/db";
import { fail, perUser, type Deps } from "../app.ts";
import { adminOnly } from "./tickets.ts";

const GROUPS = { everyone: undefined, customers: eq(users.role, "customer"), technicians: eq(users.role, "technician"), supervisors: eq(users.role, "supervisor"), admins: eq(users.role, "admin") };
type Group = keyof typeof GROUPS;
const isGroup = (x: string): x is Group => x in GROUPS;
const Message = z.object({
  to: z.array(z.union([z.enum(Object.keys(GROUPS) as Group[]), z.uuid()]), "Choose who gets it.").min(1, "Choose who gets it.").max(1000),
  title: z.string().trim().min(1, "Write a title.").max(80, "At most 80 characters."),
  body: z.string().trim().max(500, "At most 500 characters.").transform((v) => v || null).nullish(),
});
// `to`: the groups, then the names of the people chosen one by one
const Page = z.object({ page: z.coerce.number().int().min(1).max(100_000).default(1) });
const PAGE = 20;
type Sent = { to: string[]; title: string; body: string | null; people: number; devices: number };

export function messageRoutes(app: FastifyInstance, { sys }: Deps) {
  const isSent = eq(auditLog.action, "message_sent");
  const total = async () => (await sys.select({ n: count() }).from(auditLog).where(isSent))[0].n;
  // newest first
  const sent = async (limit: number, offset = 0) => (await sys.select({ id: auditLog.id, at: auditLog.createdAt, by: users.fullName, meta: auditLog.meta }).from(auditLog)
    .leftJoin(users, eq(users.id, auditLog.actorId)).where(isSent).orderBy(desc(auditLog.createdAt), desc(auditLog.id)).limit(limit).offset(offset))
    .map(({ meta, ...x }) => ({ ...x, ...(meta as Sent) }));

  // everyone who can sign in, with how many devices get their notifications, and the latest 5 messages sent
  app.get("/messages", adminOnly, async (req) => {
    const people = await sys.select({
      id: users.id, name: users.fullName, role: users.role, company: customers.companyName, showroom: showrooms.name, devices: count(pushSubscriptions.id),
    }).from(users)
      .leftJoin(customers, eq(customers.id, users.customerId)).leftJoin(showrooms, eq(showrooms.id, users.showroomId))
      .leftJoin(pushSubscriptions, eq(pushSubscriptions.userId, users.id))
      .where(and(eq(users.isActive, true), ne(users.id, req.user!.id)))
      .groupBy(users.id, customers.id, showrooms.id).orderBy(asc(users.role), asc(users.fullName), asc(users.id));
    return { people, sent: await sent(5), total: await total() };
  });

  // all of them, a page at a time; a page past the end answers the last one
  app.get("/messages/sent", adminOnly, async (req) => {
    const n = await total();
    const page = Math.min(Page.parse(req.query).page, Math.max(1, Math.ceil(n / PAGE)));
    return { rows: await sent(PAGE, (page - 1) * PAGE), total: n, page, pageSize: PAGE };
  });

  app.post("/messages", { ...adminOnly, ...perUser("message", 20, "10 minutes") }, async (req) => {
    const { to, title, body = null } = Message.parse(req.body);
    const groups = to.filter(isGroup), ids = to.filter((x) => !isGroup(x));
    const who = await sys.select({ id: users.id, role: users.role, name: users.fullName, company: customers.companyName, showroom: showrooms.name }).from(users)
      .leftJoin(customers, eq(customers.id, users.customerId)).leftJoin(showrooms, eq(showrooms.id, users.showroomId))
      .where(and(eq(users.isActive, true), ne(users.id, req.user!.id),
        groups.includes("everyone") ? undefined : or(inArray(users.id, ids), ...groups.map((g) => GROUPS[g])))).orderBy(asc(users.fullName));
    if (!who.length) throw fail(409, "NOBODY");
    const devices = await app.notify.message(who, { title, body }, (tx, n) =>
      tx.insert(auditLog).values({ actorId: req.user!.id, action: "message_sent", entity: "message", meta: { to: [...groups, ...who.filter((p) => ids.includes(p.id)).map((p) => (p.company ? `${p.company}, ${p.showroom}` : p.name))], title, body, people: who.length, devices: n } satisfies Sent }));
    return { people: who.length, devices };
  });
}
