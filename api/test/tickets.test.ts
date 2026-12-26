// Tickets (docs/SCAFFOLD.md §6, §7) through the real routes: filing, photos through presign → PUT → confirm,
// confirm / reopen / rating, the service desk's moves and settings, and who sees what.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hash } from "@node-rs/argon2";
import ExcelJS from "exceljs";
import { and, asc, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { auditLog, complaintCategories, createDb, customers, devices, notifications, passwordTokens, pushSubscriptions, sessions, settings, showrooms, ticketAttachments, tickets, users } from "@nas/db";
import { buildApp } from "../src/app.ts";
import { titleFrom } from "../src/modules/tickets.ts";
import { isPushService, type Push } from "../src/push.ts";
import { storage } from "../src/storage.ts";

const ORIGIN = "http://localhost:3100";
// one connection: the in-memory Postgres (CI) mixes up requests that arrive on several at once
const pool = new pg.Pool({ connectionString: inject("dbUrl"), max: 1 });
const db = createDb(pool);
const dir = await mkdtemp(join(tmpdir(), "nas-files-"));
const sent: { to: string; subject: string; text: string }[] = [];
const pushed: { id: string; endpoint: string; title: string; url: string }[] = [];
// what a device's push service answers, in turn; then "sent"
const answers = new Map<string, (() => Promise<"busy">)[]>();
const push: Push = {
  publicKey: "test-key",
  waits: [5, 5, 5],
  send: async (to, m) => {
    pushed.push({ id: m.id, endpoint: to.endpoint, title: m.title, url: m.url });
    if (to.endpoint.endsWith("broken")) throw new Error("push service down");
    return (await answers.get(to.endpoint)?.shift()?.()) ?? (to.endpoint.endsWith("gone") ? "gone" : "sent");
  },
};
const app = await buildApp({
  push, db, sys: db, jwtSecret: randomUUID() + randomUUID(), appUrl: ORIGIN, mail: async (to, subject, text) => { sent.push({ to, subject, text }); },
  storage: storage({}, { appUrl: ORIGIN, secret: randomUUID(), dir }),
});

type Jar = Record<string, string>;
const pw = `pw-${randomUUID()}`;
const email = (name: string) => `${name}-${randomUUID().slice(0, 8)}@example.com`;
const jar = (res: { cookies: { name: string; value: string }[] }): Jar => Object.fromEntries(res.cookies.map((c) => [c.name, c.value]));
const call = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, cookies: Jar, payload?: object | Buffer, headers: Record<string, string> = {}) =>
  app.inject({ method, url, cookies, payload, headers: { origin: ORIGIN, ...headers } });
const signIn = async (who: string) => jar(await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: who, password: pw }, headers: { origin: ORIGIN } }));

let a: Jar, b: Jar, admin: Jar, tech: Jar;
let techId: string, tech2Id: string, aId: string, adminId: string, customerA: string;
const people = { a: email("a"), b: email("b"), admin: email("admin"), tech: email("tech"), boss: email("boss") };
let deviceA: string, deviceB: string, category: string;
const file = (n: number) => Buffer.alloc(n, 7);

const afterPhoto = async (id: string) => {
  const p = (await call("POST", `/api/tickets/${id}/attachments/presign`, tech, { kind: "after", mime: "image/jpeg", size: 2048 })).json();
  await call("PUT", p.url.replace(ORIGIN, ""), tech, file(2048), { "content-type": "image/jpeg" });
  expect((await call("POST", `/api/tickets/${id}/attachments/${p.id}/confirm`, tech)).statusCode).toBe(200);
};

// a ticket of customer A, moved straight to a status (step 8 builds the technician's moves that lead there)
async function ticketIn(status: "resolved" | "closed", closedDaysAgo = 1) {
  const { id } = (await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "The screen flickers after rain." })).json();
  await db.update(tickets).set({ status, resolvedAt: new Date(), closedAt: status === "closed" ? new Date(Date.now() - closedDaysAgo * 864e5) : null })
    .where(eq(tickets.id, id));
  return id as string;
}

beforeAll(async () => {
  const passwordHash = await hash(pw);
  const company = async (name: string) => {
    const [c] = await db.insert(customers).values({ companyName: name }).returning();
    const [s] = await db.insert(showrooms).values({ customerId: c.id, name: "Showroom" }).returning();
    const [d] = await db.insert(devices).values({ customerId: c.id, showroomId: s.id, name: "Indoor LED panel", serialNumber: `SN ${randomUUID()}`, qrToken: randomUUID() }).returning();
    return { c, s, d };
  };
  const one = await company("Tickets A");
  const two = await company("Tickets B");
  deviceA = one.d.id;
  customerA = one.c.id;
  deviceB = two.d.id;
  [{ id: category }] = await db.insert(complaintCategories).values({ name: `Display fault ${randomUUID()}` }).returning();
  await db.insert(settings).values({}).onConflictDoNothing();
  const base = { passwordHash, fullName: "Test", mustChangePassword: false };
  const made = await db.insert(users).values([
    { ...base, email: people.a, role: "customer", customerId: one.c.id, showroomId: one.s.id, fullName: "Customer A" },
    { ...base, email: people.b, role: "customer", customerId: two.c.id, showroomId: two.s.id },
    { ...base, email: people.admin, role: "supervisor" },
    { ...base, email: people.tech, role: "technician", fullName: "Tech One" },
    { ...base, email: email("tech2"), role: "technician", fullName: "Tech Two" },
  ]).returning({ id: users.id });
  [aId, , adminId, techId] = made.map((u) => u.id);
  tech2Id = made[4].id;
  a = await signIn(people.a);
  b = await signIn(people.b);
  admin = await signIn(people.admin);
  tech = await signIn(people.tech);
});

afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("filing a complaint", () => {
  it("gives the customer a ticket number, and the service desk sees it", async () => {
    const res = await call("POST", "/api/tickets", a, {
      deviceId: deviceA, categoryId: category, description: "Lines on the left section since this morning. They come and go.",
    });
    expect(res.statusCode).toBe(200);
    const { id, ticketNo } = res.json();
    expect(ticketNo).toMatch(/^NP-\d{4,}$/);

    const t = (await call("GET", `/api/tickets/${id}`, a)).json();
    expect(t).toMatchObject({ ticketNo, status: "new", title: "Lines on the left section since this morning", customer: "Tickets A", technician: null, next: [] });
    expect(t.events).toEqual([expect.objectContaining({ toStatus: "new", note: "Complaint submitted", by: "You" })]);
    // the desk sees who filed it by name
    expect((await call("GET", `/api/tickets/${id}`, admin)).json().events[0].by).toBe("Customer A");
    expect((await call("GET", "/api/tickets", admin)).json().rows.map((r: { id: string }) => r.id)).toContain(id);
    expect((await call("GET", "/api/tickets", a)).json().rows.map((r: { id: string }) => r.id)).toContain(id);
    // another customer, and a technician not on the job, don't
    expect((await call("GET", "/api/tickets", b)).json().rows.map((r: { id: string }) => r.id)).not.toContain(id);
    expect((await call("GET", `/api/tickets/${id}`, b)).statusCode).toBe(404);
    expect((await call("GET", `/api/tickets/${id}`, tech)).statusCode).toBe(404);
  });

  it("files only for the customer's own device, with a real description", async () => {
    expect((await call("POST", "/api/tickets", a, { deviceId: deviceB, categoryId: category, description: "Not my screen at all." })).json().error).toBe("UNKNOWN_DEVICE");
    expect((await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: randomUUID(), description: "Lines on the left." })).json().error).toBe("UNKNOWN_CATEGORY");
    const short = await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "broken" });
    expect(short.statusCode).toBe(400);
    expect(short.json().issues[0].message).toMatch(/at least a sentence/);
  });

  it("lists the active categories for the form", async () => {
    expect((await call("GET", "/api/categories", a)).json()).toContainEqual({ id: category, name: expect.stringMatching(/^Display fault/) });
  });

  it("makes a short title from the description", () => {
    expect(titleFrom("Touch does not respond. Content still plays.")).toBe("Touch does not respond");
    expect(titleFrom("Two cabinets look warmer\nthan the rest")).toBe("Two cabinets look warmer");
    const long = titleFrom("The whole lower half of the outdoor screen goes dark every evening around seven when the lights come on");
    expect(long.length).toBeLessThanOrEqual(81);
    expect(long).toMatch(/ \w+…$/);
  });
});

describe("photos", () => {
  const presign = (who: Jar, id: string, over: object = {}) =>
    call("POST", `/api/tickets/${id}/attachments/presign`, who, { kind: "complaint", mime: "image/jpeg", size: 2048, ...over });
  const put = (who: Jar, url: string, body: Buffer, mime = "image/jpeg") =>
    call("PUT", url.replace(ORIGIN, ""), who, body, { "content-type": mime });

  it("uploads through a presigned URL, then shows on the ticket to those who see the ticket", async () => {
    const id = (await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "Dead pixels in the corner." })).json().id;
    const p = (await presign(a, id)).json();
    expect(p.url).toMatch(/\/api\/dev-files\/tickets\//);
    // the upload must be the type that was signed
    expect((await put(a, p.url, file(2048), "image/png")).statusCode).toBe(403);
    expect((await call("POST", `/api/tickets/${id}/attachments/${p.id}/confirm`, a)).json().error).toBe("NOT_UPLOADED");
    // the link only takes the declared size; a file that got in some other way is thrown away at confirm
    expect((await put(a, p.url, file(4096))).statusCode).toBe(403);
    const stored = join(dir, new URL(p.url).pathname.replace("/api/dev-files/", ""));
    await mkdir(dirname(stored), { recursive: true });
    await writeFile(stored, file(4096));
    expect((await call("POST", `/api/tickets/${id}/attachments/${p.id}/confirm`, a)).json().error).toBe("BAD_FILE");
    expect((await put(a, p.url, file(2048))).statusCode).toBe(200);
    expect((await call("POST", `/api/tickets/${id}/attachments/${p.id}/confirm`, a)).statusCode).toBe(200);
    // only the uploader confirms
    const p2 = (await presign(a, id)).json();
    expect((await put(a, p2.url, file(2048))).statusCode).toBe(200);
    expect((await call("POST", `/api/tickets/${id}/attachments/${p2.id}/confirm`, admin)).statusCode).toBe(404);
    expect((await call("POST", `/api/tickets/${id}/attachments/${p2.id}/confirm`, a)).statusCode).toBe(200);

    const t = (await call("GET", `/api/tickets/${id}`, a)).json();
    expect(t.attachments.map((x: { id: string }) => x.id)).toEqual([p.id, p2.id]);
    expect(t.attachments[0]).toEqual({ id: p.id, kind: "complaint", mime: "image/jpeg", url: `/api/files/${p.id}` });
    expect(t.events.filter((e: { type: string }) => e.type === "attachment")).toHaveLength(2);
    const res = await call("GET", `/api/files/${p.id}`, admin);
    expect(res.statusCode).toBe(302);
    const got = await call("GET", res.headers.location!.toString().replace(ORIGIN, ""), admin);
    expect(got.rawPayload.equals(file(2048))).toBe(true);
    expect(got.headers["content-type"]).toBe("image/jpeg");
    expect((await call("GET", `/api/files/${p.id}`, b)).statusCode).toBe(404);
  });

  it("refuses the wrong kind, type, size and count", async () => {
    const id = (await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "Screen restarts every hour." })).json().id;
    // before and after photos are the technician's
    expect((await presign(a, id, { kind: "after" })).statusCode).toBe(403);
    expect((await presign(a, id, { mime: "text/html" })).statusCode).toBe(400);
    expect((await presign(a, id, { size: 11 * 1024 * 1024 })).statusCode).toBe(400);
    expect((await presign(b, id)).statusCode).toBe(404);
    for (let i = 0; i < 8; i++) expect((await presign(a, id)).statusCode).toBe(200);
    expect((await presign(a, id)).json().error).toBe("TOO_MANY_FILES");
  });
});

describe("after the repair", () => {
  it("lets the customer confirm with a rating, then report it again within the window", async () => {
    const id = await ticketIn("resolved");
    expect((await call("GET", `/api/tickets/${id}`, a)).json().next).toEqual(["closed", "reopened"]);
    // the customer confirms; the desk closes a resolved ticket only with closure approval on
    expect((await call("POST", `/api/tickets/${id}/transition`, admin, { to: "closed" })).json().error).toBe("ILLEGAL_TRANSITION");
    expect((await call("POST", `/api/tickets/${id}/transition`, b, { to: "closed" })).statusCode).toBe(404);

    expect((await call("POST", `/api/tickets/${id}/transition`, a, { to: "closed", rating: "5", feedback: "Fixed the same day." })).json()).toEqual({ status: "closed" });
    let t = (await call("GET", `/api/tickets/${id}`, a)).json();
    expect(t).toMatchObject({ status: "closed", customerRating: 5, customerFeedback: "Fixed the same day.", canRate: false, next: ["reopened"] });
    expect(new Date(t.reopenUntil).getTime() - new Date(t.closedAt).getTime()).toBe(7 * 864e5);
    expect(t.events.at(-1)).toMatchObject({ fromStatus: "resolved", toStatus: "closed", by: "You" });
    expect((await call("POST", `/api/tickets/${id}/rating`, a, { rating: 3 })).json().error).toBe("ALREADY_RATED");

    expect((await call("POST", `/api/tickets/${id}/transition`, a, { to: "reopened", note: "" })).statusCode).toBe(400);
    expect((await call("POST", `/api/tickets/${id}/transition`, a, { to: "reopened", note: "The flicker came back." })).json()).toEqual({ status: "reopened" });
    t = (await call("GET", `/api/tickets/${id}`, a)).json();
    expect(t).toMatchObject({ status: "reopened", next: [] });
    expect(t.events.at(-1).note).toBe("Reported again: The flicker came back.");
    expect((await call("POST", `/api/tickets/${id}/transition`, a, { to: "closed" })).json().error).toBe("ILLEGAL_TRANSITION");
    const [row] = await db.select({ reopenCount: tickets.reopenCount }).from(tickets).where(eq(tickets.id, id));
    expect(row.reopenCount).toBe(1);
  });

  it("rates a closed ticket once, and keeps it closed after the reopen window", async () => {
    const id = await ticketIn("closed", 30);
    const t = (await call("GET", `/api/tickets/${id}`, a)).json();
    expect(t).toMatchObject({ canRate: true, next: [] });
    expect((await call("POST", `/api/tickets/${id}/transition`, a, { to: "reopened", note: "It's back." })).json().error).toBe("ILLEGAL_TRANSITION");
    expect((await call("POST", `/api/tickets/${id}/rating`, a, { rating: 9 })).statusCode).toBe(400);
    expect((await call("POST", `/api/tickets/${id}/rating`, a, { rating: 4, feedback: "" })).json()).toEqual({ rating: 4 });
    expect((await call("GET", `/api/tickets/${id}`, a)).json()).toMatchObject({ customerRating: 4, customerFeedback: null, canRate: false });
    expect((await call("POST", `/api/tickets/${id}/rating`, admin, { rating: 1 })).json().error).toBe("NOT_CLOSED");
  });

  it("with closure approval on, records the customer's confirmation and leaves closing to the desk", async () => {
    await db.update(settings).set({ closureRequiresAdmin: true });
    try {
      const id = await ticketIn("resolved");
      expect((await call("POST", `/api/tickets/${id}/transition`, a, { to: "closed" })).json()).toEqual({ status: "resolved" });
      const t = (await call("GET", `/api/tickets/${id}`, a)).json();
      expect(t).toMatchObject({ status: "resolved", closureConfirmed: true, next: ["reopened"] });
    } finally {
      await db.update(settings).set({ closureRequiresAdmin: false });
    }
  });
});

describe("the service desk", () => {
  const complaint = async () =>
    (await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "The left half of the screen is dark." })).json().id as string;
  const view = async (id: string, who = admin) => (await call("GET", `/api/tickets/${id}`, who)).json();
  const move = (id: string, body: object, who = admin) => call("POST", `/api/tickets/${id}/transition`, who, body);

  it("puts a new complaint under review when opened, then validates, assigns and reassigns it", async () => {
    const id = await complaint();
    // assigning needs review first, and only the desk assigns
    expect((await move(id, { to: "assigned", technicianId: techId })).json().error).toBe("ILLEGAL_TRANSITION");
    expect((await view(id, a)).status).toBe("new");
    let t = await view(id);
    expect(t).toMatchObject({ status: "under_review", next: ["assigned", "closed"] });
    await view(id);
    expect((await view(id)).events.filter((e: { toStatus: string }) => e.toStatus === "under_review")).toHaveLength(1);

    expect((await move(id, { to: "assigned", technicianId: techId, priority: "high" }, a)).json().error).toBe("ILLEGAL_TRANSITION");
    expect((await move(id, { to: "assigned", technicianId: randomUUID() })).json().error).toBe("UNKNOWN_TECHNICIAN");
    expect((await call("GET", `/api/tickets/${id}`, tech)).statusCode).toBe(404);
    expect((await move(id, { to: "assigned", technicianId: techId, priority: "high" })).json()).toEqual({ status: "assigned" });
    t = await view(id);
    expect(t).toMatchObject({ status: "assigned", priority: "high", technician: { id: techId, name: "Tech One" }, next: ["assigned"] });
    expect(t.events.slice(-2).map((e: { note: string; internal: boolean }) => [e.note, e.internal]))
      .toEqual([["Validated with high priority", true], ["Assigned to Tech One", false]]);
    // the customer reads who is coming, not the desk's notes
    expect((await view(id, a)).events.map((e: { note: string }) => e.note)).not.toContain("Validated with high priority");
    expect((await call("GET", `/api/tickets/${id}`, tech)).statusCode).toBe(200);

    expect((await move(id, { to: "assigned", technicianId: techId })).json().error).toBe("SAME_TECHNICIAN");
    expect((await move(id, { to: "assigned", technicianId: tech2Id })).json()).toEqual({ status: "assigned" });
    expect((await view(id)).events.at(-1)).toMatchObject({ type: "assigned", note: "Reassigned to Tech Two" });
    expect((await call("GET", `/api/tickets/${id}`, tech)).statusCode).toBe(404);
    const [row] = await db.select({ validatedAt: tickets.validatedAt, assignedAt: tickets.assignedAt }).from(tickets).where(eq(tickets.id, id));
    expect(row.validatedAt && row.assignedAt).toBeTruthy();
  });

  it("rejects a complaint with a reason the customer reads", async () => {
    const id = await complaint();
    await view(id);
    expect((await move(id, { to: "closed" })).json().error).toBe("REASON_REQUIRED");
    expect((await move(id, { to: "closed", note: "Duplicate of NP-0001." })).json()).toEqual({ status: "closed" });
    expect((await view(id, a)).events.at(-1)).toMatchObject({ toStatus: "closed", note: "Closed by the service desk: Duplicate of NP-0001." });
    expect((await move(id, { to: "assigned", technicianId: techId })).json().error).toBe("ILLEGAL_TRANSITION");
  });

  it("refuses every move outside the table with 409", async () => {
    const id = await complaint();
    await view(id);
    await move(id, { to: "assigned", technicianId: techId });
    for (const status of ["in_progress", "on_hold"] as const) {
      await db.update(tickets).set({ status }).where(eq(tickets.id, id));
      expect((await view(id)).next).toEqual([]);
      for (const body of [{ to: "assigned", technicianId: tech2Id }, { to: "closed", note: "No." }, { to: "reopened", note: "Again." }]) {
        expect((await move(id, body)).statusCode).toBe(409);
      }
    }
    const old = await ticketIn("closed", 30);
    expect((await move(old, { to: "reopened", note: "It's back." })).json().error).toBe("ILLEGAL_TRANSITION");
    expect((await call("POST", `/api/tickets/${old}/priority`, admin, { priority: "low" })).json().error).toBe("NOT_OPEN");
  });

  it("approves closure, reopens within the window, and gives the job back to the same technician", async () => {
    await db.update(settings).set({ closureRequiresAdmin: true });
    try {
      const id = await ticketIn("resolved");
      await db.update(tickets).set({ assignedTechnicianId: techId }).where(eq(tickets.id, id));
      await move(id, { to: "closed", rating: 5 }, a);
      expect(await view(id)).toMatchObject({ closureConfirmed: true, next: ["closed", "reopened"] });
      expect((await move(id, { to: "closed" })).json()).toEqual({ status: "closed" });
      expect((await view(id, a)).events.at(-1)).toMatchObject({ toStatus: "closed", note: "Closure approved by the service desk" });

      expect((await move(id, { to: "reopened", note: "Customer called: the flicker is back." })).json()).toEqual({ status: "reopened" });
      expect(await view(id)).toMatchObject({ status: "reopened", next: ["assigned"] });
      expect((await view(id)).events.at(-1).note).toBe("Reopened by the service desk: Customer called: the flicker is back.");
      expect((await move(id, { to: "assigned", technicianId: techId })).json()).toEqual({ status: "assigned" });
      expect((await view(id)).events.at(-1).note).toBe("Assigned to Tech One");
    } finally {
      await db.update(settings).set({ closureRequiresAdmin: false });
    }
  });

  it("changes the priority, and keeps internal notes from the customer", async () => {
    const id = await complaint();
    await view(id);
    await move(id, { to: "assigned", technicianId: techId, priority: "low" });

    expect((await call("POST", `/api/tickets/${id}/priority`, a, { priority: "critical" })).statusCode).toBe(403);
    expect((await call("POST", `/api/tickets/${id}/priority`, admin, { priority: "critical" })).json()).toEqual({ priority: "critical" });
    const t = await view(id);
    expect(t.priority).toBe("critical");
    expect(t.events.at(-1)).toMatchObject({ type: "priority", internal: true, note: "Priority changed from low to critical" });
    await call("POST", `/api/tickets/${id}/priority`, admin, { priority: "critical" });
    expect((await view(id)).events).toHaveLength(t.events.length);

    expect((await call("POST", `/api/tickets/${id}/comments`, admin, { note: "Parts on order from Dubai.", internal: true })).statusCode).toBe(200);
    expect((await call("POST", `/api/tickets/${id}/comments`, a, { note: "Sneaky.", internal: true })).statusCode).toBe(403);
    expect((await call("POST", `/api/tickets/${id}/comments`, b, { note: "Not mine." })).statusCode).toBe(404);
    const seen = (await view(id, a)).events.map((e: { note: string }) => e.note);
    expect(seen).not.toContain("Parts on order from Dubai.");
    expect((await view(id, tech)).events.at(-1)).toMatchObject({ note: "Parts on order from Dubai.", internal: true });
  });

  it("lists technicians with their workload, for staff only", async () => {
    const two = async () => (await call("GET", "/api/technicians", admin)).json().find((x: { id: string }) => x.id === tech2Id);
    const before = await two();
    expect(before).toMatchObject({ name: "Tech Two", isActive: true });
    const id = await complaint();
    await view(id);
    await move(id, { to: "assigned", technicianId: tech2Id });
    expect((await two()).openJobs).toBe(before.openJobs + 1);
    expect((await call("GET", "/api/technicians", a)).statusCode).toBe(403);
    expect((await call("GET", "/api/technicians", tech)).statusCode).toBe(403);
  });

  it("changes the settings for an admin only, and logs the change", async () => {
    const [was] = await db.select().from(settings);
    await db.insert(users).values({ email: people.boss, role: "admin", fullName: "Boss", passwordHash: await hash(pw), mustChangePassword: false });
    const boss = await signIn(people.boss);
    try {
      for (const who of [a, tech, admin]) expect((await call("GET", "/api/settings", who)).statusCode).toBe(403);
      expect((await call("GET", "/api/settings", boss)).json()).toMatchObject({ closureRequiresAdmin: false });
      const body = { closureRequiresAdmin: "true", reopenWindowDays: "10" };
      expect((await call("PATCH", "/api/settings", boss, { ...body, reopenWindowDays: "91" })).statusCode).toBe(400);
      for (const who of [tech, admin]) expect((await call("PATCH", "/api/settings", who, body)).statusCode).toBe(403);
      expect((await call("PATCH", "/api/settings", boss, body)).json()).toMatchObject({
        closureRequiresAdmin: true, reopenWindowDays: 10,
      });
      const [log] = await db.select().from(auditLog).where(eq(auditLog.entityId, was.id));
      expect(log).toMatchObject({ action: "settings_changed", entity: "settings" });
    } finally {
      await db.update(settings).set({ closureRequiresAdmin: was.closureRequiresAdmin, reopenWindowDays: was.reopenWindowDays });
    }
  });
});

describe("the technician", () => {
  const assigned = async (to = techId) => {
    const { id } = (await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "Half the modules stay black after power-on." })).json();
    await call("GET", `/api/tickets/${id}`, admin);
    await call("POST", `/api/tickets/${id}/transition`, admin, { to: "assigned", technicianId: to, priority: "high" });
    return id as string;
  };
  const move = (id: string, body: object, who = tech) => call("POST", `/api/tickets/${id}/transition`, who, body);
  const view = async (id: string, who = tech) => (await call("GET", `/api/tickets/${id}`, who)).json();

  it("accepts with a visit, starts, pauses, resumes and resolves with an after photo", async () => {
    const id = await assigned();
    expect((await view(id)).next).toEqual(["accepted"]);
    expect((await move(id, { to: "accepted" }, a)).json().error).toBe("ILLEGAL_TRANSITION");
    expect((await move(id, { to: "accepted" }, admin)).json().error).toBe("ILLEGAL_TRANSITION");
    expect((await move(id, { to: "accepted", visitAt: "20 Dec" })).statusCode).toBe(400);

    expect((await move(id, { to: "accepted", visitAt: "2026-12-20T09:30", mode: "onsite" })).json()).toEqual({ status: "accepted" });
    let t = await view(id);
    expect(t).toMatchObject({ status: "accepted", next: ["in_progress"], visit: { scheduledFor: "2026-12-20T05:30:00.000Z", mode: "onsite" } });
    expect(t.events.at(-1).note).toBe("Technician accepted the job, visit booked for 20 Dec, 09:30");
    const row = (await call("GET", "/api/tickets", tech)).json().rows.find((r: { id: string }) => r.id === id);
    expect(row.visitAt).toBe("2026-12-20T05:30:00.000Z");

    expect((await move(id, { to: "in_progress" })).json()).toEqual({ status: "in_progress" });
    expect((await view(id)).next).toEqual(["on_hold", "resolved"]);
    expect((await move(id, { to: "on_hold", reason: "weather" })).statusCode).toBe(400);
    expect((await move(id, { to: "on_hold", reason: "parts" })).json()).toEqual({ status: "on_hold" });
    expect((await view(id, a)).events.at(-1)).toMatchObject({ toStatus: "on_hold", note: "On hold: waiting for parts" });
    expect((await move(id, { to: "resolved", note: "Swapped the receiving card.", mode: "onsite" })).json().error).toBe("ILLEGAL_TRANSITION");
    await move(id, { to: "in_progress" });
    expect((await view(id)).events.at(-1).note).toBe("Work resumed");

    // no after photo, no resolution
    expect((await move(id, { to: "resolved", note: "Swapped the receiving card.", mode: "onsite" })).json().error).toBe("AFTER_PHOTO_REQUIRED");
    await afterPhoto(id);
    expect((await move(id, { to: "resolved", note: "Short", mode: "onsite" })).statusCode).toBe(400);
    expect((await move(id, { to: "resolved", note: "Swapped the receiving card and ran it for an hour.", mode: "remote" })).json()).toEqual({ status: "resolved" });
    t = await view(id, a);
    expect(t).toMatchObject({ status: "resolved", resolutionSummary: "Swapped the receiving card and ran it for an hour.", next: ["closed", "reopened"] });
    expect(t.visits).toHaveLength(1);
    expect(t.visits[0]).toMatchObject({ mode: "remote" });
    expect(t.visits[0].completedAt).toBeTruthy();
    expect((await view(id)).next).toEqual([]);
    const [stamps] = await db.select({ acceptedAt: tickets.acceptedAt, startedAt: tickets.startedAt, resolvedAt: tickets.resolvedAt }).from(tickets).where(eq(tickets.id, id));
    expect(stamps.acceptedAt && stamps.startedAt && stamps.resolvedAt).toBeTruthy();
  });

  it("logs a visit even when none was booked, and books visits only on an active job of theirs", async () => {
    const id = await assigned();
    expect((await call("POST", `/api/tickets/${id}/visits`, tech, { visitAt: "2026-12-21T10:00" })).json().error).toBe("NOT_ACTIVE");
    await move(id, { to: "accepted" });
    expect((await call("POST", `/api/tickets/${id}/visits`, a, { visitAt: "2026-12-21T10:00" })).statusCode).toBe(403);
    expect((await call("POST", `/api/tickets/${id}/visits`, tech, { visitAt: "2026-12-21T10:00", mode: "remote" })).statusCode).toBe(200);
    expect((await view(id, a)).events.at(-1).note).toBe("Visit booked for 21 Dec, 10:00");

    await move(id, { to: "in_progress" });
    await afterPhoto(id);
    await move(id, { to: "resolved", note: "Reflashed the controller over the phone.", mode: "phone" });
    // the booked visit is the one that did it
    expect((await view(id)).visits).toMatchObject([{ mode: "phone" }]);

    const other = await assigned(tech2Id);
    expect((await move(other, { to: "accepted" })).statusCode).toBe(404);
    expect((await call("POST", `/api/tickets/${other}/visits`, tech, { visitAt: "2026-12-21T10:00" })).statusCode).toBe(404);
    // a technician moves only along their rows
    const skip = await assigned();
    expect((await move(skip, { to: "in_progress" })).json().error).toBe("ILLEGAL_TRANSITION");
    expect((await move(skip, { to: "closed" })).json().error).toBe("ILLEGAL_TRANSITION");
    expect((await move(skip, { to: "assigned", technicianId: tech2Id })).json().error).toBe("ILLEGAL_TRANSITION");
  });
});

describe("notifications", () => {
  // read from the table: every admin in the test database gets the "new" alerts of every test file
  const got = async (userId: string, ticketId: string) => (await db.select({ type: notifications.type }).from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.ticketId, ticketId))).orderBy(asc(notifications.createdAt))).map((n) => n.type);
  const step = async (res: Promise<{ statusCode: number }>) => {
    expect((await res).statusCode).toBeLessThan(300);
    await app.notify.settle();
  };
  const move = (id: string, body: object, who: Jar) => call("POST", `/api/tickets/${id}/transition`, who, body);

  it("alerts each party of §8, in the app and never by email, and nudges everyone who sees the ticket", async () => {
    await db.update(settings).set({ closureRequiresAdmin: false });
    const live: unknown[] = [];
    const off = app.notify.subscribe(aId, (m) => live.push(m));
    const filed = call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "The left cabinet flickers at night." });
    const { id, ticketNo: no } = (await filed).json();
    await app.notify.settle();
    expect(await got(adminId, id)).toEqual(["new"]);
    expect(await got(aId, id)).toEqual([]);

    // opening it puts it under review: the customer hears it
    await step(call("GET", `/api/tickets/${id}`, admin));
    await step(move(id, { to: "assigned", technicianId: techId, priority: "high" }, admin));
    expect(await got(aId, id)).toEqual(["under_review", "assigned"]);
    expect(await got(techId, id)).toEqual(["assigned"]);
    expect(live).toContainEqual({ type: "ticket", id });
    expect(live).toContainEqual({ type: "notification" });

    await step(move(id, { to: "accepted" }, tech));
    await step(move(id, { to: "in_progress" }, tech));
    await step(move(id, { to: "on_hold", reason: "parts" }, tech));
    await afterPhoto(id);
    await step(move(id, { to: "in_progress" }, tech));
    await step(move(id, { to: "resolved", note: "Replaced the cabinet's power supply.", mode: "onsite" }, tech));
    const work = ["accepted", "in_progress", "on_hold", "in_progress", "resolved"];
    expect(await got(aId, id)).toEqual(["under_review", "assigned", ...work]);
    expect(await got(adminId, id)).toEqual(["new", ...work]);
    expect(await got(techId, id)).toEqual(["assigned"]);
    const told = await db.select({ title: notifications.title, body: notifications.body }).from(notifications).where(and(eq(notifications.userId, aId), eq(notifications.ticketId, id))).orderBy(asc(notifications.createdAt));
    expect(told.slice(2).map((n) => n.title)).toEqual([`Tech One accepted ${no}`, `Work started on ${no}`, `${no} is on hold`, `Work resumed on ${no}`, `${no} is resolved`]);
    expect(told[4].body).toBe("Waiting for parts.");

    await step(move(id, { to: "closed", rating: 5 }, a));
    await step(move(id, { to: "reopened", note: "It flickers again tonight." }, a));
    expect((await got(adminId, id)).slice(-2)).toEqual(["closed", "reopened"]);
    expect((await got(techId, id))).toEqual(["assigned", "closed", "reopened"]);
    expect(sent.filter((m) => m.subject.includes(no))).toEqual([]);
    off();
  });

  it("tells the right people of comments, notes, visits, priority, a job moved to someone else, and ratings", async () => {
    const { id, ticketNo: no } = (await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "The upper row is dark at noon." })).json();
    await call("GET", `/api/tickets/${id}`, admin);
    await step(move(id, { to: "assigned", technicianId: tech2Id }, admin));
    await step(move(id, { to: "assigned", technicianId: techId }, admin));
    // the one who lost the job hears it, with a link to their own list: the ticket is no longer theirs to open
    const lost = await db.select().from(notifications).where(and(eq(notifications.userId, tech2Id), eq(notifications.title, `${no} is no longer your job`)));
    expect(lost).toEqual([expect.objectContaining({ type: "unassigned", ticketId: null, body: expect.stringContaining("Tech One") })]);
    await step(move(id, { to: "accepted" }, tech));

    const seen = async () => ({ customer: (await got(aId, id)).length, desk: (await got(adminId, id)).length, tech: (await got(techId, id)).length });
    const news = async (act: () => Promise<{ statusCode: number }>) => {
      const before = await seen();
      await step(act());
      const now = await seen();
      return [now.customer - before.customer, now.desk - before.desk, now.tech - before.tech];
    };
    // [customer, desk, technician]: never the one who did it
    expect(await news(() => call("POST", `/api/tickets/${id}/comments`, a, { note: "Please call before you come." }))).toEqual([0, 1, 1]);
    expect(await news(() => call("POST", `/api/tickets/${id}/comments`, admin, { note: "We will." }))).toEqual([1, 0, 1]);
    expect(await news(() => call("POST", `/api/tickets/${id}/comments`, admin, { note: "Bring the spare card.", internal: true }))).toEqual([0, 0, 1]);
    expect(await news(() => call("POST", `/api/tickets/${id}/visits`, tech, { visitAt: "2027-01-05T10:00" }))).toEqual([1, 1, 0]);
    expect(await news(() => call("POST", `/api/tickets/${id}/priority`, admin, { priority: "critical" }))).toEqual([0, 0, 1]);
    const texts = await db.select({ title: notifications.title, body: notifications.body }).from(notifications).where(and(eq(notifications.userId, aId), eq(notifications.ticketId, id)));
    expect(texts).toContainEqual({ title: `The service desk commented on ${no}`, body: "We will." });
    expect(texts).toContainEqual({ title: `Visit booked for ${no}`, body: "5 Jan, 10:00." });
    expect(JSON.stringify(texts)).not.toContain("spare card");

    await db.update(tickets).set({ status: "closed", closedAt: new Date() }).where(eq(tickets.id, id));
    expect(await news(() => call("POST", `/api/tickets/${id}/rating`, a, { rating: 4, feedback: "Quick." }))).toEqual([0, 1, 1]);
    // the desk reopening it is news to the customer
    expect(await news(() => move(id, { to: "reopened", note: "The row is dark again." }, admin))).toEqual([1, 0, 1]);
  });

  it("sends alerts to a person's devices, and stops when they sign out or the device is gone", async () => {
    const keys = { p256dh: Buffer.alloc(65, 4).toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") };
    const at = (name: string) => `https://fcm.googleapis.com/fcm/send/${tag}-${name}`;
    const tag = randomUUID();
    const add = (who: Jar, endpoint: string) => call("POST", "/api/push/subscribe", who, { endpoint, keys });
    const saved = async () => (await db.select({ e: pushSubscriptions.endpoint }).from(pushSubscriptions)).map((x) => x.e).filter((e) => e.includes(tag)).map((e) => e.split(`${tag}-`)[1]).toSorted();

    expect((await call("GET", "/api/push/key", tech)).json()).toEqual({ key: "test-key" });
    // only the browsers' push services: anything else would let a person aim this server at an address of theirs
    for (const bad of ["https://example.com/x", "http://fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.com/x", "https://127.0.0.1/x", "https://fcm.googleapis.com:8443/x", "https://a@fcm.googleapis.com/x"]) {
      expect(isPushService(bad), bad).toBe(false);
      expect((await add(tech, bad)).statusCode).toBe(400);
    }
    const mine = await signIn(people.tech);
    const phone = await add(mine, at("phone"));
    expect(phone.statusCode).toBe(204);
    expect(phone.cookies[0]).toMatchObject({ name: "nas_push", httpOnly: true, path: "/api/auth" });
    for (const x of ["gone", "broken"]) await add(tech, at(x));
    await add(b, at("other"));

    const { id, ticketNo: no } = (await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "The lower row is dark at noon." })).json();
    await call("GET", `/api/tickets/${id}`, admin);
    await step(move(id, { to: "assigned", technicianId: techId }, admin));
    const to = pushed.filter((p) => p.endpoint.includes(tag));
    expect(to.map((p) => p.endpoint.split(`${tag}-`)[1]).toSorted()).toEqual(["broken", "gone", "phone"]);
    expect(to[0]).toMatchObject({ title: `New job ${no}`, url: `/tech/jobs/${id}` });
    // a failing device stops neither the others nor the alert in the app
    expect(await got(techId, id)).toEqual(["assigned"]);
    expect(await saved()).toEqual(["broken", "other", "phone"]);

    // someone else's device can't be removed; signing out ends this one's
    await call("POST", "/api/push/unsubscribe", tech, { endpoint: at("other") });
    await call("POST", "/api/auth/logout", { ...mine, ...jar(phone) });
    expect(await saved()).toEqual(["broken", "other"]);
    await call("POST", "/api/push/unsubscribe", tech, { endpoint: at("broken") });
    // the next person to sign in on a device takes it over
    await add(a, at("other"));
    expect(await db.select({ u: pushSubscriptions.userId }).from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, at("other")))).toEqual([{ u: aId }]);
    await call("POST", "/api/push/unsubscribe", a, { endpoint: at("other") });
    expect(await saved()).toEqual([]);
  });

  it("lets an admin, and only an admin, notify a group or one person on all their devices", async () => {
    const boss = email("sender");
    const [{ id: bossId }] = await db.insert(users).values({ email: boss, fullName: "Sender", role: "admin", passwordHash: await hash(pw), mustChangePassword: false }).returning();
    const [{ id: offId }] = await db.insert(users).values({ email: email("off"), fullName: "Off", role: "technician", passwordHash: "x", isActive: false }).returning();
    const me = await signIn(boss);
    const tag = randomUUID();
    const keys = { p256dh: Buffer.alloc(65, 4).toString("base64url"), auth: Buffer.alloc(16, 1).toString("base64url") };
    for (const [who, name] of [[tech, "phone"], [tech, "laptop"], [a, "shop"]] as const) {
      expect((await call("POST", "/api/push/subscribe", who, { endpoint: `https://fcm.googleapis.com/fcm/send/${tag}-${name}`, keys })).statusCode).toBe(204);
    }
    const reached = (title: string) => pushed.filter((p) => p.title === title && p.endpoint.includes(tag)).map((p) => [p.endpoint.split(`${tag}-`)[1], p.url]).toSorted();
    const alerted = async (title: string) => (await db.select({ u: notifications.userId }).from(notifications).where(eq(notifications.title, title))).map((n) => n.u);

    for (const who of [admin, tech, a]) {
      expect((await call("POST", "/api/messages", who, { to: ["everyone"], title: "No" })).statusCode).toBe(403);
      expect((await call("GET", "/api/messages", who)).statusCode).toBe(403);
    }
    const { people: list } = (await call("GET", "/api/messages", me)).json();
    expect(list.find((p: { id: string }) => p.id === techId)).toMatchObject({ name: "Tech One", role: "technician", devices: 2 });
    expect(list.map((p: { id: string }) => p.id)).not.toContain(offId);

    // one person, both their devices
    const one = `One ${tag}`;
    expect((await call("POST", "/api/messages", me, { to: [techId], title: one, body: "Call the office." })).json()).toEqual({ people: 1, devices: 2 });
    await app.notify.settle();
    expect(reached(one)).toEqual([["laptop", "/tech/alerts"], ["phone", "/tech/alerts"]]);
    // a group, and not the others
    const group = `Group ${tag}`;
    await call("POST", "/api/messages", me, { to: ["customers"], title: group });
    await app.notify.settle();
    expect(reached(group)).toEqual([["shop", "/portal/alerts"]]);
    expect(await alerted(group)).toEqual(expect.arrayContaining([aId]));
    expect(await alerted(group)).not.toContain(techId);
    // a group and people together; someone named twice gets it once
    const mix = `Mix ${tag}`;
    expect((await call("POST", "/api/messages", me, { to: [techId, techId, "customers", aId], title: mix })).json()).toMatchObject({ devices: 3 });
    await app.notify.settle();
    expect(reached(mix)).toHaveLength(3);
    expect((await alerted(mix)).filter((id) => id === aId || id === techId)).toHaveLength(2);
    expect(await alerted(mix)).not.toContain(tech2Id);
    // everyone: also people with no device, never the sender or a deactivated login
    const all = `All ${tag}`;
    await call("POST", "/api/messages", me, { to: ["everyone"], title: all });
    await app.notify.settle();
    expect(reached(all)).toHaveLength(3);
    expect(await alerted(all)).toEqual(expect.arrayContaining([aId, techId, tech2Id, adminId]));
    for (const id of [bossId, offId]) expect(await alerted(all)).not.toContain(id);

    expect((await call("POST", "/api/messages", me, { to: [], title: "x" })).statusCode).toBe(400);
    expect((await call("POST", "/api/messages", me, { to: [offId], title: "x" })).json()).toEqual({ error: "NOBODY" });
    expect((await call("POST", "/api/messages", me, { to: ["someone"], title: "x" })).statusCode).toBe(400);
    expect((await call("POST", "/api/messages", me, { to: ["everyone"], title: " " })).statusCode).toBe(400);
    const { sent: log } = (await call("GET", "/api/messages", me)).json();
    expect(log.slice(0, 4).map((x: { to: string[]; title: string }) => [x.to, x.title])).toEqual([[["everyone"], all], [["customers", "Tickets A, Showroom", "Tech One"], mix], [["customers"], group], [["Tech One"], one]]);
    expect(log[3]).toMatchObject({ by: "Sender", body: "Call the office.", people: 1, devices: 2 });
    // the latest 5 there; all of them in pages, and past the end the last page
    await db.insert(auditLog).values(Array.from({ length: 19 }, (_, i) => ({ actorId: bossId, action: "message_sent", entity: "message", createdAt: new Date(Date.now() - (i + 1) * 36e5), meta: { to: ["everyone"], title: `Old ${i}`, body: null, people: 1, devices: 0 } })));
    const { sent: latest, total } = (await call("GET", "/api/messages", me)).json();
    expect([latest.length, total]).toEqual([5, 23]);
    const page = async (n: number) => (await call("GET", `/api/messages/sent?page=${n}`, me)).json();
    const [p1, p2] = [await page(1), await page(2)];
    expect([p1.rows.length, p2.rows.length, p1.total, p1.pageSize]).toEqual([20, 3, 23, 20]);
    expect(new Set([...p1.rows, ...p2.rows].map((x: { id: string }) => x.id)).size).toBe(23);
    expect(p2.rows.at(-1).title).toBe("Old 18");
    expect((await page(9)).page).toBe(2);
    expect((await call("GET", "/api/messages/sent", admin)).statusCode).toBe(403);
    await db.delete(auditLog).where(eq(auditLog.action, "message_sent"));
    await db.delete(notifications).where(eq(notifications.type, "message"));
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.p256dh, keys.p256dh));
  });

  it("tries a device again while its push service is down, but not once its person has signed out", async () => {
    const [{ id }] = await db.insert(users).values({ email: email("retry"), fullName: "Retry", role: "technician", passwordHash: "x" }).returning();
    const device = async (name: string, ...busy: (() => Promise<"busy">)[]) => {
      const endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}-${name}`;
      await db.insert(pushSubscriptions).values({ userId: id, endpoint, p256dh: "p", auth: "a" });
      answers.set(endpoint, busy);
      return endpoint;
    };
    const busy = async () => "busy" as const;
    const twice = await device("twice", busy, busy);
    const down = await device("down", ...Array(9).fill(busy));
    const left: string = await device("left", async () => { await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, left)); return "busy"; });
    await app.notify.message([{ id, role: "technician", name: "Retry" }], { title: "Again", body: null }, async () => {});
    await app.notify.settle();
    const tries = (endpoint: string) => pushed.filter((p) => p.endpoint === endpoint);
    expect(tries(twice)).toHaveLength(3);
    expect(new Set(tries(twice).map((p) => p.id)).size).toBe(1);
    expect(tries(down)).toHaveLength(4);
    expect(tries(left)).toHaveLength(1);
    // a device that kept failing stays signed up for the next one
    expect((await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, id))).map((d) => d.endpoint).toSorted()).toEqual([twice, down].toSorted());
    await db.delete(users).where(eq(users.id, id));
  });

  it("lists a user's own alerts, counts the unread and marks them read", async () => {
    const mine = (await call("GET", "/api/notifications", tech)).json();
    expect(mine.length).toBeGreaterThan(0);
    expect(mine[0]).toMatchObject({ ticketId: expect.any(String), title: expect.any(String), readAt: null });
    const unread = async () => (await call("GET", "/api/notifications/unread", tech)).json().count;
    const before = await unread();
    expect((await call("POST", "/api/notifications/read", tech, { ids: [mine[0].id] })).statusCode).toBe(204);
    expect(await unread()).toBe(before - 1);
    // another user's alert stays theirs
    const [other] = await db.select({ id: notifications.id }).from(notifications).where(eq(notifications.userId, adminId)).limit(1);
    await call("POST", "/api/notifications/read", tech, { ids: [other.id] });
    expect((await db.select({ readAt: notifications.readAt }).from(notifications).where(eq(notifications.id, other.id)))[0].readAt).toBeNull();
    await call("POST", "/api/notifications/read", tech, {});
    expect(await unread()).toBe(0);
  });

  it("streams nudges over /events to the people who see the ticket, and to no one else", async () => {
    expect((await app.inject({ method: "GET", url: "/api/events" })).statusCode).toBe(401);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const open = async (j: Jar) => {
      const ac = new AbortController();
      const res = await fetch(`${base}/api/events`, { signal: ac.signal, headers: { cookie: Object.entries(j).map(([k, v]) => `${k}=${v}`).join("; ") } });
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      // read until `s` arrives, or for at most `ms`
      const until = async (s: string, ms = 10_000) => {
        const stop = Date.now() + ms;
        while (!text.includes(s) && Date.now() < stop) {
          const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), stop - Date.now()))]);
          if (!chunk || chunk.done) break;
          text += chunk.value;
        }
        return text;
      };
      return { res, until, close: () => ac.abort() };
    };
    const [sa, sb] = [await open(a), await open(b)];
    expect(sa.res.headers.get("content-type")).toBe("text/event-stream");
    expect(await sa.until("retry: 3000")).toContain("retry: 3000");
    const { id } = (await call("POST", "/api/tickets", a, { deviceId: deviceA, categoryId: category, description: "The screen flickers after rain." })).json();
    // the desk opening it moves it to under review: a change customer A sees
    await step(call("GET", `/api/tickets/${id}`, admin));
    expect(await sa.until(id)).toContain(JSON.stringify({ type: "ticket", id }));
    expect(await sb.until(id, 500)).not.toContain(id);
    sa.close();
    sb.close();
  });
});

describe("reports", () => {
  const report = (name: string, query = "", who = admin) => call("GET", `/api/reports/${name}?${query}`, who);
  type Row = Record<string, number | string | null>;
  const rows = async (name: string, query = "") => {
    const res = await report(name, query);
    if (res.statusCode !== 200) throw new Error(`${name}: ${res.statusCode} ${res.body}`);
    return res.json().rows as Row[];
  };
  const sum = (xs: Row[], k: string) => xs.reduce((s, r) => s + (r[k] as number), 0);
  const f = () => `customerId=${customerA}`;
  // customer A's tickets, straight from the table
  const mine = () => db.select({ status: tickets.status, tech: tickets.assignedTechnicianId, priority: tickets.priority })
    .from(tickets).where(eq(tickets.customerId, customerA));
  const isOpen = (t: { status: string }) => t.status !== "resolved" && t.status !== "closed";

  it("adds up to what SQL counts, and filters by date, priority and technician", async () => {
    const all = await mine();
    const [s] = await rows("summary", f());
    expect(s).toEqual({
      open: all.filter(isOpen).length,
      unassigned: all.filter((t) => isOpen(t) && !t.tech).length,
      reopened: all.filter((t) => t.status === "reopened").length,
      done: all.filter((t) => !isOpen(t)).length,
    });
    expect(sum(await rows("pending-by-priority", f()), "open")).toBe(s.open);
    expect(sum(await rows("by-month", f()), "complaints")).toBe(all.length);
    expect(sum(await rows("by-customer", f()), "tickets")).toBe(all.length);
    expect(sum(await rows("by-model", f()), "tickets")).toBe(all.length);
    expect(await rows("by-month", `${f()}&from=2099-01-01`)).toEqual([]);
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
    expect(sum(await rows("by-month", `${f()}&from=${today}&to=${today}`), "complaints")).toBe(all.length);
    const [high] = await rows("summary", `${f()}&priority=high`);
    expect((high.open as number) + (high.done as number)).toBe(all.filter((t) => t.priority === "high").length);
    const techs = await rows("technicians", `${f()}&technicianId=${techId}`);
    expect(techs).toEqual([expect.objectContaining({ technician: "Tech One", assigned: all.filter((t) => t.tech === techId).length })]);
    expect(techs[0].completed).toBeGreaterThan(0);
    expect(techs[0].avgHours).toEqual(expect.any(Number));
  });

  it("lists the reopened, and one customer's history; staff only", async () => {
    const reopened = await rows("reopened", f());
    expect(reopened[0]).toMatchObject({ customer: "Tickets A", status: expect.any(String), priority: expect.stringMatching(/^[A-Z]/), reopened: expect.any(Number) });
    expect(reopened.every((r) => (r.reopened as number) >= 1)).toBe(true);
    expect((await report("customer-history")).json().error).toBe("CUSTOMER_REQUIRED");
    expect(await rows("customer-history", f())).toHaveLength((await mine()).length);
    expect((await report("nothing")).statusCode).toBe(404);
    expect((await report("summary", "from=31-12-2026")).statusCode).toBe(400);
    expect((await report("summary", "", a)).statusCode).toBe(403);
    expect((await report("summary", "", tech)).statusCode).toBe(403);
  });

  it("exports an Excel workbook and a PDF that open", async () => {
    const x = await report("technicians", `${f()}&format=xlsx`);
    expect(x.headers["content-type"]).toContain("spreadsheetml");
    expect(x.headers["content-disposition"]).toMatch(/^attachment; filename="technicians-\d{4}-\d{2}-\d{2}\.xlsx"$/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.rawPayload as unknown as ArrayBuffer);
    const sheet = wb.worksheets[0];
    expect((sheet.getRow(1).values as unknown[]).slice(1)).toEqual(["Technician", "Assigned", "Open", "Completed", "Average time to fix"]);
    expect(sheet.rowCount).toBe(1 + (await rows("technicians", f())).length);
    expect(wb.getWorksheet("About")!.getCell("B2").value).toBe("Tickets all dates, customer Tickets A.");

    const p = await report("reopened", `${f()}&format=pdf`);
    expect(p.headers["content-type"]).toBe("application/pdf");
    expect(p.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("downloads a device's QR label for staff, and the code leads its owner to the device", async () => {
    const png = await call("GET", `/api/devices/${deviceA}/qr`, admin);
    expect(png.headers["content-type"]).toBe("image/png");
    expect(png.rawPayload.subarray(1, 4).toString()).toBe("PNG");
    const label = await call("GET", `/api/devices/${deviceA}/qr?format=pdf`, admin);
    expect(label.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    expect((await call("GET", `/api/devices/${deviceA}/qr`, a)).statusCode).toBe(403);
    const [{ qrToken }] = await db.select({ qrToken: devices.qrToken }).from(devices).where(eq(devices.id, deviceA));
    expect((await call("GET", `/api/qr/${qrToken}`, a)).json()).toEqual({ id: deviceA, customerId: customerA });
    expect((await call("GET", `/api/qr/${qrToken}`, b)).statusCode).toBe(404);
  });

  it("gives the dashboard its queue: open tickets, the most urgent priority first", async () => {
    const queue = (await call("GET", "/api/tickets/queue?limit=5", admin)).json() as { status: string; priority: string }[];
    expect(queue.length).toBeLessThanOrEqual(5);
    expect(queue.every(isOpen)).toBe(true);
    const rank = queue.map((t) => ["critical", "high", "medium", "low"].indexOf(t.priority));
    expect(rank).toEqual([...rank].sort());
  });
});

describe("the ticket list", () => {
  const list = async (query: string, who = a) => (await call("GET", `/api/tickets?${query}`, who)).json();

  it("pages through a view, 50 at a time, and counts every view", async () => {
    const [d] = await db.select().from(devices).where(eq(devices.id, deviceA));
    const createdAt = new Date(); // the same moment for all, so only the id keeps the pages apart
    await db.insert(tickets).values(Array.from({ length: 60 }, (_, i) => ({
      customerId: d.customerId, showroomId: d.showroomId, deviceId: d.id, categoryId: category, title: `Paging 100%_${i}`, description: "x", createdBy: aId, createdAt,
    })));
    const all = await db.select({ status: tickets.status, tech: tickets.assignedTechnicianId }).from(tickets).where(eq(tickets.customerId, customerA));
    const open = all.filter((t) => t.status !== "resolved" && t.status !== "closed");
    const first = await list("view=open");
    expect(first).toMatchObject({ total: open.length, page: 1, pageSize: 50, counts: { all: all.length, open: open.length, done: all.length - open.length, unassigned: open.filter((t) => !t.tech).length } });
    expect(first.rows).toHaveLength(50);
    const seen = new Set<string>();
    for (let page = 1; page <= Math.ceil(open.length / 50); page++) for (const r of (await list(`view=open&page=${page}`)).rows) seen.add(r.id);
    expect(seen.size).toBe(open.length);
    expect((await list("view=open&page=999")).page).toBe(Math.ceil(open.length / 50));
  });

  it("searches number, title and company in one view, taking % and _ as typed", async () => {
    expect((await list(`q=${encodeURIComponent("paging 100%_")}`, admin)).total).toBe(60);
    expect((await list(`q=${encodeURIComponent("paging%")}`, admin)).total).toBe(0);
    expect((await list(`view=done&q=${encodeURIComponent("paging 100%_")}`, admin)).total).toBe(0);
    expect((await list("q=tickets+a", admin)).total).toBe((await list("", a)).counts.all);
    expect((await list(`q=${encodeURIComponent("paging")}`, b)).total).toBe(0);
  });

  it("gives a technician today's and all booked visits, soonest first; other roles have no such view", async () => {
    const { rows, total, counts } = await list("view=visits", tech);
    expect(total).toBe(counts.visits);
    expect(rows.every((r: { visitAt: string | null }) => r.visitAt)).toBe(true);
    const all = (await list("", tech)).rows as { visitAt: string | null }[];
    const day = (s: string | number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date(s));
    expect(counts.today).toBe(all.filter((r) => r.visitAt && day(r.visitAt) === day(Date.now())).length);
    expect((await call("GET", "/api/tickets?view=visits", admin)).statusCode).toBe(400);
  });
});

describe("the daily clean-up", () => {
  it("removes uploads left unfinished for a day, with their files, and nothing else", async () => {
    const id = await ticketIn("resolved");
    const start = async () => {
      const p = (await call("POST", `/api/tickets/${id}/attachments/presign`, a, { kind: "complaint", mime: "image/jpeg", size: 100 })).json();
      await call("PUT", p.url.replace(ORIGIN, ""), a, file(100), { "content-type": "image/jpeg" });
      return p.id as string;
    };
    const [old, fresh, kept] = [await start(), await start(), await start()];
    expect((await call("POST", `/api/tickets/${id}/attachments/${kept}/confirm`, a)).statusCode).toBe(200);
    const twoDaysAgo = new Date(Date.now() - 2 * 864e5);
    const [{ key }] = await db.update(ticketAttachments).set({ createdAt: twoDaysAgo }).where(eq(ticketAttachments.id, old)).returning({ key: ticketAttachments.r2Key });
    await db.update(ticketAttachments).set({ createdAt: twoDaysAgo }).where(eq(ticketAttachments.id, kept));
    await db.insert(sessions).values({ userId: aId, refreshTokenHash: randomUUID(), expiresAt: twoDaysAgo });
    await db.insert(passwordTokens).values({ userId: aId, tokenHash: randomUUID(), expiresAt: twoDaysAgo });

    expect(existsSync(join(dir, key))).toBe(true);
    expect(await app.cleanup()).toMatchObject({ uploads: 1, failed: 0, sessions: 1, passwordLinks: 1 });
    expect(existsSync(join(dir, key))).toBe(false);
    const left = await db.select({ id: ticketAttachments.id }).from(ticketAttachments).where(eq(ticketAttachments.ticketId, id));
    expect(left.map((r) => r.id).toSorted()).toEqual([fresh, kept].toSorted());
    expect((await call("GET", "/api/me", a)).statusCode).toBe(200);
  });
});

describe("limits per person", () => {
  it("stops a run of exports, not the reports page, and only for that person", async () => {
    const get = (query: string, who = admin) => call("GET", `/api/reports/summary?${query}`, who).then((r) => r.statusCode);
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push(await get("format=xlsx"));
    expect(codes.at(-1)).toBe(429);
    expect(await get("")).toBe(200);
  });
});
