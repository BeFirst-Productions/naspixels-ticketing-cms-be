// Customer onboarding (docs/SCAFFOLD.md §5): companies, their showrooms and devices, each showroom's sign-in login, and the desk's device list.
// Records go through withUser, so RLS decides. A login touches passwords and sessions, so it runs as app_system,
// which RLS can't stop: the staff check below, and the showroom lookup through RLS, are what guard it.
import { randomBytes, randomInt } from "node:crypto";
import { hash } from "@node-rs/argon2";
import { and, asc, eq, isNull, type SQL } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { auditLog, complaintCategories, customers, deviceCatalog, devices, passwordTokens, pushSubscriptions, sessions, settings, showrooms, tickets, users, withUser, type Db, type Tx } from "@nas/db";
import { fail, type Deps } from "../app.ts";
import { adminOnly, isStaff } from "./tickets.ts";

// "" from an empty form field means no value; on PATCH a missing key means unchanged
const text = (max = 200) => z.string().trim().max(max).transform((v) => v || null).nullish();
const day = z.union([z.literal(""), z.iso.date()]).transform((v) => v || null).nullish();
// a link someone will open later (the technician's map link), so only http and https
const link = z.union([z.literal(""), z.url({ protocol: /^https?$/, error: "Paste a link that starts with https://." })]).transform((v) => v || null).nullish();

// the company is a name and an address; its people, phones and emails belong to its showrooms
const Company = z.object({
  companyName: z.string().trim().min(1, "Enter the company name.").max(200),
  address: text(500),
  notes: text(2000),
});
const Showroom = z.object({
  name: z.string().trim().min(1, "Name the showroom.").max(200),
  address: text(500), city: text(100), emirate: text(100), mapUrl: link, contactPerson: text(), contactPhone: text(40),
});
// the showroom's login email: its invite goes here
const Login = z.object({ email: z.email("Enter an email like name@company.ae.").max(254) });
// an entry in the desk's device list (the Devices page)
const CatalogItem = z.object({
  name: z.string().trim().min(1, "Name the device.").max(200),
  model: text(100), pixelPitch: text(40),
});
// a fault category: a name, unique in its list
const Named = z.object({ name: z.string().trim().min(1, "Enter a name.").max(100) });
// an installed unit: what it is comes from the device list; the serial, size and dates are its own
const Device = z.object({
  showroomId: z.uuid("Choose the showroom."),
  catalogId: z.uuid("Choose the device."),
  serialNumber: z.string().trim().min(1, "Enter the serial number.").max(100),
  size: text(40), installDate: day, warrantyUntil: day, notes: text(2000),
});
const Params = z.object({ id: z.uuid(), sid: z.uuid().optional(), did: z.uuid().optional() });

const qrToken = () => randomBytes(16).toString("base64url");

// readable on paper and over the phone: no 0/O, 1/l/I
const CHARS = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
const tempPassword = () => Array.from({ length: 12 }, () => CHARS[randomInt(CHARS.length)]).join("");
const dubai = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Dubai" });

type Account = { email: string; isActive: boolean; mustChangePassword: boolean; tempPasswordExpiresAt: Date | null; lastLoginAt: Date | null };
const state = (u: Account) =>
  !u.isActive ? "deactivated" : !u.mustChangePassword ? "active" : u.tempPasswordExpiresAt && u.tempPasswordExpiresAt < new Date() ? "expired" : "invited";
export const accountCols = {
  email: users.email, isActive: users.isActive, mustChangePassword: users.mustChangePassword,
  tempPasswordExpiresAt: users.tempPasswordExpiresAt, lastLoginAt: users.lastLoginAt,
};
// what the desk sees of a login
export const account = (u: Account) => ({ email: u.email, state: state(u), expiresAt: u.tempPasswordExpiresAt, lastLoginAt: u.lastLoginAt });

// a new login's temporary password: it goes out by email only and is never returned to the browser. `send` belongs inside
// the transaction, so a failed email undoes the login change and the admin can try again
export const inviter = (app: FastifyInstance, { appUrl, mail, fixedTempPassword }: Deps) => async (tx: Db | Tx, to: string, intro: string) => {
  const [s] = await tx.select({ hours: settings.tempPasswordTtlHours }).from(settings);
  const temp = fixedTempPassword ?? tempPassword();
  const expiresAt = new Date(Date.now() + (s?.hours ?? 72) * 3600_000);
  const send = () => mail(to, "Your NAS Pixels service portal login", [
    intro,
    "", `Sign in: ${appUrl}/login`, `Email: ${to}`, `Temporary password: ${temp}`, "",
    `The temporary password works until ${dubai.format(expiresAt)} (UAE time). When you sign in, you'll choose a password only you know.`,
  ].join("\n")).catch((err) => { app.log.error(err); throw fail(502, "MAIL_FAILED"); });
  return { passwordHash: await hash(temp), expiresAt, send };
};

const signOutEverywhere = async (tx: Tx, userId: string) => {
  await tx.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
  await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
};

// a new temporary password for the login `where` finds; the old one, and any session it opened, stop working
export async function resendInvite(tx: Tx, where: SQL | undefined, invite: (u: { email: string; role: string }) => ReturnType<ReturnType<typeof inviter>>) {
  const [u] = await tx.select({ id: users.id, role: users.role, email: users.email, isActive: users.isActive, mustChangePassword: users.mustChangePassword })
    .from(users).where(where);
  if (!u) throw fail(404, "NO_ACCOUNT");
  if (!u.isActive) throw fail(409, "ACCOUNT_INACTIVE");
  // they chose their own password already; resending would replace it, so they use Forgot password instead
  if (!u.mustChangePassword) throw fail(409, "ALREADY_ACTIVE");
  const { passwordHash, expiresAt, send } = await invite(u);
  await tx.update(users).set({ passwordHash, tempPasswordExpiresAt: expiresAt, failedLogins: 0, lockedUntil: null }).where(eq(users.id, u.id));
  await signOutEverywhere(tx, u.id);
  return { id: u.id, expiresAt, send };
}

// turns the login `where` finds off or on; off also signs it out everywhere
export async function setActive(tx: Tx, where: SQL | undefined, active: boolean) {
  const [u] = await tx.update(users).set({ isActive: active }).where(where).returning({ id: users.id });
  if (!u) throw fail(404, "NO_ACCOUNT");
  // shortcut: an access token already issued keeps working until it expires (15 min); a denylist would end it at once
  if (!active) await signOutEverywhere(tx, u.id);
  return u.id;
}

export function customerRoutes(app: FastifyInstance, deps: Deps) {
  const { db, sys } = deps;
  app.addHook("preHandler", async (req, reply) => {
    if (!isStaff(req.user!.role)) return reply.code(403).send({ error: "FORBIDDEN" });
  });
  const rls = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>) => withUser(db, req.user!, fn);

  const inviteTo = inviter(app, deps);
  const invite = (tx: Db | Tx, to: string, room: { name: string; company: string }) =>
    inviteTo(tx, to, `NAS Pixels set up a service portal login for ${room.name}, ${room.company}. Use it to see the showroom's LED products and report issues.`);

  // the admin must be able to see the showroom before anything happens to its login
  async function showroomFor(req: FastifyRequest, id: string, sid: string) {
    const [s] = await rls(req, (tx) => tx.select({ name: showrooms.name, contactPerson: showrooms.contactPerson, company: customers.companyName })
      .from(showrooms).innerJoin(customers, eq(customers.id, showrooms.customerId)).where(and(eq(showrooms.id, sid), eq(showrooms.customerId, id))));
    if (!s) throw fail(404, "NOT_FOUND");
    return s;
  }
  const audit = (tx: Tx, actorId: string, action: string, userId: string, customerId: string, showroomId: string) =>
    tx.insert(auditLog).values({ actorId, action, entity: "user", entityId: userId, meta: { customerId, showroomId } });

  // one login per showroom; a used email answers 409 EMAIL_TAKEN through the unique constraint
  const createLogin = (req: FastifyRequest, id: string, sid: string, email: string, room: Awaited<ReturnType<typeof showroomFor>>) =>
    sys.transaction(async (tx) => {
      if (await tx.$count(users, eq(users.showroomId, sid))) throw fail(409, "ACCOUNT_EXISTS");
      const { passwordHash, expiresAt, send } = await invite(tx, email, room);
      const [u] = await tx.insert(users).values({
        role: "customer", customerId: id, showroomId: sid, email, fullName: room.contactPerson ?? room.name,
        passwordHash, mustChangePassword: true, tempPasswordExpiresAt: expiresAt,
      }).returning({ id: users.id });
      await audit(tx, req.user!.id, "account_created", u.id, id, sid);
      await send();
      return { state: "invited" as const, expiresAt };
    });

  // ── customers ──
  app.get("/customers", (req) => rls(req, (tx) => tx.select({
    id: customers.id, companyName: customers.companyName, address: customers.address,
    showrooms: db.$count(showrooms, eq(showrooms.customerId, customers.id)),
    devices: db.$count(devices, eq(devices.customerId, customers.id)),
    logins: db.$count(users, and(eq(users.customerId, customers.id), eq(users.role, "customer"))),
  }).from(customers).orderBy(asc(customers.companyName))));

  // just the company: its showrooms, each with its login, are added on its page.
  // Admins only: RLS refuses a supervisor (migrations/0009), and the error handler answers 403
  app.post("/customers", (req) => {
    const company = Company.parse(req.body);
    return rls(req, async (tx) => (await tx.insert(customers).values(company).returning({ id: customers.id }))[0]);
  });

  app.get("/customers/:id", (req) => {
    const { id } = Params.parse(req.params);
    return rls(req, async (tx) => {
      const [c] = await tx.select().from(customers).where(eq(customers.id, id));
      if (!c) throw fail(404, "NOT_FOUND");
      const rooms = await tx.select().from(showrooms).where(eq(showrooms.customerId, id)).orderBy(asc(showrooms.name));
      const items = await tx.select().from(devices).where(eq(devices.customerId, id)).orderBy(asc(devices.name));
      const logins = await tx.select({ showroomId: users.showroomId, ...accountCols }).from(users).where(and(eq(users.customerId, id), eq(users.role, "customer")));
      const acc = new Map(logins.map((u) => [u.showroomId!, account(u)]));
      return { ...c, showrooms: rooms.map((s) => ({ ...s, account: acc.get(s.id) ?? null })), devices: items };
    });
  });

  app.patch("/customers/:id", (req) => {
    const { id } = Params.parse(req.params);
    const patch = Company.partial().parse(req.body);
    return rls(req, async (tx) => {
      const [c] = await tx.update(customers).set(patch).where(eq(customers.id, id)).returning({ id: customers.id });
      if (!c) throw fail(404, "NOT_FOUND");
      return c;
    });
  });

  // ── showrooms ──
  // adding one is for admins only, like a company (RLS, migrations/0009)
  // the showroom and its login together: the invite goes out when it's saved. A taken email stops both; a failed
  // email keeps the showroom without a login ({ invite: "failed" }), and its panel offers to send the invite again.
  app.post("/customers/:id/showrooms", async (req) => {
    const { id } = Params.parse(req.params);
    const { email, ...s } = Showroom.extend(Login.shape).parse(req.body);
    if (await sys.$count(users, eq(users.email, email))) throw fail(409, "EMAIL_TAKEN");
    const row = await rls(req, async (tx) => {
      if (!(await tx.$count(customers, eq(customers.id, id)))) throw fail(404, "NOT_FOUND");
      return (await tx.insert(showrooms).values({ ...s, customerId: id }).returning({ id: showrooms.id }))[0];
    });
    try {
      await createLogin(req, id, row.id, email, await showroomFor(req, id, row.id));
      return { ...row, invite: "sent" };
    } catch (err) {
      if ((err as Error).message !== "MAIL_FAILED") throw err;
      return { ...row, invite: "failed" };
    }
  });

  app.patch("/customers/:id/showrooms/:sid", (req) => {
    const { id, sid } = Params.parse(req.params);
    const patch = Showroom.partial().parse(req.body);
    return rls(req, async (tx) => {
      const [row] = await tx.update(showrooms).set(patch).where(and(eq(showrooms.id, sid!), eq(showrooms.customerId, id))).returning({ id: showrooms.id });
      if (!row) throw fail(404, "NOT_FOUND");
      return row;
    });
  });

  // its login goes with it. A showroom with devices or tickets stays: the foreign keys refuse, the error handler
  // answers 409 IN_USE, and the transaction keeps the login too.
  app.delete("/customers/:id/showrooms/:sid", async (req, reply) => {
    const { id, sid } = Params.parse(req.params);
    await showroomFor(req, id, sid!);
    await sys.transaction(async (tx) => {
      const gone = await tx.delete(users).where(and(eq(users.showroomId, sid!), eq(users.role, "customer"))).returning({ id: users.id });
      for (const u of gone) await audit(tx, req.user!.id, "account_deleted", u.id, id, sid!);
      await tx.delete(showrooms).where(and(eq(showrooms.id, sid!), eq(showrooms.customerId, id)));
    });
    return reply.code(204).send();
  });

  // ── devices ──
  // a device's showroom must be this customer's, or an admin could file one customer's screen under another's showroom
  const ownShowroom = async (tx: Tx, customerId: string, showroomId: string) => {
    if (!(await tx.$count(showrooms, and(eq(showrooms.id, showroomId), eq(showrooms.customerId, customerId))))) throw fail(400, "UNKNOWN_SHOWROOM");
  };

  // the unit copies what it is from the device list
  const fromCatalog = async (tx: Tx, catalogId: string) => {
    const [c] = await tx.select({ name: deviceCatalog.name, model: deviceCatalog.model, pixelPitch: deviceCatalog.pixelPitch })
      .from(deviceCatalog).where(eq(deviceCatalog.id, catalogId));
    if (!c) throw fail(400, "UNKNOWN_DEVICE");
    return c;
  };

  app.post("/customers/:id/devices", (req) => {
    const { id } = Params.parse(req.params);
    const d = Device.parse(req.body);
    return rls(req, async (tx) => {
      await ownShowroom(tx, id, d.showroomId);
      const [row] = await tx.insert(devices).values({ ...d, ...(await fromCatalog(tx, d.catalogId)), customerId: id, qrToken: qrToken() })
        .returning({ id: devices.id });
      return row;
    });
  });

  app.patch("/customers/:id/devices/:did", (req) => {
    const { id, did } = Params.parse(req.params);
    const patch = Device.partial().parse(req.body);
    return rls(req, async (tx) => {
      if (!(await tx.$count(devices, and(eq(devices.id, did!), eq(devices.customerId, id))))) throw fail(404, "NOT_FOUND");
      if (patch.showroomId) await ownShowroom(tx, id, patch.showroomId);
      const what = patch.catalogId ? await fromCatalog(tx, patch.catalogId) : {};
      return (await tx.update(devices).set({ ...patch, ...what }).where(eq(devices.id, did!)).returning({ id: devices.id }))[0];
    });
  });

  // a device with tickets stays (409 IN_USE): its service history must not disappear
  app.delete("/customers/:id/devices/:did", async (req, reply) => {
    const { id, did } = Params.parse(req.params);
    const [row] = await rls(req, (tx) => tx.delete(devices).where(and(eq(devices.id, did!), eq(devices.customerId, id))).returning({ id: devices.id }));
    if (!row) throw fail(404, "NOT_FOUND");
    return reply.code(204).send();
  });

  // ── the device list (the Devices page) ──
  app.get("/catalog", (req) => rls(req, (tx) => tx.select({
    id: deviceCatalog.id, name: deviceCatalog.name, model: deviceCatalog.model, pixelPitch: deviceCatalog.pixelPitch,
    installed: db.$count(devices, eq(devices.catalogId, deviceCatalog.id)),
  }).from(deviceCatalog).orderBy(asc(deviceCatalog.name), asc(deviceCatalog.model))));

  app.post("/catalog", (req) => {
    const item = CatalogItem.parse(req.body);
    return rls(req, async (tx) => (await tx.insert(deviceCatalog).values(item).returning({ id: deviceCatalog.id }))[0]);
  });

  // an edit reaches every unit made from the entry, so the list and the showrooms never disagree
  app.patch("/catalog/:id", (req) => {
    const { id } = Params.parse(req.params);
    const patch = CatalogItem.partial().parse(req.body);
    return rls(req, async (tx) => {
      const [c] = await tx.update(deviceCatalog).set(patch).where(eq(deviceCatalog.id, id)).returning();
      if (!c) throw fail(404, "NOT_FOUND");
      await tx.update(devices).set({ name: c.name, model: c.model, pixelPitch: c.pixelPitch }).where(eq(devices.catalogId, id));
      return { id };
    });
  });

  // an entry installed in any showroom stays: the foreign key answers 409 IN_USE
  app.delete("/catalog/:id", async (req, reply) => {
    const { id } = Params.parse(req.params);
    const [row] = await rls(req, (tx) => tx.delete(deviceCatalog).where(eq(deviceCatalog.id, id)).returning({ id: deviceCatalog.id }));
    if (!row) throw fail(404, "NOT_FOUND");
    return reply.code(204).send();
  });

  // ── fault categories (Settings, so admins only): what a customer picks when reporting a fault; GET /categories gives them the shown ones ──
  app.get("/complaint-categories", adminOnly, (req) => rls(req, (tx) => tx.select({
    id: complaintCategories.id, name: complaintCategories.name, isActive: complaintCategories.isActive, used: db.$count(tickets, eq(tickets.categoryId, complaintCategories.id)),
  }).from(complaintCategories).orderBy(asc(complaintCategories.name))));
  app.post("/complaint-categories", adminOnly, (req) => {
    const c = Named.parse(req.body);
    return rls(req, async (tx) => (await tx.insert(complaintCategories).values(c).returning({ id: complaintCategories.id }))[0]);
  });
  app.patch("/complaint-categories/:id", adminOnly, (req) => {
    const { id } = Params.parse(req.params);
    const c = Named.extend({ isActive: z.boolean() }).partial().parse(req.body);
    return rls(req, async (tx) => {
      const [row] = await tx.update(complaintCategories).set(c).where(eq(complaintCategories.id, id)).returning({ id: complaintCategories.id });
      if (!row) throw fail(404, "NOT_FOUND");
      return row;
    });
  });
  // one a ticket used stays for that ticket's history (409 IN_USE): hide it from the report form instead
  app.delete("/complaint-categories/:id", adminOnly, async (req, reply) => {
    const { id } = Params.parse(req.params);
    const [row] = await rls(req, (tx) => tx.delete(complaintCategories).where(eq(complaintCategories.id, id)).returning({ id: complaintCategories.id }));
    if (!row) throw fail(404, "NOT_FOUND");
    return reply.code(204).send();
  });

  // ── the showroom's login ──
  // for a showroom without one: added before logins were per showroom, or its invite email failed
  app.post("/customers/:id/showrooms/:sid/account", async (req) => {
    const { id, sid } = Params.parse(req.params);
    const { email } = Login.parse(req.body);
    return createLogin(req, id, sid!, email, await showroomFor(req, id, sid!));
  });

  // a new temporary password; the old one, and any session it opened, stop working
  app.post("/customers/:id/showrooms/:sid/account/resend", async (req) => {
    const { id, sid } = Params.parse(req.params);
    const room = await showroomFor(req, id, sid!);
    return sys.transaction(async (tx) => {
      const { id: userId, expiresAt, send } = await resendInvite(tx, and(eq(users.showroomId, sid!), eq(users.role, "customer")), (u) => invite(tx, u.email, room));
      await audit(tx, req.user!.id, "invite_resent", userId, id, sid!);
      await send();
      return { state: "invited", expiresAt };
    });
  });

  // a mistyped email, or a new person at the showroom: the login starts again as an invite to the new address,
  // so the old password, its sessions and any unused reset link stop working
  app.post("/customers/:id/showrooms/:sid/account/email", async (req) => {
    const { id, sid } = Params.parse(req.params);
    const { email } = Login.parse(req.body);
    const room = await showroomFor(req, id, sid!);
    return sys.transaction(async (tx) => {
      const [u] = await tx.select({ id: users.id, email: users.email, isActive: users.isActive })
        .from(users).where(and(eq(users.showroomId, sid!), eq(users.role, "customer")));
      if (!u) throw fail(404, "NO_ACCOUNT");
      if (!u.isActive) throw fail(409, "ACCOUNT_INACTIVE");
      if (u.email.toLowerCase() === email.toLowerCase()) throw fail(409, "SAME_EMAIL");
      const { passwordHash, expiresAt, send } = await invite(tx, email, room);
      // an email in use trips users_email_unique: 409 EMAIL_TAKEN
      await tx.update(users).set({ email, passwordHash, mustChangePassword: true, tempPasswordExpiresAt: expiresAt, failedLogins: 0, lockedUntil: null })
        .where(eq(users.id, u.id));
      await signOutEverywhere(tx, u.id);
      await tx.update(passwordTokens).set({ usedAt: new Date() }).where(and(eq(passwordTokens.userId, u.id), isNull(passwordTokens.usedAt)));
      await audit(tx, req.user!.id, "login_email_changed", u.id, id, sid!);
      await send();
      return { state: "invited", expiresAt };
    });
  });

  app.patch("/customers/:id/showrooms/:sid/account", async (req, reply) => {
    const { id, sid } = Params.parse(req.params);
    const { active } = z.object({ active: z.boolean() }).parse(req.body);
    await showroomFor(req, id, sid!);
    await sys.transaction(async (tx) => {
      const userId = await setActive(tx, and(eq(users.showroomId, sid!), eq(users.role, "customer")), active);
      await audit(tx, req.user!.id, active ? "user_reactivated" : "user_deactivated", userId, id, sid!);
    });
    return reply.code(204).send();
  });
}
