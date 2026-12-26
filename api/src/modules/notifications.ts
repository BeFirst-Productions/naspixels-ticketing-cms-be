// The bell and the Alerts tab (GET/POST /notifications) and the live stream (GET /events), each for the signed-in user.
import type { ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import { and, count, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { notifications, withUser } from "@nas/db";
import type { Deps } from "../app.ts";
import type { Notifier } from "../notify.ts";

const Read = z.object({ ids: z.array(z.uuid()).min(1).max(100).optional() });

export function notificationRoutes(app: FastifyInstance, { db }: Deps, notify: Notifier) {
  const mine = (id: string) => eq(notifications.userId, id);

  app.get("/notifications", (req) => withUser(db, req.user!, (tx) => tx.select({
    id: notifications.id, ticketId: notifications.ticketId, type: notifications.type, title: notifications.title,
    body: notifications.body, at: notifications.createdAt, readAt: notifications.readAt,
  }).from(notifications).where(mine(req.user!.id)).orderBy(desc(notifications.createdAt)).limit(50)));

  app.get("/notifications/unread", async (req) => {
    const [{ n }] = await withUser(db, req.user!, (tx) => tx.select({ n: count() }).from(notifications)
      .where(and(mine(req.user!.id), isNull(notifications.readAt))));
    return { count: n };
  });

  // no ids: all of them (opening the Alerts tab)
  app.post("/notifications/read", async (req, reply) => {
    const { ids } = Read.parse(req.body ?? {});
    await withUser(db, req.user!, (tx) => tx.update(notifications).set({ readAt: new Date() })
      .where(and(mine(req.user!.id), isNull(notifications.readAt), ids ? inArray(notifications.id, ids) : undefined)));
    return reply.code(204).send();
  });

  // Server-sent events: "reload ticket X" and "a new alert", never the content itself, which the reload reads under RLS.
  // The stream ends after 4 minutes and the browser reconnects, so an expired session stops getting nudges, and a host
  // that cuts functions at 5 minutes (Vercel) never cuts it mid-message.
  const streams = new Set<ServerResponse>();
  app.addHook("preClose", async () => { for (const res of streams) res.end(); });
  app.get("/events", (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    streams.add(res);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
    res.write("retry: 3000\n\n");
    const off = notify.subscribe(req.user!.id, (m) => res.write(`data: ${JSON.stringify(m)}\n\n`));
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    const end = setTimeout(() => res.end(), 4 * 60_000);
    res.on("close", () => { streams.delete(res); off(); clearInterval(ping); clearTimeout(end); });
  });
}
