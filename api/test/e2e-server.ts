// The API for the browser tests (Frontend/e2e): a fresh in-memory Postgres with every migration and the seed, mail and
// device notifications written to E2E_OUTBOX (one JSON line a message) for the tests to read, files in a temp folder. Never Neon, R2 or SMTP.
// Frontend/playwright.config.ts starts it with E2E_PASSWORD (the seed accounts'), JWT_SECRET, APP_URL and PORT.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createDb } from "@nas/db";
import setup from "../../db/test/setup.ts";
import { buildApp } from "../src/app.ts";
import { storage } from "../src/storage.ts";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set: start this through Playwright (pnpm e2e in Frontend).`);
  return v;
};
const [password, jwtSecret, outbox, appUrl] = ["E2E_PASSWORD", "JWT_SECRET", "E2E_OUTBOX", "APP_URL"].map(need);

// always in memory, even when .env names a Neon test branch
process.env.TEST_DATABASE_URL = "";
let url = "";
await setup({ provide: (_key: string, value: string) => { url = value; } } as unknown as Parameters<typeof setup>[0]);
// not execFileSync: the database runs in this process, so it must keep answering while the seed talks to it
const seed = spawn(process.execPath, ["src/seed.ts"], {
  cwd: fileURLToPath(new URL("../../db", import.meta.url)),
  env: { ...process.env, DATABASE_URL_MIGRATE: url, SEED_PASSWORD: password },
  stdio: "inherit",
});
const [code] = await once(seed, "exit");
if (code !== 0) throw new Error(`The seed failed (exit ${code}).`);

await mkdir(dirname(outbox), { recursive: true });
await writeFile(outbox, "");
// one connection: PGlite is one session, and its socket server mixes up requests that arrive on several at once
const db = createDb(new pg.Pool({ connectionString: url, max: 1 }));
const app = await buildApp({
  db, sys: db, jwtSecret, appUrl,
  mail: (to, subject, text) => appendFile(outbox, `${JSON.stringify({ to, subject, text })}\n`),
  // any valid public key: the tests stand in for the browser's push service, which would need Google's
  push: {
    publicKey: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
    waits: [],
    send: async ({ endpoint }, m) => { await appendFile(outbox, `${JSON.stringify({ to: endpoint, subject: m.title, text: m.url })}\n`); return "sent"; },
  },
  storage: storage({}, { appUrl, secret: jwtSecret, dir: await mkdtemp(join(tmpdir(), "nas-e2e-files-")) }),
});
await app.listen({ host: "127.0.0.1", port: Number(need("PORT")) });
