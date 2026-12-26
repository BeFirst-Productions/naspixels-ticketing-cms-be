// Sign-in, sessions and passwords (docs/SCAFFOLD.md §5). Everything here reads and writes secrets, so it runs as app_system.
import { createHash, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import { passwordTokens, pushSubscriptions, sessions, users, type AuthUser, type Db, type Tx } from "@nas/db";
import type { Deps } from "../app.ts";
import { PUSH_COOKIE } from "../push.ts";

export type Scope = "full" | "password_change";
export type Claims = AuthUser & { scope: Scope };

const ACCESS_TTL = 15 * 60; // seconds
const REFRESH_TTL = 30 * 24 * 3600;
const GRACE_MS = 30_000; // a refresh token stays usable this long after rotation, for parallel requests and other tabs
const LOCK_AFTER = 5;
const RESET_TTL_MS = 30 * 60_000;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");
// a same-origin path, so ?next= can't send anyone to another site
export const safeNext = (v: unknown) =>
  typeof v === "string" && v.startsWith("/") && !v.startsWith("//") && !v.includes("\\") ? v : "/";

const Password = z.string().min(10, "Use at least 10 characters.").max(200);
const Login = z.object({ email: z.email().max(254), password: z.string().min(1).max(200) });
const Change = z.object({ current: z.string().max(200).optional(), next: Password });
const Forgot = z.object({ email: z.email().max(254) });
const Reset = z.object({ token: z.string().min(20).max(100), password: Password });

export function tokens(secret: string) {
  const key = new TextEncoder().encode(secret);
  return {
    sign: (c: Claims) =>
      new SignJWT({ role: c.role, cid: c.customerId, sid: c.showroomId, scope: c.scope })
        .setProtectedHeader({ alg: "HS256" }).setSubject(c.id).setIssuedAt().setExpirationTime(`${ACCESS_TTL}s`).sign(key),
    // null for a missing, forged or expired token
    read: async (token: string | undefined): Promise<Claims | null> => {
      if (!token) return null;
      try {
        const { payload: p } = await jwtVerify(token, key, { algorithms: ["HS256"] });
        // a token from before showroom logins has no sid: its customer sees nothing until the 15-minute refresh
        return { id: p.sub!, role: p.role as Claims["role"], customerId: (p.cid as string | null) ?? null, showroomId: (p.sid as string | null) ?? null, scope: p.scope as Scope };
      } catch {
        return null;
      }
    },
  };
}

export function authRoutes(app: FastifyInstance, { sys, appUrl, mail, jwt }: Deps & { jwt: ReturnType<typeof tokens> }) {
  const secure = appUrl.startsWith("https:");
  const base = { httpOnly: true, secure, sameSite: "lax" as const };
  const atCookie = { ...base, path: "/", maxAge: ACCESS_TTL };
  const rtCookie = { ...base, path: "/api/auth", maxAge: REFRESH_TTL };

  const claimsFor = (u: { id: string; role: Claims["role"]; customerId: string | null; showroomId: string | null; mustChangePassword: boolean }): Claims =>
    ({ id: u.id, role: u.role, customerId: u.customerId, showroomId: u.showroomId, scope: u.mustChangePassword ? "password_change" : "full" });

  async function startSession(tx: Db | Tx, userId: string, req: FastifyRequest) {
    const token = newToken();
    const [row] = await tx.insert(sessions).values({
      userId, refreshTokenHash: sha(token), userAgent: req.headers["user-agent"]?.slice(0, 300), ip: req.ip,
      expiresAt: new Date(Date.now() + REFRESH_TTL * 1000),
    }).returning({ id: sessions.id });
    return { token, id: row.id };
  }

  async function signIn(reply: FastifyReply, c: Claims, refreshToken: string | null) {
    reply.setCookie("nas_at", await jwt.sign(c), atCookie);
    if (refreshToken) reply.setCookie("nas_rt", refreshToken, rtCookie);
    return { role: c.role, scope: c.scope };
  }

  function signOut(reply: FastifyReply) {
    reply.clearCookie("nas_at", atCookie).clearCookie("nas_rt", rtCookie);
  }

  const userCols = { id: users.id, role: users.role, customerId: users.customerId, showroomId: users.showroomId, mustChangePassword: users.mustChangePassword, isActive: users.isActive };

  // Rotates a refresh token. null means sign in again.
  async function rotate(token: string | undefined, req: FastifyRequest) {
    if (!token) return null;
    return sys.transaction(async (tx) => {
      const [s] = await tx.select().from(sessions).where(eq(sessions.refreshTokenHash, sha(token))).for("update");
      if (!s || s.expiresAt < new Date()) return null;
      if (s.revokedAt) {
        // signed out, or every session ended by a password change: just refuse
        if (!s.replacedBy) return null;
        // reused after rotation and past the grace window: probably stolen, so end every session of this user
        if (Date.now() - s.revokedAt.getTime() > GRACE_MS) {
          await tx.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, s.userId), isNull(sessions.revokedAt)));
          return null;
        }
      }
      const [u] = await tx.select(userCols).from(users).where(eq(users.id, s.userId));
      if (!u?.isActive) return null;
      // inside the grace window the cookie already holds (or is about to get) the new refresh token: only a new access token
      if (s.revokedAt) return { claims: claimsFor(u), refreshToken: null };
      const next = await startSession(tx, u.id, req);
      await tx.update(sessions).set({ revokedAt: new Date(), replacedBy: next.id }).where(eq(sessions.id, s.id));
      return { claims: claimsFor(u), refreshToken: next.token };
    });
  }

  const loginLimit = { rateLimit: { max: 10, timeWindow: "1 minute", keyGenerator: (r: FastifyRequest) => `login:${r.ip}:${String((r.body as { email?: unknown })?.email ?? "").toLowerCase()}` } };
  // sign-in says whether an email has an account, so one address may only try so many emails a minute
  const loginPerIp = app.rateLimit({ max: 30, timeWindow: "1 minute", keyGenerator: (r: FastifyRequest) => `login-ip:${r.ip}` });
  const resetLimit = { rateLimit: { max: 10, timeWindow: "15 minutes", keyGenerator: (r: FastifyRequest) => `reset:${r.ip}` } };
  const forgotLimit = { rateLimit: { max: 3, timeWindow: "15 minutes", keyGenerator: (r: FastifyRequest) => `forgot:${r.ip}` } };

  app.post("/auth/login", { config: loginLimit, preHandler: loginPerIp }, async (req, reply) => {
    const { email, password } = Login.parse(req.body);
    const [u] = await sys.select().from(users).where(eq(users.email, email));
    // the owner chose to say which part is wrong over hiding which emails have accounts (18 Dec 2026)
    if (!u) return reply.code(404).send({ error: "EMAIL_NOT_FOUND" });
    if (u.lockedUntil && u.lockedUntil > new Date()) return reply.code(423).send({ error: "LOCKED" });
    if (!(await verify(u.passwordHash, password))) {
      // one statement, so parallel attempts can't undercount
      const [after] = await sys.update(users).set({
        failedLogins: sql`case when ${users.failedLogins} + 1 >= ${LOCK_AFTER} then 0 else ${users.failedLogins} + 1 end`,
        lockedUntil: sql`case when ${users.failedLogins} + 1 >= ${LOCK_AFTER} then now() + interval '15 minutes' else ${users.lockedUntil} end`,
      }).where(eq(users.id, u.id)).returning({ lockedUntil: users.lockedUntil });
      const locked = after.lockedUntil && after.lockedUntil > new Date();
      return reply.code(locked ? 423 : 401).send({ error: locked ? "LOCKED" : "WRONG_PASSWORD" });
    }
    if (!u.isActive) return reply.code(403).send({ error: "ACCOUNT_DEACTIVATED" });
    if (u.mustChangePassword && u.tempPasswordExpiresAt && u.tempPasswordExpiresAt < new Date()) {
      return reply.code(401).send({ error: "INVITE_EXPIRED" });
    }
    const session = await sys.transaction(async (tx) => {
      await tx.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() }).where(eq(users.id, u.id));
      return startSession(tx, u.id, req);
    });
    return signIn(reply, claimsFor(u), session.token);
  });

  app.post("/auth/refresh", async (req, reply) => {
    const r = await rotate(req.cookies.nas_rt, req);
    if (!r) {
      signOut(reply);
      return reply.code(401).send({ error: "SIGNED_OUT" });
    }
    return signIn(reply, r.claims, r.refreshToken);
  });

  // The web proxy sends a page load here when the access token has expired (nas_rt is only sent to /api/auth).
  app.get("/auth/refresh", async (req, reply) => {
    const next = safeNext((req.query as { next?: unknown }).next);
    // the database out of reach (no network, Neon down): the web app's page that says so, still signed in for the retry
    const r = await rotate(req.cookies.nas_rt, req).catch((err: unknown) => (req.log.error(err), "unreachable" as const));
    if (r === "unreachable") return reply.redirect(`/unavailable?next=${encodeURIComponent(next)}`);
    if (!r) {
      signOut(reply);
      return reply.redirect(next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`);
    }
    await signIn(reply, r.claims, r.refreshToken);
    return reply.redirect(next);
  });

  // a plain form post from the sign-out buttons, so it works without JavaScript
  app.post("/auth/logout", async (req, reply) => {
    const token = req.cookies.nas_rt;
    // signing out never shows an error: with the database out of reach this browser still forgets the tokens (the session row then just expires)
    if (token) await sys.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.refreshTokenHash, sha(token)), isNull(sessions.revokedAt)))
      .catch((err: unknown) => req.log.error(err));
    // this device stops getting the person's notifications (modules/push.ts sets the cookie)
    const device = z.uuid().safeParse(req.cookies[PUSH_COOKIE]);
    if (device.success) await sys.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.data)).catch((err: unknown) => req.log.error(err));
    reply.clearCookie(PUSH_COOKIE, rtCookie);
    signOut(reply);
    return reply.redirect("/login", 303);
  });

  // The one route a temporary-password session may use (besides refresh and logout).
  app.post("/auth/change-password", async (req, reply) => {
    const me = await jwt.read(req.cookies.nas_at);
    if (!me) return reply.code(401).send({ error: "UNAUTHENTICATED" });
    const { current, next } = Change.parse(req.body);
    const [u] = await sys.select().from(users).where(eq(users.id, me.id));
    if (!u?.isActive) return reply.code(401).send({ error: "UNAUTHENTICATED" });
    // the forced change comes straight after signing in with the temporary password, so it isn't asked again;
    // a change from the profile still needs the current password
    const forced = me.scope === "password_change" && u.mustChangePassword;
    if (!forced && !(current && (await verify(u.passwordHash, current)))) return reply.code(400).send({ error: "WRONG_PASSWORD" });
    if (await verify(u.passwordHash, next)) return reply.code(400).send({ error: "SAME_PASSWORD" });
    const passwordHash = await hash(next);
    const session = await sys.transaction(async (tx) => {
      await tx.update(users).set({ passwordHash, mustChangePassword: false, tempPasswordExpiresAt: null }).where(eq(users.id, u.id));
      // every other device signs in again with the new password
      await tx.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, u.id), isNull(sessions.revokedAt)));
      // and stops getting notifications; this one signs up again on its next page
      await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, u.id));
      return startSession(tx, u.id, req);
    });
    return signIn(reply, claimsFor({ ...u, mustChangePassword: false }), session.token);
  });

  // Always 204, whether or not the email has an account.
  app.post("/auth/forgot-password", { config: forgotLimit }, async (req, reply) => {
    const { email } = Forgot.parse(req.body);
    const [u] = await sys.select({ id: users.id, email: users.email }).from(users).where(and(eq(users.email, email), eq(users.isActive, true)));
    if (u) {
      const token = newToken();
      await sys.transaction(async (tx) => {
        // only the newest link works
        await tx.update(passwordTokens).set({ usedAt: new Date() }).where(and(eq(passwordTokens.userId, u.id), isNull(passwordTokens.usedAt)));
        await tx.insert(passwordTokens).values({ userId: u.id, tokenHash: sha(token), expiresAt: new Date(Date.now() + RESET_TTL_MS) });
      });
      // not awaited, so the response time doesn't reveal whether the account exists
      app.notify.track(mail(u.email, "Reset your NAS Pixels password",
        `Someone asked to reset the password for this account. If it was you, open this link within 30 minutes:\n\n${appUrl}/reset-password/${token}\n\nIf it wasn't you, ignore this email; your password stays the same.`)
        .catch((e) => req.log.error(e, "reset email failed")));
    }
    return reply.code(204).send();
  });

  app.post("/auth/reset-password", { config: resetLimit }, async (req, reply) => {
    const { token, password } = Reset.parse(req.body);
    const usable = and(eq(passwordTokens.tokenHash, sha(token)), isNull(passwordTokens.usedAt), gt(passwordTokens.expiresAt, new Date()));
    // hashing is slow on purpose, so only a link that works gets that far; the update below still decides who uses it
    if (!(await sys.$count(passwordTokens, usable))) return reply.code(400).send({ error: "INVALID_TOKEN" });
    const passwordHash = await hash(password);
    const ok = await sys.transaction(async (tx) => {
      const [t] = await tx.update(passwordTokens).set({ usedAt: new Date() }).where(usable)
        .returning({ userId: passwordTokens.userId });
      if (!t) return false;
      await tx.update(users).set({ passwordHash, mustChangePassword: false, tempPasswordExpiresAt: null, failedLogins: 0, lockedUntil: null })
        .where(eq(users.id, t.userId));
      await tx.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, t.userId), isNull(sessions.revokedAt)));
      await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, t.userId));
      return true;
    });
    return ok ? reply.code(204).send() : reply.code(400).send({ error: "INVALID_TOKEN" });
  });
}
