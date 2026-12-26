// Devices for any signed-in role. RLS picks the rows: a customer sees their own, a technician those on their tickets.
import { and, asc, desc, eq, notInArray, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { customers, devices, showrooms, tickets, withUser } from "@nas/db";
import { fail, type Deps } from "../app.ts";
import { labelPdf, qrPng } from "../export.ts";
import { isStaff } from "./tickets.ts";

const cols = {
  id: devices.id, name: devices.name, model: devices.model, serialNumber: devices.serialNumber,
  pixelPitch: devices.pixelPitch, size: devices.size, installDate: devices.installDate, warrantyUntil: devices.warrantyUntil,
  inWarranty: sql<boolean>`coalesce(${devices.warrantyUntil} >= current_date, false)`,
  showroom: { id: showrooms.id, name: showrooms.name, address: showrooms.address, city: showrooms.city, emirate: showrooms.emirate },
  // null where RLS hides the customer row; staff always see it
  customer: { id: customers.id, name: customers.companyName },
};

export function deviceRoutes(app: FastifyInstance, { db, appUrl }: Deps) {
  app.get("/devices", (req) => withUser(db, req.user!, (tx) => tx.select({
    ...cols,
    openTickets: tx.$count(tickets, and(eq(tickets.deviceId, devices.id), notInArray(tickets.status, ["resolved", "closed"]))),
  }).from(devices).innerJoin(showrooms, eq(showrooms.id, devices.showroomId)).leftJoin(customers, eq(customers.id, devices.customerId))
    .orderBy(asc(customers.companyName), asc(showrooms.name), asc(devices.name))));

  app.get("/devices/:id", (req) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    return withUser(db, req.user!, async (tx) => {
      const [d] = await tx.select(cols).from(devices).innerJoin(showrooms, eq(showrooms.id, devices.showroomId))
        .leftJoin(customers, eq(customers.id, devices.customerId)).where(eq(devices.id, id));
      if (!d) throw fail(404, "NOT_FOUND");
      const history = await tx.select({ id: tickets.id, ticketNo: tickets.ticketNo, title: tickets.title, status: tickets.status, createdAt: tickets.createdAt })
        .from(tickets).where(eq(tickets.deviceId, id)).orderBy(desc(tickets.createdAt));
      return { ...d, history };
    });
  });

  // the label to stick on the device (staff): its code opens /d/:token, which leads its owner to the report form
  app.get("/devices/:id/qr", async (req, reply) => {
    if (!isStaff(req.user!.role)) throw fail(403, "FORBIDDEN");
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    const { format } = z.object({ format: z.enum(["png", "pdf"]).default("png") }).parse(req.query);
    const [d] = await withUser(db, req.user!, (tx) => tx.select({
      name: devices.name, model: devices.model, serialNumber: devices.serialNumber, qrToken: devices.qrToken,
      customer: customers.companyName, showroom: showrooms.name,
    }).from(devices).innerJoin(showrooms, eq(showrooms.id, devices.showroomId)).innerJoin(customers, eq(customers.id, devices.customerId))
      .where(eq(devices.id, id)));
    if (!d) throw fail(404, "NOT_FOUND");
    const url = `${appUrl}/d/${d.qrToken}`;
    const file = `qr-${d.serialNumber.replace(/[^\w-]+/g, "-")}.${format}`;
    reply.header("content-disposition", `attachment; filename="${file}"`);
    return format === "png" ? reply.type("image/png").send(await qrPng(url)) : reply.type("application/pdf").send(await labelPdf(d, url));
  });

  // a scanned label: the device, if this user may see it (RLS: its showroom's login, staff)
  app.get("/qr/:token", async (req) => {
    const { token } = z.object({ token: z.string().max(64) }).parse(req.params);
    const [d] = await withUser(db, req.user!, (tx) => tx.select({ id: devices.id, customerId: devices.customerId }).from(devices).where(eq(devices.qrToken, token)));
    if (!d) throw fail(404, "NOT_FOUND");
    return d;
  });
}
