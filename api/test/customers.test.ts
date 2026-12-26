// Customer onboarding (docs/SCAFFOLD.md §5) through the real routes: the company, then each showroom with its login
// and its devices, and each showroom's login from invite email to seeing only its own showroom's products, and changing its email.
import { randomUUID } from "node:crypto";
import { hash } from "@node-rs/argon2";
import { and, eq, inArray } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { auditLog, complaintCategories, createDb, customers, showrooms, users } from "@nas/db";
import { buildApp } from "../src/app.ts";
import { storage } from "../src/storage.ts";
import { tmpdir } from "node:os";

const ORIGIN = "http://localhost:3100";
// one connection: the in-memory Postgres (CI) mixes up requests that arrive on several at once
const pool = new pg.Pool({ connectionString: inject("dbUrl"), max: 1 });
const db = createDb(pool);
const sent: { to: string; text: string }[] = [];
const deps = {
  db, sys: db, jwtSecret: randomUUID() + randomUUID(), appUrl: ORIGIN, storage: storage({}, { appUrl: ORIGIN, secret: "test", dir: tmpdir() }),
  mail: async (to: string, _s: string, text: string) => {
    if (to.startsWith("bounce")) throw new Error("smtp down");
    sent.push({ to, text });
  },
};
const app = await buildApp(deps);

type Jar = Record<string, string>;
const pw = `pw-${randomUUID()}`;
const email = (name: string) => `${name}-${randomUUID().slice(0, 8)}@example.com`;
const serial = () => `SN ${randomUUID().slice(0, 8)}`;
const jar = (res: { cookies: { name: string; value: string }[] }): Jar => Object.fromEntries(res.cookies.map((c) => [c.name, c.value]));
const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, cookies: Jar, payload?: object) =>
  app.inject({ method, url, cookies, payload, headers: { origin: ORIGIN } });
const login = async (who: string, password = pw) => app.inject({ method: "POST", url: "/api/auth/login", payload: { email: who, password }, headers: { origin: ORIGIN } });
const tempFrom = (to: string) => sent.findLast((m) => m.to === to)!.text.match(/Temporary password: (\S+)/)![1];

// what the forms send: the company is a name and an address; a showroom brings its login's email
const company = async (over: object = {}) =>
  (await call("POST", "/api/customers", boss, { companyName: "Onboarding test", address: "", notes: "", ...over })).json().id as string;
const room = (over: object = {}) => ({ name: "Showroom A", address: "", mapUrl: "", contactPerson: "Manager", email: email("room"), ...over });
const addRoom = async (id: string, body = room()) => (await call("POST", `/api/customers/${id}/showrooms`, boss, body)).json() as { id: string; invite: string };
// the desk's device list; a unit is a list entry put in a showroom
const addEntry = async (over: object = {}) =>
  (await call("POST", "/api/catalog", admin, { name: "Indoor LED panel", model: "", pixelPitch: "", ...over })).json().id as string;
const addDevice = async (id: string, showroomId: string, over: object = {}) =>
  (await call("POST", `/api/customers/${id}/devices`, admin, { showroomId, catalogId: await addEntry(), serialNumber: serial(), ...over })).json() as { id: string };
// a login that has chosen its own password
const signedIn = async (to: string) => {
  const first = await login(to, tempFrom(to));
  return jar(await call("POST", "/api/auth/change-password", jar(first), { current: tempFrom(to), next: pw }));
};

// boss: an Admin, who adds companies and staff; admin: the service desk, signed in as a supervisor
let boss: Jar, admin: Jar, tech: Jar;
beforeAll(async () => {
  const passwordHash = await hash(pw);
  const staff = { boss: email("boss"), admin: email("admin"), tech: email("tech") };
  await db.insert(users).values([
    { email: staff.boss, role: "admin", fullName: "Boss", passwordHash, mustChangePassword: false },
    { email: staff.admin, role: "supervisor", fullName: "Desk", passwordHash, mustChangePassword: false },
    { email: staff.tech, role: "technician", fullName: "Tech", passwordHash, mustChangePassword: false },
  ]);
  boss = jar(await login(staff.boss));
  admin = jar(await login(staff.admin));
  tech = jar(await login(staff.tech));
});

afterAll(async () => {
  await app.close();
  await noMail.close();
  await pool.end();
});

describe("onboarding a customer", () => {
  it("saves just the company, then each showroom with its login, and devices under a showroom", async () => {
    const id = await company({ address: "Al Quoz Industrial 3" });
    expect((await call("GET", `/api/customers/${id}`, admin)).json()).toMatchObject({ address: "Al Quoz Industrial 3", showrooms: [], devices: [] });

    const [ea, eb] = [email("a"), email("b")];
    const a = await addRoom(id, room({ emirate: "Dubai", email: ea }));
    const b = await addRoom(id, room({ name: "Showroom B", mapUrl: "https://maps.example.com/b", email: eb }));
    expect([a.invite, b.invite]).toEqual(["sent", "sent"]);
    expect(sent.findLast((m) => m.to === ea)!.text).toContain("Showroom A, Onboarding test");
    await addDevice(id, a.id, { warrantyUntil: "2099-01-01", installDate: "" });
    const kiosk = { catalogId: await addEntry({ name: "Lobby kiosk" }), serialNumber: serial(), warrantyUntil: "2000-01-01" };
    await addDevice(id, b.id, kiosk);

    const c = (await call("GET", `/api/customers/${id}`, admin)).json();
    expect(c.showrooms.map((s: { name: string }) => s.name)).toEqual(["Showroom A", "Showroom B"]);
    expect(c.showrooms[0]).toMatchObject({ emirate: "Dubai", mapUrl: null, address: null, account: { state: "invited", email: ea } });
    expect(c.showrooms[1].account).toMatchObject({ state: "invited", email: eb });
    const bySerial = Object.fromEntries(c.devices.map((d: { serialNumber: string }) => [d.serialNumber, d]));
    // each unit takes its name from its device list entry, and gets its own QR token
    expect(c.devices.find((d: { showroomId: string }) => d.showroomId === a.id)).toMatchObject({ name: "Indoor LED panel", installDate: null });
    expect(bySerial[kiosk.serialNumber]).toMatchObject({ name: "Lobby kiosk", showroomId: b.id });
    expect(new Set(c.devices.map((d: { qrToken: string }) => d.qrToken)).size).toBe(2);
    const row = (await call("GET", "/api/customers", admin)).json().find((r: { id: string }) => r.id === id);
    expect(row).toEqual({ id, companyName: "Onboarding test", address: "Al Quoz Industrial 3", showrooms: 2, devices: 2, logins: 2 });
    // the admin's device list names each device's customer
    const listed = (await call("GET", "/api/devices", admin)).json().filter((d: { customer: { id: string } }) => d.customer.id === id);
    expect(listed.map((d: { customer: object; openTickets: number }) => [d.customer, d.openTickets])).toEqual([0, 1].map(() => [{ id, name: "Onboarding test" }, 0]));
  });

  it("refuses a serial that is already registered", async () => {
    const id = await company();
    const { id: sid } = await addRoom(id);
    const sn = serial();
    await addDevice(id, sid, { serialNumber: sn });
    const res = await call("POST", `/api/customers/${id}/devices`, admin, { showroomId: sid, catalogId: await addEntry(), serialNumber: sn });
    expect([res.statusCode, res.json()]).toEqual([409, { error: "SERIAL_TAKEN" }]);
  });

  it("checks the forms: a company needs a name, a showroom an email, and a map link must be a web address", async () => {
    expect((await call("POST", "/api/customers", boss, { companyName: " " })).statusCode).toBe(400);
    const id = await company();
    for (const bad of [room({ email: "" }), room({ email: "not an email" }), room({ mapUrl: "javascript:alert(1)" })]) {
      expect((await call("POST", `/api/customers/${id}/showrooms`, boss, bad)).statusCode).toBe(400);
    }
    expect(await db.$count(showrooms, eq(showrooms.customerId, id))).toBe(0);
    expect((await call("POST", `/api/customers/${randomUUID()}/showrooms`, boss, room())).statusCode).toBe(404);
    expect((await call("GET", `/api/customers/${randomUUID()}`, admin)).statusCode).toBe(404);
    expect((await call("GET", "/api/customers/not-an-id", admin)).statusCode).toBe(400);
  });

  it("is for staff only", async () => {
    const id = await company();
    const { id: sid } = await addRoom(id);
    expect((await call("GET", "/api/customers", tech)).statusCode).toBe(403);
    expect((await call("POST", "/api/customers", tech, { companyName: "x" })).statusCode).toBe(403);
    expect((await call("POST", `/api/customers/${id}/showrooms`, tech, room())).statusCode).toBe(403);
    expect((await call("POST", `/api/customers/${id}/showrooms/${sid}/account/resend`, tech)).statusCode).toBe(403);
    expect((await call("GET", "/api/customers", {})).statusCode).toBe(401);
  });

  it("edits and removes showrooms and devices; a removed showroom takes its login with it", async () => {
    const id = await company();
    const otherId = await company();
    const other = await addRoom(otherId);
    const otherDevice = await addDevice(otherId, other.id);
    const base = `/api/customers/${id}`;
    await addRoom(id);
    await addRoom(id, room({ name: "Showroom B" }));

    const loginEmail = email("c");
    const c3 = await addRoom(id, room({ name: "Showroom C", city: "Sharjah", email: loginEmail }));
    expect((await call("PATCH", `${base}/showrooms/${c3.id}`, admin, { name: "Showroom C, Al Khan", city: "" })).statusCode).toBe(200);

    const sn = serial();
    const dev = await addDevice(id, c3.id, { serialNumber: sn });
    // another customer's showroom is refused, so a screen can't be filed under the wrong company
    const wrong = await call("PATCH", `${base}/devices/${dev.id}`, admin, { showroomId: other.id });
    expect(wrong.json().error).toBe("UNKNOWN_SHOWROOM");
    // choosing another list entry makes it that device
    expect((await call("PATCH", `${base}/devices/${dev.id}`, admin, { catalogId: await addEntry({ name: "COB video wall", model: "NP-COB P1.2" }) })).statusCode).toBe(200);
    // another customer's device and showroom aren't found under this customer
    expect((await call("DELETE", `${base}/devices/${otherDevice.id}`, admin)).statusCode).toBe(404);
    expect((await call("DELETE", `${base}/showrooms/${other.id}`, admin)).statusCode).toBe(404);

    let c = (await call("GET", base, admin)).json();
    expect(c.showrooms.find((s: { id: string }) => s.id === c3.id)).toMatchObject({ name: "Showroom C, Al Khan", city: null });
    expect(c.devices).toEqual([expect.objectContaining({ name: "COB video wall", model: "NP-COB P1.2", serialNumber: sn })]);

    // a showroom with a device stays, with its login, until the device goes
    expect((await call("DELETE", `${base}/showrooms/${c3.id}`, admin)).json()).toEqual({ error: "IN_USE" });
    expect(await db.$count(users, eq(users.email, loginEmail))).toBe(1);
    expect((await call("DELETE", `${base}/devices/${dev.id}`, admin)).statusCode).toBe(204);
    const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, loginEmail));
    expect((await call("DELETE", `${base}/showrooms/${c3.id}`, admin)).statusCode).toBe(204);
    expect(await db.$count(users, eq(users.email, loginEmail))).toBe(0);
    expect(await db.$count(auditLog, and(eq(auditLog.entityId, u.id), eq(auditLog.action, "account_deleted")))).toBe(1);
    c = (await call("GET", base, admin)).json();
    expect(c.devices).toEqual([]);
    expect(c.showrooms.map((s: { name: string }) => s.name)).toEqual(["Showroom A", "Showroom B"]);
  });
});

describe("the desk's lists", () => {
  it("keeps a device list: an edit reaches every unit made from an entry, and an entry in use stays", async () => {
    const entry = await addEntry({ name: "Hall panel", model: "NP-1" });
    expect((await call("GET", "/api/catalog", admin)).json().find((e: { id: string }) => e.id === entry))
      .toEqual({ id: entry, name: "Hall panel", model: "NP-1", pixelPitch: null, installed: 0 });

    const id = await company();
    const { id: sid } = await addRoom(id);
    const dev = await addDevice(id, sid, { catalogId: entry, size: "3 × 2 m" });
    expect((await call("PATCH", `/api/catalog/${entry}`, admin, { name: "Lobby panel", model: "NP-2", pixelPitch: "2.5 mm" })).statusCode).toBe(200);
    expect((await call("GET", `/api/customers/${id}`, admin)).json().devices).toEqual([expect.objectContaining({
      id: dev.id, catalogId: entry, name: "Lobby panel", model: "NP-2", pixelPitch: "2.5 mm", size: "3 × 2 m",
    })]);

    expect((await call("DELETE", `/api/catalog/${entry}`, admin)).json()).toEqual({ error: "IN_USE" });
    const unknown = await call("POST", `/api/customers/${id}/devices`, admin, { showroomId: sid, catalogId: randomUUID(), serialNumber: serial() });
    expect(unknown.json()).toEqual({ error: "UNKNOWN_DEVICE" });
    expect((await call("DELETE", `/api/customers/${id}/devices/${dev.id}`, admin)).statusCode).toBe(204);
    expect((await call("DELETE", `/api/catalog/${entry}`, admin)).statusCode).toBe(204);
    expect((await call("DELETE", `/api/catalog/${entry}`, admin)).statusCode).toBe(404);
  });

  it("keeps the fault categories: a hidden one leaves the report form, and an unused one can be deleted", async () => {
    const name = `Flicker ${randomUUID().slice(0, 8)}`;
    const shown = async () => (await call("GET", "/api/categories", admin)).json().map((c: { name: string }) => c.name);
    const { id } = (await call("POST", "/api/complaint-categories", boss, { name })).json();
    expect((await call("POST", "/api/complaint-categories", boss, { name })).json()).toEqual({ error: "NAME_TAKEN" });
    expect(await shown()).toContain(name);
    expect((await call("PATCH", `/api/complaint-categories/${id}`, boss, { name: `${name} and lines`, isActive: false })).statusCode).toBe(200);
    expect((await call("GET", "/api/complaint-categories", boss)).json().find((c: { id: string }) => c.id === id))
      .toEqual({ id, name: `${name} and lines`, isActive: false, used: 0 });
    expect(await shown()).not.toContain(`${name} and lines`);
    expect((await call("DELETE", `/api/complaint-categories/${id}`, boss)).statusCode).toBe(204);
  });

  it("is for staff only", async () => {
    for (const url of ["/api/catalog", "/api/complaint-categories"]) {
      expect((await call("GET", url, tech)).statusCode).toBe(403);
      expect((await call("POST", url, tech, { name: "x" })).statusCode).toBe(403);
    }
    // the fault categories sit in Settings, which is the admin's
    const [{ id }] = await db.insert(complaintCategories).values({ name: `Kept ${randomUUID()}` }).returning();
    const url = "/api/complaint-categories";
    expect((await call("GET", url, admin)).statusCode).toBe(403);
    expect((await call("POST", url, admin, { name: "x" })).statusCode).toBe(403);
    expect((await call("PATCH", `${url}/${id}`, admin, { name: "x" })).statusCode).toBe(403);
    expect((await call("DELETE", `${url}/${id}`, admin)).statusCode).toBe(403);
  });
});

describe("adding companies and staff", () => {
  const person = (role: string, over: object = {}) => ({ role, fullName: "New Person", email: email(role), phone: "", ...over });

  it("a supervisor edits a company but cannot add one, and adds no staff", async () => {
    const id = await company();
    const before = await db.$count(customers);
    const res = await call("POST", "/api/customers", admin, { companyName: "Not allowed" });
    expect([res.statusCode, res.json()]).toEqual([403, { error: "FORBIDDEN" }]);
    expect(await db.$count(customers)).toBe(before);
    expect((await call("PATCH", `/api/customers/${id}`, admin, { address: "New address" })).statusCode).toBe(200);
    // nor a showroom; editing one is fine
    const { id: sid } = await addRoom(id);
    expect((await call("POST", `/api/customers/${id}/showrooms`, admin, room({ name: "Not allowed" }))).json()).toEqual({ error: "FORBIDDEN" });
    expect(await db.$count(showrooms, eq(showrooms.customerId, id))).toBe(1);
    expect((await call("PATCH", `/api/customers/${id}/showrooms/${sid}`, admin, { name: "Renamed" })).statusCode).toBe(200);
    for (const who of [admin, tech]) {
      const p = person("technician");
      expect((await call("POST", "/api/users", who, p)).statusCode).toBe(403);
      expect(await db.$count(users, eq(users.email, p.email))).toBe(0);
    }
  });

  it("an admin adds a technician and a supervisor, who sign in from the invite email", async () => {
    for (const [role, list] of [["technician", "/api/technicians"], ["supervisor", "/api/supervisors"]]) {
      const p = person(role, { phone: "+971 50 000 0000" });
      const res = await call("POST", "/api/users", boss, p);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(tempFrom(p.email));
      expect((await login(p.email, tempFrom(p.email))).json()).toEqual({ role, scope: "password_change" });
      expect((await call("GET", list, boss)).json()).toContainEqual(expect.objectContaining({
        name: "New Person", phone: p.phone, account: expect.objectContaining({ email: p.email, state: "invited" }),
      }));
      expect((await db.select({ meta: auditLog.meta }).from(auditLog).where(eq(auditLog.entityId, res.json().id)))).toEqual([{ meta: { role } }]);
    }
  });

  it("refuses other roles and a used email, and a failed email adds nobody", async () => {
    for (const role of ["admin", "customer"]) expect((await call("POST", "/api/users", boss, person(role))).statusCode).toBe(400);
    const p = person("technician");
    await call("POST", "/api/users", boss, p);
    expect((await call("POST", "/api/users", boss, p)).json()).toEqual({ error: "EMAIL_TAKEN" });
    const bounced = person("technician", { email: email("bounce") });
    expect((await call("POST", "/api/users", boss, bounced)).json()).toEqual({ error: "MAIL_FAILED" });
    expect(await db.$count(users, eq(users.email, bounced.email))).toBe(0);
  });
});

describe("a technician's or supervisor's login", () => {
  const add = async (role: string) => {
    const to = email(role);
    const { id } = (await call("POST", "/api/users", boss, { role, fullName: "Staff", email: to, phone: "" })).json();
    const stateIn = async () => (await call("GET", `/api/${role}s`, boss)).json().find((x: { id: string }) => x.id === id).account.state;
    return { id, to, stateIn };
  };

  it("resends the invite: the old temporary password stops working; once active there is nothing to resend", async () => {
    for (const role of ["technician", "supervisor"]) {
      const { id, to, stateIn } = await add(role);
      const old = tempFrom(to);
      const res = await call("POST", `/api/users/${id}/resend`, boss);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(tempFrom(to));
      expect((await login(to, old)).statusCode).toBe(401);
      await signedIn(to);
      expect(await stateIn()).toBe("active");
      expect((await call("POST", `/api/users/${id}/resend`, boss)).json()).toEqual({ error: "ALREADY_ACTIVE" });
    }
  });

  it("deactivates, which ends its sessions, and reactivates", async () => {
    const { id, to, stateIn } = await add("supervisor");
    const me = await signedIn(to);
    const refresh = (c: Jar) => call("POST", "/api/auth/refresh", c);
    expect((await call("PATCH", `/api/users/${id}`, boss, { active: false })).statusCode).toBe(204);
    expect((await refresh(me)).statusCode).toBe(401);
    expect((await login(to)).json()).toEqual({ error: "ACCOUNT_DEACTIVATED" });
    expect(await stateIn()).toBe("deactivated");
    expect((await call("POST", `/api/users/${id}/resend`, boss)).json()).toEqual({ error: "ACCOUNT_INACTIVE" });
    expect((await call("PATCH", `/api/users/${id}`, boss, { active: true })).statusCode).toBe(204);
    expect((await login(to)).statusCode).toBe(200);
    const actions = await db.select({ action: auditLog.action }).from(auditLog).where(eq(auditLog.entityId, id));
    expect(actions.map((a) => a.action).toSorted()).toEqual(["account_created", "user_deactivated", "user_reactivated"]);
  });

  it("is the admin's to manage, and never reaches an admin's or a showroom's login", async () => {
    const { id, stateIn } = await add("technician");
    for (const who of [admin, tech]) {
      expect((await call("GET", "/api/supervisors", who)).statusCode).toBe(403);
      expect((await call("POST", `/api/users/${id}/resend`, who)).statusCode).toBe(403);
      expect((await call("PATCH", `/api/users/${id}`, who, { active: false })).statusCode).toBe(403);
    }
    expect(await stateIn()).toBe("invited");
    const cid = await company();
    const { id: sid } = await addRoom(cid);
    const [room1] = await db.select({ id: users.id }).from(users).where(eq(users.showroomId, sid));
    const { id: bossId } = (await call("GET", "/api/me", boss)).json();
    for (const other of [bossId, room1.id, randomUUID()]) {
      expect((await call("PATCH", `/api/users/${other}`, boss, { active: false })).json()).toEqual({ error: "NO_ACCOUNT" });
      expect((await call("POST", `/api/users/${other}/resend`, boss)).json()).toEqual({ error: "NO_ACCOUNT" });
    }
  });
});

// before email is connected, src/env.ts gives every new login the same temporary password
const noMail = await buildApp({ ...deps, fixedTempPassword: "123456" });
describe("a showroom's login, before email is connected", () => {
  it("starts with 123456, which must be changed at first sign-in", async () => {
    const to = email("fixed");
    const post = (url: string, body: object) => noMail.inject({ method: "POST", url, cookies: boss, payload: body, headers: { origin: ORIGIN } });
    const id = (await post("/api/customers", { companyName: "No mail yet", address: "", notes: "" })).json().id;
    expect((await post(`/api/customers/${id}/showrooms`, room({ email: to }))).json().invite).toBe("sent");
    const first = await login(to, "123456");
    expect(first.json()).toEqual({ role: "customer", scope: "password_change" });
    expect((await call("GET", "/api/devices", jar(first))).json()).toEqual({ error: "PASSWORD_CHANGE_REQUIRED" });
    expect((await call("POST", "/api/auth/change-password", jar(first), { current: "123456", next: pw })).json()).toEqual({ role: "customer", scope: "full" });
    expect((await login(to, "123456")).statusCode).toBe(401);
    // with email connected (no fixedTempPassword) each login gets its own random one
    const other = email("random");
    await addRoom(await company(), room({ email: other }));
    expect(tempFrom(other)).toMatch(/^[a-zA-Z2-9]{12}$/);
  });
});

describe("a showroom's login", () => {
  it("emails a temporary password; the login must change it, then sees only its own showroom's products", async () => {
    const id = await company();
    const ea = email("a");
    const res = await call("POST", `/api/customers/${id}/showrooms`, boss, room({ email: ea }));
    const a = res.json();
    // the temporary password travels only by email
    expect(res.body).not.toContain(tempFrom(ea));
    expect(sent.at(-1)!.text).toContain(`${ORIGIN}/login`);
    const b = await addRoom(id, room({ name: "Showroom B" }));
    await addDevice(id, a.id, { catalogId: await addEntry({ name: "Window panel" }) });
    const kiosk = await addDevice(id, b.id, { catalogId: await addEntry({ name: "Lobby kiosk" }), warrantyUntil: "2000-01-01" });
    expect((await call("POST", `/api/customers/${id}/showrooms/${a.id}/account`, admin, { email: email("again") })).json()).toEqual({ error: "ACCOUNT_EXISTS" });

    const first = await login(ea, tempFrom(ea));
    expect(first.json()).toEqual({ role: "customer", scope: "password_change" });
    expect((await call("GET", "/api/devices", jar(first))).json()).toEqual({ error: "PASSWORD_CHANGE_REQUIRED" });
    const changed = await call("POST", "/api/auth/change-password", jar(first), { current: tempFrom(ea), next: pw });
    expect(changed.json()).toEqual({ role: "customer", scope: "full" });
    const me = jar(changed);

    const mine = (await call("GET", "/api/devices", me)).json();
    expect(mine).toEqual([expect.objectContaining({ name: "Window panel", inWarranty: false, openTickets: 0, showroom: expect.objectContaining({ name: "Showroom A" }) })]);
    expect((await call("GET", `/api/devices/${mine[0].id}`, me)).json()).toMatchObject({ name: "Window panel", history: [] });
    expect((await call("GET", "/api/me", me)).json()).toMatchObject({ company: "Onboarding test", showroom: "Showroom A" });
    // the company's other showroom, and other companies, are invisible, not forbidden
    expect((await call("GET", `/api/devices/${kiosk.id}`, me)).statusCode).toBe(404);
    const otherId = await company();
    const theirs = await addDevice(otherId, (await addRoom(otherId)).id);
    expect((await call("GET", `/api/devices/${theirs.id}`, me)).statusCode).toBe(404);
    expect((await call("GET", "/api/customers", me)).statusCode).toBe(403);
    expect((await call("GET", `/api/customers/${id}`, admin)).json().showrooms[0].account.state).toBe("active");
  });

  it("resends the invite: the old temporary password stops working; once active there is nothing to resend", async () => {
    const id = await company();
    const to = email("resend");
    const { id: sid } = await addRoom(id, room({ email: to }));
    const old = tempFrom(to);
    expect((await call("POST", `/api/customers/${id}/showrooms/${sid}/account/resend`, admin)).statusCode).toBe(200);
    const fresh = tempFrom(to);
    expect(fresh).not.toBe(old);
    expect((await login(to, old)).statusCode).toBe(401);
    await signedIn(to);
    expect((await call("POST", `/api/customers/${id}/showrooms/${sid}/account/resend`, admin)).json()).toEqual({ error: "ALREADY_ACTIVE" });
  });

  it("deactivates and reactivates the login", async () => {
    const id = await company();
    const to = email("toggle");
    const { id: sid } = await addRoom(id, room({ email: to }));
    const base = `/api/customers/${id}/showrooms/${sid}/account`;
    await signedIn(to);
    const session = jar(await login(to));

    expect((await call("PATCH", base, admin, { active: false })).statusCode).toBe(204);
    expect((await login(to)).statusCode).toBe(403);
    // the refresh token died with it, so the session can't outlive its last access token
    expect((await call("POST", "/api/auth/refresh", session)).statusCode).toBe(401);
    expect((await call("GET", `/api/customers/${id}`, admin)).json().showrooms[0].account.state).toBe("deactivated");
    expect((await call("POST", `${base}/resend`, admin)).json()).toEqual({ error: "ACCOUNT_INACTIVE" });

    await call("PATCH", base, admin, { active: true });
    expect((await login(to)).statusCode).toBe(200);
    // sessions from before stay ended: reactivating doesn't revive a device that was signed in
    expect((await call("POST", "/api/auth/refresh", session)).statusCode).toBe(401);
    const [u] = await db.select({ id: users.id }).from(users).where(eq(users.showroomId, sid));
    const actions = await db.select({ action: auditLog.action }).from(auditLog)
      .where(and(eq(auditLog.entityId, u.id), inArray(auditLog.action, ["account_created", "user_deactivated", "user_reactivated"])));
    expect(actions.map((a) => a.action).toSorted()).toEqual(["account_created", "user_deactivated", "user_reactivated"]);
  });

  it("changes the login's email: a new invite goes there, and the old email, password, sessions and reset link stop working", async () => {
    const id = await company();
    const old = email("old");
    const { id: sid } = await addRoom(id, room({ email: old }));
    const base = `/api/customers/${id}/showrooms/${sid}/account`;
    const session = await signedIn(old);
    await call("POST", "/api/auth/forgot-password", {}, { email: old });
    const token = sent.findLast((m) => m.to === old)!.text.match(/\/reset-password\/([\w-]+)/)![1];

    const taken = email("taken");
    await addRoom(await company(), room({ email: taken }));
    expect((await call("POST", `${base}/email`, admin, { email: old.toUpperCase() })).json()).toEqual({ error: "SAME_EMAIL" });
    expect((await call("POST", `${base}/email`, admin, { email: taken })).json()).toEqual({ error: "EMAIL_TAKEN" });
    expect((await call("POST", `${base}/email`, admin, { email: "not an email" })).statusCode).toBe(400);
    // the email to the new address failed, so nothing changed
    expect((await call("POST", `${base}/email`, admin, { email: email("bounce") })).json()).toEqual({ error: "MAIL_FAILED" });
    expect((await login(old)).statusCode).toBe(200);

    const fresh = email("new");
    expect((await call("POST", `${base}/email`, admin, { email: fresh })).json()).toMatchObject({ state: "invited" });
    expect((await login(old)).json()).toEqual({ error: "EMAIL_NOT_FOUND" });
    expect((await call("POST", "/api/auth/refresh", session)).statusCode).toBe(401);
    expect((await call("POST", "/api/auth/reset-password", {}, { token, password: "taken over by the old address" })).json()).toEqual({ error: "INVALID_TOKEN" });
    expect((await login(fresh, tempFrom(fresh))).json()).toEqual({ role: "customer", scope: "password_change" });
    expect((await call("GET", `/api/customers/${id}`, admin)).json().showrooms[0].account).toMatchObject({ email: fresh, state: "invited" });

    await call("PATCH", base, admin, { active: false });
    expect((await call("POST", `${base}/email`, admin, { email: email("later") })).json()).toEqual({ error: "ACCOUNT_INACTIVE" });
  });

  it("keeps the showroom when the invite email can't be sent, and sends it later", async () => {
    const id = await company();
    const res = await call("POST", `/api/customers/${id}/showrooms`, boss, room({ email: email("bounce") }));
    expect([res.statusCode, res.json().invite]).toEqual([200, "failed"]);
    const sid = res.json().id;
    expect(await db.$count(users, eq(users.showroomId, sid))).toBe(0);
    expect((await call("GET", `/api/customers/${id}`, admin)).json().showrooms[0].account).toBeNull();
    // sending again with an address that works makes the login
    const bounced = await call("POST", `/api/customers/${id}/showrooms/${sid}/account`, admin, { email: email("bounce") });
    expect([bounced.statusCode, bounced.json()]).toEqual([502, { error: "MAIL_FAILED" }]);
    const ok = await call("POST", `/api/customers/${id}/showrooms/${sid}/account`, admin, { email: email("works") });
    expect(ok.json().state).toBe("invited");
  });

  it("refuses an email another login already uses, and then saves no showroom", async () => {
    const shared = email("shared");
    await addRoom(await company(), room({ email: shared }));
    const id = await company();
    const res = await call("POST", `/api/customers/${id}/showrooms`, boss, room({ email: shared.toUpperCase() }));
    expect([res.statusCode, res.json()]).toEqual([409, { error: "EMAIL_TAKEN" }]);
    expect(await db.$count(showrooms, eq(showrooms.customerId, id))).toBe(0);
    const { id: sid } = await addRoom(id);
    await db.delete(users).where(eq(users.showroomId, sid));
    expect((await call("POST", `/api/customers/${id}/showrooms/${sid}/account`, admin, { email: shared })).json()).toEqual({ error: "EMAIL_TAKEN" });
  });
});
