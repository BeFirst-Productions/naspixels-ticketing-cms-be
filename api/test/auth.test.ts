// Sign-in, sessions and passwords (docs/SCAFFOLD.md §5) through the real routes, against the test database.
// Users are made with random emails, so a run against a shared branch doesn't collide with earlier runs.
import { createHash, randomUUID } from "node:crypto";
import { hash } from "@node-rs/argon2";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDb, sessions, users, customers, showrooms } from "@nas/db";
import { buildApp } from "../src/app.ts";
import { storage } from "../src/storage.ts";
import { tmpdir } from "node:os";

const ORIGIN = "http://localhost:3100";
// one connection: the in-memory Postgres (CI) mixes up requests that arrive on several at once
const pool = new pg.Pool({ connectionString: inject("dbUrl"), max: 1 });
const db = createDb(pool);
const sent: { to: string; text: string }[] = [];
const SECRET = randomUUID() + randomUUID();
const app = await buildApp({ db, sys: db, jwtSecret: SECRET, appUrl: ORIGIN, storage: storage({}, { appUrl: ORIGIN, secret: "test", dir: tmpdir() }), mail: async (to, _s, text) => { sent.push({ to, text }); } });

const pw = `pw-${randomUUID()}`;
const email = (name: string) => `${name}-${randomUUID().slice(0, 8)}@example.com`;
const people = { admin: email("admin"), invited: email("invited"), expired: email("expired"), gone: email("gone"), locks: email("locks"), resets: email("resets") };

type Jar = Record<string, string>;
const jar = (res: { cookies: { name: string; value: string }[] }): Jar => Object.fromEntries(res.cookies.map((c) => [c.name, c.value]));
const post = (url: string, payload: object, cookies: Jar = {}, origin: string | null = ORIGIN) =>
  app.inject({ method: "POST", url, payload, cookies, headers: origin ? { origin } : {} });
const login = (who: string, password = pw) => post("/api/auth/login", { email: who, password });
const me = (cookies: Jar) => app.inject({ method: "GET", url: "/api/me", cookies });

beforeAll(async () => {
  const [company] = await db.insert(customers).values({ companyName: "Auth test" }).returning();
  const [room] = await db.insert(showrooms).values({ customerId: company.id, name: "Auth showroom" }).returning();
  const passwordHash = await hash(pw);
  const base = { passwordHash, fullName: "Test", mustChangePassword: false };
  await db.insert(users).values([
    { ...base, email: people.admin, role: "admin" },
    { ...base, email: people.locks, role: "technician" },
    { ...base, email: people.resets, role: "technician" },
    { ...base, email: people.gone, role: "technician", isActive: false },
    { ...base, email: people.invited, role: "customer", customerId: company.id, showroomId: room.id, mustChangePassword: true, tempPasswordExpiresAt: new Date(Date.now() + 3600_000) },
    { ...base, email: people.expired, role: "customer", customerId: company.id, showroomId: room.id, mustChangePassword: true, tempPasswordExpiresAt: new Date(Date.now() - 1000) },
  ]);
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("signing in", () => {
  it("sets the session cookies, and the access token opens /api/me", async () => {
    const res = await login(people.admin);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ role: "admin", scope: "full" });
    const rt = res.cookies.find((c) => c.name === "nas_rt")!;
    expect(rt).toMatchObject({ httpOnly: true, path: "/api/auth", sameSite: "Lax" });
    const who = await me(jar(res));
    expect(who.statusCode).toBe(200);
    expect(who.json().email).toBe(people.admin);
  });

  it("tells an unknown email apart from a wrong password", async () => {
    const wrong = await login(people.admin, "not the password");
    const unknown = await login(email("nobody"));
    expect([wrong.statusCode, wrong.json(), unknown.statusCode, unknown.json()])
      .toEqual([401, { error: "WRONG_PASSWORD" }, 404, { error: "EMAIL_NOT_FOUND" }]);
  });

  it("lets one network address try at most 30 sign-ins a minute, across any emails", async () => {
    // its own address, so the other tests' sign-ins from 127.0.0.1 don't count
    const from = (n: number) => app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: "203.0.113.7", headers: { origin: ORIGIN }, payload: { email: email(`probe${n}`), password: "x" } });
    const codes = [];
    for (let i = 0; i < 31; i++) codes.push((await from(i)).statusCode);
    expect(codes.slice(0, 30).every((c) => c === 404)).toBe(true);
    expect(codes[30]).toBe(429);
    expect((await login(email("other"))).statusCode).toBe(404);
  });

  it("locks the account for 15 minutes after 5 wrong passwords, even for the right one", async () => {
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await login(people.locks, "wrong")).statusCode);
    codes.push((await login(people.locks)).statusCode);
    expect(codes).toEqual([401, 401, 401, 401, 423, 423]);
  });

  it("refuses deactivated users and expired invites", async () => {
    const gone = await login(people.gone);
    expect([gone.statusCode, gone.json()]).toEqual([403, { error: "ACCOUNT_DEACTIVATED" }]);
    expect((await login(people.expired)).json()).toEqual({ error: "INVITE_EXPIRED" });
  });

  it("refuses state changes from another origin, or with no origin", async () => {
    expect((await post("/api/auth/login", { email: people.admin, password: pw }, {}, "https://evil.example")).statusCode).toBe(403);
    expect((await post("/api/auth/login", { email: people.admin, password: pw }, {}, null)).statusCode).toBe(403);
  });

  it("keeps every other route behind a session", async () => {
    expect((await me({})).statusCode).toBe(401);
    expect((await me({ nas_at: "forged" })).statusCode).toBe(401);
  });
});

describe("a temporary password", () => {
  it("allows only change-password until it is changed, then ends the temporary session", async () => {
    const first = await login(people.invited);
    expect(first.json()).toEqual({ role: "customer", scope: "password_change" });
    const temp = jar(first);
    expect((await me(temp)).json()).toEqual({ error: "PASSWORD_CHANGE_REQUIRED" });

    // no current password: they just signed in with it
    expect((await post("/api/auth/change-password", { next: pw }, temp)).json()).toEqual({ error: "SAME_PASSWORD" });
    expect((await post("/api/auth/change-password", { next: "short" }, temp)).statusCode).toBe(400);

    const changed = await post("/api/auth/change-password", { next: "a new password" }, temp);
    expect(changed.json()).toEqual({ role: "customer", scope: "full" });
    expect((await me(jar(changed))).statusCode).toBe(200);
    expect((await post("/api/auth/refresh", {}, { nas_rt: temp.nas_rt })).statusCode).toBe(401);
    expect((await login(people.invited, "a new password")).json()).toEqual({ role: "customer", scope: "full" });

    // a temporary-scope token left over after the change can't change it again without the current password
    expect((await post("/api/auth/change-password", { next: "another password" }, temp)).json()).toEqual({ error: "WRONG_PASSWORD" });
  });

  it("a change from the profile still needs the current password", async () => {
    const full = jar(await login(people.resets));
    expect((await post("/api/auth/change-password", { next: "a new password" }, full)).json()).toEqual({ error: "WRONG_PASSWORD" });
    expect((await post("/api/auth/change-password", { current: "wrong", next: "a new password" }, full)).json()).toEqual({ error: "WRONG_PASSWORD" });
    expect((await post("/api/auth/change-password", { current: pw, next: pw }, full)).json()).toEqual({ error: "SAME_PASSWORD" });
  });
});

describe("refresh", () => {
  it("rotates; a replaced token still works for 30 s, and after that ends every session of the user", async () => {
    const rt1 = jar(await login(people.admin)).nas_rt;
    const second = await post("/api/auth/refresh", {}, { nas_rt: rt1 });
    const rt2 = jar(second).nas_rt;
    expect(second.statusCode).toBe(200);
    expect(rt2).toBeTruthy();
    expect(rt2).not.toBe(rt1);

    // a parallel request or another tab with the old token: a new access token, and the refresh cookie is left alone
    const parallel = await post("/api/auth/refresh", {}, { nas_rt: rt1 });
    expect(parallel.statusCode).toBe(200);
    expect(Object.keys(jar(parallel))).toEqual(["nas_at"]);

    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    await db.update(sessions).set({ revokedAt: sql`${sessions.revokedAt} - interval '31 seconds'` }).where(eq(sessions.refreshTokenHash, sha(rt1)));
    expect((await post("/api/auth/refresh", {}, { nas_rt: rt1 })).statusCode).toBe(401);
    expect((await post("/api/auth/refresh", {}, { nas_rt: rt2 })).statusCode).toBe(401);
  });

  it("sends a page load back where it was going, or to sign-in, and never to another site", async () => {
    const rt = jar(await login(people.admin)).nas_rt;
    const back = await app.inject({ method: "GET", url: "/api/auth/refresh?next=/admin/tickets?view=new", cookies: { nas_rt: rt } });
    expect([back.statusCode, back.headers.location]).toEqual([302, "/admin/tickets?view=new"]);
    const rt2 = jar(back).nas_rt;
    const offsite = await app.inject({ method: "GET", url: "/api/auth/refresh?next=//evil.example", cookies: { nas_rt: rt2 } });
    expect(offsite.headers.location).toBe("/");
    const none = await app.inject({ method: "GET", url: "/api/auth/refresh?next=/admin" });
    expect(none.headers.location).toBe("/login?next=%2Fadmin");
  });

  it("stops working after sign-out", async () => {
    const cookies = jar(await login(people.admin));
    // the sign-out buttons are plain HTML forms
    const out = await app.inject({ method: "POST", url: "/api/auth/logout", cookies, headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, payload: "" });
    expect([out.statusCode, out.headers.location]).toEqual([303, "/login"]);
    expect(jar(out)).toEqual({ nas_at: "", nas_rt: "", nas_push: "" });
    expect((await post("/api/auth/refresh", {}, cookies)).statusCode).toBe(401);
  });
});

describe("a forgotten password", () => {
  it("emails a one-use link that sets a new password", async () => {
    const before = sent.length;
    expect((await post("/api/auth/forgot-password", { email: email("nobody") })).statusCode).toBe(204);
    expect(sent.length).toBe(before);

    expect((await post("/api/auth/forgot-password", { email: people.resets })).statusCode).toBe(204);
    const mail = sent.at(-1)!;
    expect(mail.to).toBe(people.resets);
    const token = mail.text.match(/\/reset-password\/([\w-]+)/)![1];

    expect((await post("/api/auth/reset-password", { token, password: "my reset password" })).statusCode).toBe(204);
    expect((await post("/api/auth/reset-password", { token, password: "another password" })).json()).toEqual({ error: "INVALID_TOKEN" });
    expect((await login(people.resets, "my reset password")).statusCode).toBe(200);
    expect((await login(people.resets)).statusCode).toBe(401);
  });

  it("lets one network address try at most 10 links in 15 minutes", async () => {
    const codes = [];
    for (let i = 0; i < 11; i++) {
      codes.push((await app.inject({ method: "POST", url: "/api/auth/reset-password", remoteAddress: "203.0.113.8", headers: { origin: ORIGIN }, payload: { token: randomUUID(), password: "a long password" } })).statusCode);
    }
    expect(codes).toEqual([...Array(10).fill(400), 429]);
  });
});

describe("the server", () => {
  it("answers the health check without a session, and says when the database is out of reach", async () => {
    const ok = await app.inject({ method: "GET", url: "/api/health" });
    expect([ok.statusCode, ok.json(), ok.headers["x-content-type-options"]]).toEqual([200, { ok: true }, "nosniff"]);
    const dead = createDb(new pg.Pool({ connectionString: "postgres://x:x@127.0.0.1:1/x" }));
    const broken = await buildApp({ db: dead, sys: dead, jwtSecret: randomUUID() + randomUUID(), appUrl: ORIGIN, storage: storage({}, { appUrl: ORIGIN, secret: "test", dir: tmpdir() }), mail: async () => {} });
    const res = await broken.inject({ method: "GET", url: "/api/health" });
    expect([res.statusCode, res.json()]).toEqual([503, { ok: false }]);
    await broken.close();
  });

  it("on shutdown ends the live streams and lets a request under way finish", async () => {
    const cookies = jar(await login(people.admin));
    const other = await buildApp({ db, sys: db, jwtSecret: SECRET, appUrl: ORIGIN, storage: storage({}, { appUrl: ORIGIN, secret: "test", dir: tmpdir() }), mail: async () => {} });
    let started = () => {};
    const busy = new Promise<void>((r) => { started = r; });
    other.get("/api/auth/slow", async () => { started(); await new Promise((r) => setTimeout(r, 300)); return { done: true }; });
    const base = await other.listen({ host: "127.0.0.1", port: 0 });
    const stream = await fetch(`${base}/api/events`, { headers: { cookie: `nas_at=${cookies.nas_at}` } });
    expect(stream.status).toBe(200);
    const slow = fetch(`${base}/api/auth/slow`).then((r) => r.json());
    await busy;
    const closed = other.close();
    expect(await slow).toEqual({ done: true });
    await stream.text(); // ends, rather than failing as a cut connection does
    await closed;
  });
});
