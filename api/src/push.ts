// Web Push: an alert as a notification on a phone or computer, also when the app is closed. Keys: `pnpm push:keys`.
import { sendNotification } from "web-push";

export type PushDevice = { endpoint: string; p256dh: string; auth: string };
// `id`: a notification sent twice (its first answer got lost) replaces itself on the device
export type PushMessage = { id: string; title: string; body: string | null; url: string };
// "gone": the browser dropped the subscription, so it should be forgotten. "busy": the push service is down or out of
// reach for now, so notify.ts tries again after each of `waits` (ms). Anything else throws: trying again won't help.
export type Push = { publicKey: string; waits: number[]; send: (to: PushDevice, m: PushMessage) => Promise<"sent" | "gone" | "busy"> };

// which subscription is this browser's, so signing out can end it
export const PUSH_COOKIE = "nas_push";

// The browser names the address we send to, so only the browsers' own push services are accepted: anything else could
// make this server call an address of someone's choosing.
const SERVICES = [/^fcm\.googleapis\.com$/, /^jmt17\.google\.com$/, /\.push\.apple\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
export function isPushService(endpoint: string) {
  const u = URL.parse(endpoint);
  return !!u && u.protocol === "https:" && !u.port && !u.username && SERVICES.some((s) => s.test(u.hostname));
}

export function pusher(env: NodeJS.ProcessEnv, appUrl: string): Push | undefined {
  const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = env;
  if (!publicKey && !privateKey) return undefined;
  if (!publicKey || !privateKey) throw new Error("Set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (pnpm push:keys), or neither.");
  // who runs this server, for the push services: they take https or mailto only, so not http://localhost
  const subject = appUrl.startsWith("https:") ? appUrl : "mailto:dev@example.com";
  return {
    publicKey,
    // shortcut: the waits live in memory, so a restart drops them (the alert in the app is saved); a queue table if that shows up
    waits: [2_000, 15_000, 60_000],
    async send({ endpoint, p256dh, auth }, m) {
      try {
        // a phone that is off gets it within a day; "high" wakes one that is asleep
        await sendNotification({ endpoint, keys: { p256dh, auth } }, JSON.stringify(m),
          { vapidDetails: { subject, publicKey, privateKey }, TTL: 86_400, urgency: "high", timeout: 10_000 });
        return "sent";
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) return "gone";
        // no status: no answer at all (network, timeout)
        if (!status || status === 429 || status >= 500) return "busy";
        // not the library's error: it carries the device's address
        throw new Error(`the push service answered ${status}`);
      }
    },
  };
}
