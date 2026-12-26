// What each answer of a push service means (src/push.ts), with web-push itself stood in for.
import { expect, it, vi } from "vitest";
import { pusher } from "../src/push.ts";

const answer = vi.hoisted(() => vi.fn());
vi.mock("web-push", () => ({ sendNotification: answer }));

it("tries again only when that can help", async () => {
  const push = pusher({ VAPID_PUBLIC_KEY: "a", VAPID_PRIVATE_KEY: "b" }, "https://example.com")!;
  const send = () => push.send({ endpoint: "https://fcm.googleapis.com/x", p256dh: "p", auth: "a" }, { id: "1", title: "t", body: null, url: "/" });
  answer.mockResolvedValueOnce({});
  expect(await send()).toBe("sent");
  for (const [status, says] of [[404, "gone"], [410, "gone"], [429, "busy"], [500, "busy"], [503, "busy"], [undefined, "busy"]] as const) {
    answer.mockRejectedValueOnce(Object.assign(new Error("no"), { statusCode: status }));
    expect(await send(), `${status}`).toBe(says);
  }
  for (const status of [400, 403, 413]) {
    answer.mockRejectedValueOnce(Object.assign(new Error("no"), { statusCode: status }));
    await expect(send(), `${status}`).rejects.toThrow(`answered ${status}`);
  }
});
