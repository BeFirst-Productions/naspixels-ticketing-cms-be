// The service desk's own pages (docs/SCAFFOLD.md §11): technicians with their workload, supervisors, and the settings. Staff only;
// only an admin adds technicians and supervisors, manages their logins, and opens the settings.
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { auditLog, settings, tickets, users, withUser, type Tx } from "@nas/db";
import { fail, type Deps } from "../app.ts";
import { account, accountCols, inviter, resendInvite, setActive } from "./customers.ts";
import { adminOnly, isStaff } from "./tickets.ts";

const Settings = z.object({
  closureRequiresAdmin: z.stringbool(),
  reopenWindowDays: z.coerce.number().int("Whole days only.").min(0, "0 days turns reopening off.").max(90, "At most 90 days."),
});
const Staff = z.object({
  role: z.enum(["technician", "supervisor"]),
  fullName: z.string().trim().min(1, "Enter their name.").max(200),
  email: z.email("Enter an email like name@company.ae.").max(254),
  phone: z.string().trim().max(40).transform((v) => v || null).nullish(),
});
const Params = z.object({ id: z.uuid() });
const cols = {
  id: settings.id, closureRequiresAdmin: settings.closureRequiresAdmin,
  reopenWindowDays: settings.reopenWindowDays,
};

export function deskRoutes(app: FastifyInstance, deps: Deps) {
  const { db, sys } = deps;
  const invite = inviter(app, deps);
  app.addHook("preHandler", async (req, reply) => {
    if (!isStaff(req.user!.role)) return reply.code(403).send({ error: "FORBIDDEN" });
  });

  const open = sql`${tickets.status} not in ('resolved', 'closed')`;
  const count = (where: ReturnType<typeof sql>) => sql<number>`count(${tickets.id}) filter (where ${where})`.mapWith(Number);
  app.get("/technicians", async (req) => (await withUser(db, req.user!, (tx) => tx.select({
    id: users.id, name: users.fullName, email: users.email, phone: users.phone, isActive: users.isActive, login: accountCols,
    openJobs: count(open),
    resolved30: count(sql`${tickets.resolvedAt} > now() - interval '30 days'`),
    rating: sql<number | null>`round(avg(${tickets.customerRating}), 1)`.mapWith(Number),
    ratings: sql<number>`count(${tickets.customerRating})`.mapWith(Number),
  }).from(users).leftJoin(tickets, eq(tickets.assignedTechnicianId, users.id))
    .where(eq(users.role, "technician")).groupBy(users.id).orderBy(asc(users.fullName)))).map(({ login, ...x }) => ({ ...x, account: account(login) })));

  // ── technicians' and supervisors' logins ──
  // they write passwords and sessions, so they run as app_system, which RLS can't stop: adminOnly is the guard
  const staffLogin = (id: string) => and(eq(users.id, id), inArray(users.role, ["technician", "supervisor"]));
  const intro = (role: string) => `NAS Pixels set up your ${role} login for the service portal.`;
  const log = (tx: Tx, req: FastifyRequest, action: string, userId: string, meta?: Record<string, unknown>) =>
    tx.insert(auditLog).values({ actorId: req.user!.id, action, entity: "user", entityId: userId, meta });

  app.get("/supervisors", adminOnly, async (req) => (await withUser(db, req.user!, (tx) => tx.select({
    id: users.id, name: users.fullName, phone: users.phone, login: accountCols,
  }).from(users).where(eq(users.role, "supervisor")).orderBy(asc(users.fullName)))).map(({ login, ...x }) => ({ ...x, account: account(login) })));

  // the account and its invite email together. A used email answers 409 EMAIL_TAKEN through the unique constraint.
  app.post("/users", adminOnly, async (req) => {
    const body = Staff.parse(req.body);
    return sys.transaction(async (tx) => {
      const { passwordHash, expiresAt, send } = await invite(tx, body.email, intro(body.role));
      const [u] = await tx.insert(users).values({ ...body, passwordHash, mustChangePassword: true, tempPasswordExpiresAt: expiresAt }).returning({ id: users.id });
      await log(tx, req, "account_created", u.id, { role: body.role });
      await send();
      return u;
    });
  });

  app.post("/users/:id/resend", adminOnly, async (req) => {
    const { id } = Params.parse(req.params);
    return sys.transaction(async (tx) => {
      const { expiresAt, send } = await resendInvite(tx, staffLogin(id), (u) => invite(tx, u.email, intro(u.role)));
      await log(tx, req, "invite_resent", id);
      await send();
      return { expiresAt };
    });
  });

  // a deactivated technician keeps their jobs until the desk reassigns them, and can't be given new ones (tickets.ts)
  app.patch("/users/:id", adminOnly, async (req, reply) => {
    const { id } = Params.parse(req.params);
    const { active } = z.object({ active: z.boolean() }).parse(req.body);
    await sys.transaction(async (tx) => {
      await setActive(tx, staffLogin(id), active);
      await log(tx, req, active ? "user_reactivated" : "user_deactivated", id);
    });
    return reply.code(204).send();
  });

  app.get("/settings", adminOnly, (req) => withUser(db, req.user!, async (tx) => {
    const [row] = await tx.select(cols).from(settings);
    if (!row) throw fail(404, "NOT_FOUND");
    return row;
  }));

  app.patch("/settings", adminOnly, (req) => {
    const body = Settings.parse(req.body);
    const me = req.user!;
    return withUser(db, me, async (tx) => {
      const [before] = await tx.select(cols).from(settings).for("update");
      if (!before) throw fail(404, "NOT_FOUND");
      const [after] = await tx.update(settings).set(body).where(eq(settings.id, before.id)).returning(cols);
      await tx.insert(auditLog).values({ actorId: me.id, action: "settings_changed", entity: "settings", entityId: before.id, meta: { before, after } });
      return after;
    });
  });
}
