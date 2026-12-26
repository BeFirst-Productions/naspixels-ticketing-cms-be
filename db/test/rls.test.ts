// The RLS suite from docs/SCAFFOLD.md §4.6. Fixtures live in one outer transaction and each check runs as one role in a
// savepoint that is always rolled back, so the database ends as it began (only ticket_no_seq moves; sequences never roll
// back). Every refusal, whether a missing grant, a policy or the guard trigger, is Postgres error 42501.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDb, withUser, type AuthUser, type Tx } from "../src/index.ts";
import * as s from "../src/schema.ts";

class Undo extends Error {}
const swallowUndo = (e: unknown) => { if (!(e instanceof Undo)) throw e; };

const client = new pg.Client({ connectionString: inject("dbUrl") });
let outer: Tx;
let release = () => {};
let finished: Promise<void> = Promise.resolve();

// fn's result, with everything it wrote undone; fn runs as the connecting role (owner or superuser, which bypass RLS)
const rolledBack = async <T>(fn: (tx: Tx) => Promise<T>) => {
  let out!: T;
  await outer.transaction(async (tx) => { out = await fn(tx); throw new Undo(); }).catch(swallowUndo);
  return out;
};
const as = <T>(u: AuthUser, fn: (tx: Tx) => Promise<T>) => rolledBack((tx) => withUser(tx, u, fn));
// "ok", or the Postgres error code (drizzle wraps the driver's error in `cause`)
const outcome = (p: Promise<unknown>) =>
  p.then(() => "ok", (e: { code?: string; cause?: { code?: string } }) => e.cause?.code ?? e.code ?? String(e));
const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();

const [A, B, showA1, showA2, showB, devA1, devA2, devB, cat] = Array.from({ length: 9 }, randomUUID);
const [supervisor, admin, tech1, tech2, userA, userA2, userB, tA, tAclosed, tB] = Array.from({ length: 10 }, randomUUID);
const [nA, nB] = [randomUUID(), randomUUID()];
// a customer login is one showroom's: userA is showroom A1's and userA2 is A2's, both of customer A
const custA: AuthUser = { id: userA, role: "customer", customerId: A, showroomId: showA1 };
const custA2: AuthUser = { id: userA2, role: "customer", customerId: A, showroomId: showA2 };
const t1: AuthUser = { id: tech1, role: "technician", customerId: null, showroomId: null };
const sup: AuthUser = { id: supervisor, role: "supervisor", customerId: null, showroomId: null };
const adm: AuthUser = { id: admin, role: "admin", customerId: null, showroomId: null };
const ticket = (customerId: string, showroomId: string, deviceId: string, createdBy: string) =>
  ({ customerId, showroomId, deviceId, categoryId: cat, createdBy, title: "Dead pixels", description: "A dark patch, lower left" });

beforeAll(async () => {
  await client.connect();
  let ready = () => {};
  const started = new Promise<void>((r) => (ready = r));
  finished = createDb(client).transaction(async (tx) => {
    outer = tx;
    ready();
    await new Promise<void>((r) => (release = r));
    throw new Undo();
  }).catch(swallowUndo);
  await started;

  const tag = A.slice(0, 8);
  const user = (id: string, role: AuthUser["role"], customerId: string | null = null, showroomId: string | null = null) =>
    ({ id, role, customerId, showroomId, email: `${role}-${id.slice(0, 8)}@example.com`, fullName: role, passwordHash: "x" });
  const device = (id: string, customerId: string, showroomId: string) =>
    ({ id, customerId, showroomId, name: "Panel", serialNumber: `${tag}-${id}`, qrToken: id });

  await outer.insert(s.customers).values([
    { id: A, companyName: "Customer A" },
    { id: B, companyName: "Customer B" },
  ]);
  await outer.insert(s.showrooms).values([
    { id: showA1, customerId: A, name: "A one" }, { id: showA2, customerId: A, name: "A two" }, { id: showB, customerId: B, name: "B one" },
  ]);
  await outer.insert(s.devices).values([device(devA1, A, showA1), device(devA2, A, showA2), device(devB, B, showB)]);
  await outer.insert(s.complaintCategories).values({ id: cat, name: `RLS test ${tag}` });
  await outer.insert(s.users).values([
    user(supervisor, "supervisor"), user(admin, "admin"), user(tech1, "technician"), user(tech2, "technician"),
    user(userA, "customer", A, showA1), user(userA2, "customer", A, showA2), user(userB, "customer", B, showB),
  ]);
  await outer.insert(s.tickets).values([
    { ...ticket(A, showA1, devA1, userA), id: tA, status: "assigned", assignedTechnicianId: tech1 },
    { ...ticket(A, showA2, devA2, userA2), id: tAclosed, status: "closed", assignedTechnicianId: tech2 },
    { ...ticket(B, showB, devB, userB), id: tB, status: "in_progress", assignedTechnicianId: tech2 },
  ]);
  await outer.insert(s.ticketEvents).values([
    { ticketId: tA, actorId: supervisor, type: "comment", note: "Technician on the way" },
    { ticketId: tA, actorId: supervisor, type: "comment", note: "Customer is difficult", isInternal: true },
    { ticketId: tB, actorId: supervisor, type: "comment", note: "B's note" },
  ]);
  await outer.insert(s.ticketAttachments).values([
    { ticketId: tA, kind: "complaint", r2Key: `tickets/${tA}/complaint/1.jpg`, mime: "image/jpeg", sizeBytes: 1, uploadedBy: userA },
    { ticketId: tB, kind: "complaint", r2Key: `tickets/${tB}/complaint/1.jpg`, mime: "image/jpeg", sizeBytes: 1, uploadedBy: userB },
  ]);
  await outer.insert(s.technicianVisits).values({ ticketId: tB, technicianId: tech2 });
  await outer.insert(s.notifications).values([
    { id: nA, userId: userA, ticketId: tA, type: "assigned", title: "A's alert" },
    { id: nB, userId: userB, ticketId: tB, type: "assigned", title: "B's alert" },
  ]);
  await outer.insert(s.settings).values({}).onConflictDoNothing();
});

afterAll(async () => {
  release();
  await finished;
  await client.end();
});

describe("a customer", () => {
  it("sees exactly their own showroom's devices and tickets, and their company, but not the company's other showrooms", async () => {
    const seen = await as(custA, async (tx) => ({
      devices: ids(await tx.select({ id: s.devices.id }).from(s.devices)),
      showrooms: ids(await tx.select({ id: s.showrooms.id }).from(s.showrooms)),
      tickets: ids(await tx.select({ id: s.tickets.id }).from(s.tickets)),
      customers: ids(await tx.select({ id: s.customers.id }).from(s.customers)),
    }));
    expect(seen).toEqual({ devices: [devA1], showrooms: [showA1], tickets: [tA], customers: [A] });
  });

  it("sees nothing of another customer's tickets, devices, showrooms, company, photos, history or visits", async () => {
    const counts = await as(custA, async (tx) => [
      await tx.$count(s.tickets, eq(s.tickets.customerId, B)),
      await tx.$count(s.devices, eq(s.devices.customerId, B)),
      await tx.$count(s.showrooms, eq(s.showrooms.customerId, B)),
      await tx.$count(s.customers, eq(s.customers.id, B)),
      await tx.$count(s.ticketAttachments, eq(s.ticketAttachments.ticketId, tB)),
      await tx.$count(s.ticketEvents, eq(s.ticketEvents.ticketId, tB)),
      await tx.$count(s.technicianVisits, eq(s.technicianVisits.ticketId, tB)),
    ]);
    expect(counts).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it("files a ticket for their own device and gets a ticket number", async () => {
    const [row] = await as(custA, (tx) => tx.insert(s.tickets).values(ticket(A, showA1, devA1, userA)).returning());
    expect(row.ticketNo).toMatch(/^NP-\d{4,}$/);
    expect(row.status).toBe("new");
  });

  it("cannot file a ticket for another customer's device, another showroom's, a mismatched showroom, or with a technician already assigned", async () => {
    const tries: (typeof s.tickets.$inferInsert)[] = [
      ticket(A, showB, devB, userA),
      ticket(A, showA2, devA2, userA),
      ticket(B, showB, devB, userA),
      ticket(A, showA2, devA1, userA),
      ticket(A, showA1, devA1, userB),
      { ...ticket(A, showA1, devA1, userA), assignedTechnicianId: tech1 },
    ];
    for (const t of tries) expect(await outcome(as(custA, (tx) => tx.insert(s.tickets).values(t)))).toBe("42501");
  });

  it("cannot read internal notes", async () => {
    const notes = await as(custA, (tx) =>
      tx.select({ internal: s.ticketEvents.isInternal }).from(s.ticketEvents).where(eq(s.ticketEvents.ticketId, tA)));
    expect(notes).toEqual([{ internal: false }]);
  });

  it("adds public comments and complaint photos, but not internal notes or technician photos", async () => {
    const note = (isInternal: boolean) => (tx: Tx) =>
      tx.insert(s.ticketEvents).values({ ticketId: tA, actorId: userA, type: "comment", note: "Still dark", isInternal });
    const photo = (kind: "complaint" | "after") => (tx: Tx) =>
      tx.insert(s.ticketAttachments).values({ ticketId: tA, kind, r2Key: `tickets/${tA}/${kind}/${randomUUID()}.jpg`, mime: "image/jpeg", sizeBytes: 1, uploadedBy: userA });
    expect(await outcome(as(custA, note(false)))).toBe("ok");
    expect(await outcome(as(custA, note(true)))).toBe("42501");
    expect(await outcome(as(custA, photo("complaint")))).toBe("ok");
    expect(await outcome(as(custA, photo("after")))).toBe("42501");
  });

  it("sees the technicians on their showroom's tickets, but not admins, other customers or other showrooms' logins", async () => {
    expect(ids(await as(custA, (tx) => tx.select({ id: s.users.id }).from(s.users)))).toEqual([userA, tech1].sort());
  });

  it("closes a resolved ticket and reopens a closed one", async () => {
    const closed = await rolledBack(async (tx) => {
      await tx.update(s.tickets).set({ status: "resolved" }).where(eq(s.tickets.id, tA));
      return withUser(tx, custA, (tx) => tx.update(s.tickets).set({ status: "closed", customerRating: 5 })
        .where(eq(s.tickets.id, tA)).returning({ status: s.tickets.status }));
    });
    const reopened = await as(custA2, (tx) => tx.update(s.tickets)
      .set({ status: "reopened", reopenCount: sql`${s.tickets.reopenCount} + 1` })
      .where(eq(s.tickets.id, tAclosed)).returning({ status: s.tickets.status }));
    expect([closed, reopened]).toEqual([[{ status: "closed" }], [{ status: "reopened" }]]);
  });

  it("cannot set priority, close an open ticket, or change another showroom's or customer's ticket", async () => {
    const update = (id: string, set: Partial<typeof s.tickets.$inferInsert>) => (tx: Tx) =>
      tx.update(s.tickets).set(set).where(eq(s.tickets.id, id)).returning({ id: s.tickets.id });
    expect(await outcome(as(custA, update(tA, { priority: "critical" })))).toBe("42501");
    expect(await outcome(as(custA, update(tA, { status: "closed" })))).toBe("42501");
    expect(await as(custA, update(tAclosed, { customerFeedback: "x" }))).toEqual([]);
    expect(await as(custA, update(tB, { customerFeedback: "x" }))).toEqual([]);
  });
});

describe("a technician", () => {
  it("sees their job with its device, showroom and customer, and nothing else", async () => {
    const seen = await as(t1, async (tx) => ({
      tickets: ids(await tx.select({ id: s.tickets.id }).from(s.tickets)),
      devices: ids(await tx.select({ id: s.devices.id }).from(s.devices)),
      showrooms: ids(await tx.select({ id: s.showrooms.id }).from(s.showrooms)),
      customers: ids(await tx.select({ id: s.customers.id }).from(s.customers)),
      otherJobsHistory: await tx.$count(s.ticketEvents, eq(s.ticketEvents.ticketId, tB)),
    }));
    expect(seen).toEqual({ tickets: [tA], devices: [devA1], showrooms: [showA1], customers: [A], otherJobsHistory: 0 });
  });

  it("accepts their job", async () => {
    const rows = await as(t1, (tx) => tx.update(s.tickets).set({ status: "accepted", acceptedAt: new Date() })
      .where(eq(s.tickets.id, tA)).returning({ status: s.tickets.status }));
    expect(rows).toEqual([{ status: "accepted" }]);
  });

  it("cannot change priority, hand the job on, close it, or touch another technician's job", async () => {
    const update = (id: string, set: Partial<typeof s.tickets.$inferInsert>) => (tx: Tx) =>
      tx.update(s.tickets).set(set).where(eq(s.tickets.id, id)).returning({ id: s.tickets.id });
    expect(await outcome(as(t1, update(tA, { priority: "low" })))).toBe("42501");
    expect(await outcome(as(t1, update(tA, { assignedTechnicianId: tech2 })))).toBe("42501");
    expect(await outcome(as(t1, update(tA, { status: "closed" })))).toBe("42501");
    expect(await as(t1, update(tB, { status: "resolved" }))).toEqual([]);
  });
});

describe("a supervisor", () => {
  it("sees every ticket", async () => {
    const all = await rolledBack((tx) => tx.$count(s.tickets));
    expect(await as(sup, (tx) => tx.$count(s.tickets))).toBe(all);
  });

  it("cannot create an admin, promote anyone to one, or edit one", async () => {
    const create = (tx: Tx) => tx.insert(s.users)
      .values({ email: `x-${randomUUID()}@example.com`, role: "admin", fullName: "x", passwordHash: "x" });
    expect(await outcome(as(sup, create))).toBe("42501");
    expect(await outcome(as(sup, (tx) => tx.update(s.users).set({ role: "admin" }).where(eq(s.users.id, tech2))))).toBe("42501");
    expect(await as(sup, (tx) => tx.update(s.users).set({ fullName: "x" }).where(eq(s.users.id, admin))
      .returning({ id: s.users.id }))).toEqual([]);
  });
});

describe("an admin", () => {
  it("adds companies and showrooms, which a supervisor only reads and edits", async () => {
    const add = (tx: Tx) => tx.insert(s.customers).values({ companyName: "New" }).returning({ id: s.customers.id });
    expect(await as(adm, add)).toHaveLength(1);
    expect(await outcome(as(sup, add))).toBe("42501");
    const addRoom = (tx: Tx) => tx.insert(s.showrooms).values({ customerId: A, name: "New" }).returning({ id: s.showrooms.id });
    expect(await as(adm, addRoom)).toHaveLength(1);
    expect(await outcome(as(sup, addRoom))).toBe("42501");
    expect(await as(sup, (tx) => tx.update(s.customers).set({ companyName: "Edited" }).where(eq(s.customers.id, A)).returning({ id: s.customers.id }))).toHaveLength(1);
  });

  it("edits any account, admins included, and reads the audit log, which a supervisor cannot", async () => {
    const promote = (tx: Tx) => tx.update(s.users).set({ role: "admin" }).where(eq(s.users.id, supervisor)).returning({ id: s.users.id });
    expect(await as(adm, promote)).toHaveLength(1);
    expect(await as(sup, promote)).toEqual([]);
    await outer.insert(s.auditLog).values({ actorId: admin, action: "rls_test", entity: "user" });
    const read = (tx: Tx) => tx.$count(s.auditLog, eq(s.auditLog.action, "rls_test"));
    expect(await as(adm, read)).toBe(1);
    expect(await as(sup, read)).toBe(0);
  });
});

describe("alerts and settings", () => {
  it("a user sees and marks read only their own alerts, and cannot write, edit or delete one", async () => {
    const read = (n: string) => (tx: Tx) =>
      tx.update(s.notifications).set({ readAt: new Date() }).where(eq(s.notifications.id, n)).returning({ id: s.notifications.id });
    expect(ids(await as(custA, (tx) => tx.select({ id: s.notifications.id }).from(s.notifications)))).toEqual([nA]);
    expect(ids(await as(custA, read(nA)))).toEqual([nA]);
    expect(await as(custA, read(nB))).toEqual([]);
    // staff too: an alert is its owner's
    expect(await as(sup, read(nB))).toEqual([]);
    const tries = [
      (tx: Tx) => tx.insert(s.notifications).values({ userId: userA, type: "x", title: "x" }),
      (tx: Tx) => tx.update(s.notifications).set({ title: "x" }).where(eq(s.notifications.id, nA)),
      (tx: Tx) => tx.delete(s.notifications).where(eq(s.notifications.id, nA)),
    ];
    for (const t of tries) expect(await outcome(as(custA, t))).toBe("42501");
  });

  it("everyone signed in reads the settings; only an admin changes them", async () => {
    const read = (tx: Tx) => tx.select({ d: s.settings.reopenWindowDays }).from(s.settings);
    const change = (tx: Tx) => tx.update(s.settings).set({ reopenWindowDays: 99 }).returning({ id: s.settings.id });
    for (const u of [custA, t1, sup]) {
      expect(await as(u, read)).toHaveLength(1);
      expect(await as(u, change)).toEqual([]);
    }
    expect(await as(adm, change)).toHaveLength(1);
  });
});

describe("the desk's lists", () => {
  it("only staff read and change the device list; customers and technicians see none of it", async () => {
    const entry = (tx: Tx) => tx.insert(s.deviceCatalog).values({ name: `Panel ${randomUUID()}` });
    expect(await outcome(as(sup, entry))).toBe("ok");
    // one there for them not to see (the outer transaction is the owner, and is rolled back at the end)
    await outer.insert(s.deviceCatalog).values({ name: "Panel" });
    for (const u of [custA, t1]) {
      expect(await as(u, (tx) => tx.$count(s.deviceCatalog))).toBe(0);
      expect(await outcome(as(u, entry))).toBe("42501");
    }
  });

  it("an admin adds and deletes a fault category; nobody else can", async () => {
    const del = (tx: Tx) => tx.insert(s.complaintCategories).values({ name: `Cat ${randomUUID()}` }).returning()
      .then(([c]) => tx.delete(s.complaintCategories).where(eq(s.complaintCategories.id, c.id)).returning());
    expect(await as(adm, async (tx) => (await del(tx)).length)).toBe(1);
    for (const u of [t1, sup]) expect(await outcome(as(u, del))).toBe("42501");
  });
});

describe("the app_rw role", () => {
  it("is what withUser runs as, and cannot bypass policies", async () => {
    const current = await as(sup, async (tx) => (await tx.execute<{ u: string }>(sql`select current_user u`)).rows[0].u);
    const roles = await rolledBack(async (tx) => (await tx.execute(sql`
      select rolname, rolsuper, rolbypassrls, (select count(*)::int from pg_auth_members m where m.member = r.oid) member_of
      from pg_roles r where rolname in ('app_rw', 'app_system') order by 1`)).rows);
    expect(current).toBe("app_rw");
    expect(roles).toEqual([
      { rolname: "app_rw", rolsuper: false, rolbypassrls: false, member_of: 0 },
      { rolname: "app_system", rolsuper: false, rolbypassrls: true, member_of: 0 },
    ]);
  });

  it("cannot read password hashes", async () => {
    expect(await outcome(as(sup, (tx) => tx.select({ h: s.users.passwordHash }).from(s.users)))).toBe("42501");
    expect(await outcome(as(sup, (tx) => tx.execute(sql`select * from users`)))).toBe("42501");
  });

  it("cannot read or write sign-in sessions, password tokens or push devices, even as staff", async () => {
    for (const q of [sql`select * from sessions`, sql`select * from password_tokens`, sql`select * from push_subscriptions`, sql`delete from sessions`, sql`delete from password_tokens`])
      expect(await outcome(as(sup, (tx) => tx.execute(q)))).toBe("42501");
  });

  it("sees no tickets without an identity", async () => {
    expect(await rolledBack(async (tx) => {
      await tx.execute(sql`select set_config('role', 'app_rw', true)`);
      return tx.$count(s.tickets);
    })).toBe(0);
  });

  it("cannot edit or delete ticket history or the audit log", async () => {
    const tries = [
      (tx: Tx) => tx.update(s.ticketEvents).set({ note: "x" }).where(eq(s.ticketEvents.ticketId, tA)),
      (tx: Tx) => tx.delete(s.ticketEvents).where(eq(s.ticketEvents.ticketId, tA)),
      (tx: Tx) => tx.delete(s.auditLog),
    ];
    for (const t of tries) expect(await outcome(as(sup, t))).toBe("42501");
  });
});

it("every table has row-level security enabled and forced", async () => {
  const open = await rolledBack(async (tx) => (await tx.execute(sql`
    select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'
    and not (relrowsecurity and relforcerowsecurity)`)).rows);
  expect(open).toEqual([]);
});
