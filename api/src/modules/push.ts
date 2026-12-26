// The devices that get a person's alerts as notifications (src/push.ts sends them). Written as app_system: a device
// changes hands when someone else signs in on it, and app_rw can't touch another person's row.
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { pushSubscriptions } from "@nas/db";
import { perUser, type Deps } from "../app.ts";
import { isPushService, PUSH_COOKIE } from "../push.ts";

const Endpoint = z.string().max(1000).refine(isPushService, "Not a browser push service.");
const base64url = (bytes: number) => z.string().max(200).refine((v) => Buffer.from(v, "base64url").length === bytes, "Not a valid key.");
const Device = z.object({ endpoint: Endpoint, keys: z.object({ p256dh: base64url(65), auth: base64url(16) }) });

export function pushRoutes(app: FastifyInstance, { sys, push, appUrl }: Deps) {
  // sent back only to /api/auth/logout
  const cookie = { httpOnly: true, secure: appUrl.startsWith("https:"), sameSite: "lax" as const, path: "/api/auth", maxAge: 400 * 86_400 };

  // null: notifications aren't set up on this server, and the app doesn't offer them
  app.get("/push/key", async () => ({ key: push?.publicKey ?? null }));

  app.post("/push/subscribe", perUser("push", 60, "10 minutes"), async (req, reply) => {
    const { endpoint, keys } = Device.parse(req.body);
    const mine = { userId: req.user!.id, ...keys };
    const [d] = await sys.insert(pushSubscriptions).values({ endpoint, ...mine })
      .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { ...mine, updatedAt: new Date() } }).returning({ id: pushSubscriptions.id });
    return reply.setCookie(PUSH_COOKIE, d.id, cookie).code(204).send();
  });

  app.post("/push/unsubscribe", async (req, reply) => {
    const { endpoint } = z.object({ endpoint: Endpoint }).parse(req.body);
    await sys.delete(pushSubscriptions).where(and(eq(pushSubscriptions.endpoint, endpoint), eq(pushSubscriptions.userId, req.user!.id)));
    return reply.clearCookie(PUSH_COOKIE, cookie).code(204).send();
  });
}
