// The first-run script on its own empty database, always in memory: rls.test.ts fills the shared one with users.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { verify } from "@node-rs/argon2";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { CATEGORIES } from "../src/categories.ts";
import { complaintCategories, createDb, settings, users } from "../src/index.ts";
import setup from "./setup.ts";

let url = "";
let stop: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  process.env.TEST_DATABASE_URL = "";
  stop = await setup({ provide: (_key: string, value: string) => { url = value; } } as unknown as Parameters<typeof setup>[0]);
});
afterAll(() => stop?.());

// not a sync spawn: the database runs in this process and must keep answering
async function run(...args: string[]) {
  const p = spawn(process.execPath, ["src/first-run.ts", ...args], { env: { ...process.env, DATABASE_URL_MIGRATE: url } });
  let out = "";
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { out += d; });
  const [code] = await once(p, "close");
  return { code, out };
}

it("creates one admin, the settings and the categories, once, and shows the temporary password", async () => {
  expect((await run("not-an-email", "Name")).out).toContain("Usage:");
  const first = await run("owner@example.com", "First Admin");
  expect(first.code, first.out).toBe(0);
  const again = await run("other@example.com", "Second Admin");
  expect([again.code, again.out]).toEqual([1, expect.stringContaining("already has 1 users")]);

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const db = createDb(client);
  const people = await db.select().from(users);
  expect(people).toEqual([expect.objectContaining({ email: "owner@example.com", fullName: "First Admin", role: "admin", mustChangePassword: true, tempPasswordExpiresAt: null })]);
  expect(await verify(people[0].passwordHash, first.out.match(/shown once\): (\S+)/)![1])).toBe(true);
  expect(await db.$count(settings)).toBe(1);
  expect((await db.select().from(complaintCategories)).map((c) => c.name).toSorted()).toEqual(CATEGORIES.toSorted());
  await client.end();
});
