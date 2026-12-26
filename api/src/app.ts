import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyRequest } from "fastify";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { customers, showrooms, users, withUser, type AuthUser, type Db } from "@nas/db";
import { authRoutes, tokens } from "./modules/auth.ts";
import { customerRoutes } from "./modules/customers.ts";
import { deviceRoutes } from "./modules/devices.ts";
import { ticketRoutes } from "./modules/tickets.ts";
import { deskRoutes } from "./modules/desk.ts";
import { messageRoutes } from "./modules/messages.ts";
import { notificationRoutes } from "./modules/notifications.ts";
import { reportRoutes } from "./modules/reports.ts";
import { cleanup } from "./cleanup.ts";
import { notifier, type Notifier, type TicketEvent } from "./notify.ts";
import type { Push } from "./push.ts";
import { pushRoutes } from "./modules/push.ts";
import type { Storage } from "./storage.ts";

export type Mail = (to: string, subject: string, text: string) => Promise<void>;
// db connects as app_rw (every user request, under RLS); sys as app_system (sign-in, passwords, alerts)
// fixedTempPassword: every new login's temporary password, in place of a random one (src/env.ts sets it until email is connected)
// push: notifications on the device; without it (no VAPID keys) alerts stay in the app
export type Deps = { push?: Push; db: Db; sys: Db; jwtSecret: string; appUrl: string; mail: Mail; storage: Storage; logger?: boolean; fixedTempPassword?: string };

// a limit per signed-in person, for routes that cost money or work; runs after onRequest has set req.user
export const perUser = (name: string, max: number, timeWindow: string, allowList?: (req: FastifyRequest) => boolean) =>
  ({ config: { rateLimit: { max, timeWindow, allowList, keyGenerator: (req: FastifyRequest) => `${name}:${req.user!.id}` } } });

// thrown inside a transaction, so it rolls back; the error handler answers { error: code }
export const fail = (statusCode: number, code: string) => Object.assign(new Error(code), { statusCode, expose: true });

// unique constraints that a person can trip, by name (migrations/0001_tables.sql)
const TAKEN: Record<string, string> = {
  devices_serialNumber_unique: "SERIAL_TAKEN", users_email_unique: "EMAIL_TAKEN", complaint_categories_name_unique: "NAME_TAKEN",
};

declare module "fastify" {
  interface FastifyRequest { user: AuthUser | null; events: TicketEvent[] }
  interface FastifyInstance { notify: Notifier; cleanup: () => ReturnType<typeof cleanup> }
}

export async function buildApp(deps: Deps) {
  // "idle": closing lets requests under way finish; the live streams end themselves (modules/notifications.ts, preClose)
  const app = Fastify({ logger: deps.logger ?? false, trustProxy: "loopback", forceCloseConnections: "idle" });
  const origin = new URL(deps.appUrl).origin;
  const jwt = tokens(deps.jwtSecret);

  await app.register(cookie);
  // plain HTML form posts (the sign-out buttons) carry no fields we read
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 1024 }, (_req, _body, done) => done(null, {}));
  await app.register(rateLimit, { global: false, hook: "preHandler" });
  app.decorateRequest("user", null);
  app.decorateRequest("events", null as unknown as TicketEvent[]);
  const notify = notifier({ push: deps.push, sys: deps.sys, log: app.log });
  app.decorate("notify", notify);
  app.decorate("cleanup", () => cleanup(deps));
  // closing waits for every connection, and one kept alive after its last answer would hold it for over a minute
  app.addHook("preClose", async () => {
    const drop = setInterval(() => app.server.closeIdleConnections(), 100);
    app.server.once("close", () => clearInterval(drop));
    drop.unref();
  });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    req.events = [];
    // CSRF: SameSite=Lax cookies plus this check on everything that changes state (SCAFFOLD §5.1)
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers.origin !== origin) {
      return reply.code(403).send({ error: "BAD_ORIGIN" });
    }
    // every route outside /api/auth needs a full session: fail closed, so a new route can't forget it.
    if (req.url.startsWith("/api/auth/") || req.routeOptions.url === "/api/health") return;
    const me = await jwt.read(req.cookies.nas_at);
    if (!me) return reply.code(401).send({ error: "UNAUTHENTICATED" });
    if (me.scope !== "full") return reply.code(403).send({ error: "PASSWORD_CHANGE_REQUIRED" });
    req.user = { id: me.id, role: me.role, customerId: me.customerId, showroomId: me.showroomId };
  });

  // the ticket events a request wrote reach people only once its transaction has committed (§8)
  app.addHook("onResponse", async (req, reply) => {
    if (req.events?.length && req.user && reply.statusCode < 400) notify.ticket(req.events, req.user.id);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: "INVALID_INPUT", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    const e = err as { statusCode?: number; expose?: boolean; cause?: { code?: string; constraint?: string }; code?: string };
    const pg = e.cause?.code ?? e.code;
    // 42501 is every refusal from Postgres: a grant, a policy or the ticket guard (migrations/0002_rls.sql)
    if (pg === "42501") return reply.code(403).send({ error: "FORBIDDEN" });
    if (pg === "23505") return reply.code(409).send({ error: TAKEN[e.cause?.constraint ?? ""] ?? "DUPLICATE" });
    // a row others still point at: a showroom with devices, a device with tickets
    if (pg === "23503") return reply.code(409).send({ error: "IN_USE" });
    if (e.statusCode && (e.statusCode < 500 || e.expose)) return reply.code(e.statusCode).send({ error: err instanceof Error ? err.message : "ERROR" });
    req.log.error(err);
    return reply.code(500).send({ error: "INTERNAL" });
  });

  await app.register(async (api) => {
    authRoutes(api, { ...deps, jwt });
    // for the uptime check and deploys: the process answers and both database logins work
    api.get("/health", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
      try {
        for (const db of [deps.db, deps.sys]) await db.execute(sql`select 1`);
        return { ok: true };
      } catch (err) {
        req.log.error(err, "health check failed");
        return reply.code(503).send({ ok: false });
      }
    });
    api.get("/me", async (req) => {
      const me = req.user!;
      const [row] = await withUser(deps.db, me, (tx) => tx.select({
        id: users.id, email: users.email, role: users.role, fullName: users.fullName, customerId: users.customerId, company: customers.companyName,
        showroom: showrooms.name,
      }).from(users).leftJoin(customers, eq(customers.id, users.customerId)).leftJoin(showrooms, eq(showrooms.id, users.showroomId))
        .where(eq(users.id, me.id)));
      return row;
    });
    deviceRoutes(api, deps);
    ticketRoutes(api, deps);
    deps.storage.routes?.(api);
    // its own context, so its staff-only hook covers only its routes
    await api.register(async (r) => customerRoutes(r, deps));
    await api.register(async (r) => deskRoutes(r, deps));
    await api.register(async (r) => reportRoutes(r, deps));
    notificationRoutes(api, deps, notify);
    pushRoutes(api, deps);
    messageRoutes(api, deps);
  }, { prefix: "/api" });

  return app;
}
