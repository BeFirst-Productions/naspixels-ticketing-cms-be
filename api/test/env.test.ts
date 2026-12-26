// The app's own connection pool, behind a proxy that can cut its connections the way a network or Neon does.
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { afterAll, beforeAll, expect, inject, it, vi } from "vitest";
import { pool } from "../src/env.ts";

const sockets = new Set<Socket>();
const target = new URL(inject("dbUrl"));
const proxy = createServer((from) => {
  const to = connect(Number(target.port), target.hostname);
  for (const s of [from, to]) s.on("error", () => {});
  from.pipe(to).pipe(from);
  sockets.add(from);
});
const cut = () => { for (const s of sockets) s.resetAndDestroy(); sockets.clear(); };

let db: ReturnType<typeof pool>;
beforeAll(async () => {
  await once(proxy.listen(0, "127.0.0.1"), "listening");
  const url = new URL(target);
  url.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  db = pool(url.href);
});
afterAll(async () => { await db.end(); proxy.close(); });

// an error nobody listens for ends the process; vitest reports it as a failed run
it("a dropped connection fails its own query, not the whole API, and the next query gets a new one", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const client = await db.connect();
  try {
    await client.query("select 1");
    cut(); // in use, between two queries
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    await expect(client.query("select 1")).rejects.toThrow();
  } finally {
    client.release(true); // or closing the pool waits for it forever
  }

  expect((await db.query("select 2 as n")).rows).toEqual([{ n: 2 }]);
  cut(); // idle in the pool
  await vi.waitFor(() => expect(db.totalCount).toBe(0));
  expect((await db.query("select 3 as n")).rows).toEqual([{ n: 3 }]);
  log.mockRestore();
});
