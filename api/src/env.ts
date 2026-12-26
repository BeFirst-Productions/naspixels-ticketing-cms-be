import pg from "pg";
import { createDb } from "@nas/db";
import { buildApp } from "./app.ts";
import { fileURLToPath } from "node:url";
import { mailer } from "./mail.ts";
import { pusher } from "./push.ts";
import { storage } from "./storage.ts";

// pg closes idle connections after 10 s by default, and a new one to Neon costs about a second of handshakes, so keep them 5 minutes.
// A connection the server drops must not crash the process: pg-pool only listens for errors while a connection is idle, so each
// one gets its own listener that also covers it in use. The query fails, and the pool opens a new connection when needed.
export const pool = (connectionString: string) =>
  new pg.Pool({ connectionString, idleTimeoutMillis: 5 * 60_000, connectionTimeoutMillis: 10_000 })
    .on("connect", (client) => client.on("error", (err) => console.error("Database connection dropped:", err.message)))
    .on("error", () => {}); // idle drops arrive here as well, already logged above

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`Set ${k} (see .env.example).`);
  return v;
};

// the app from environment variables (src/server.ts)
export async function appFromEnv() {
  const jwtSecret = need("JWT_SECRET");
  if (jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters.");
  const appUrl = need("APP_URL");
  return buildApp({
    db: createDb(pool(need("DATABASE_URL"))),
    sys: createDb(pool(need("DATABASE_URL_SYSTEM"))),
    jwtSecret,
    appUrl,
    mail: mailer(),
    push: pusher(process.env, appUrl),
    // shortcut: until email is connected (no SMTP_HOST), every new login starts with 123456 and must change it at first sign-in;
    // anyone who knows an invited email can sign in first, so set SMTP_HOST before real customers get logins
    fixedTempPassword: process.env.SMTP_HOST ? undefined : "123456",
    // without R2 keys (development only), files go to Backend/api/.files
    storage: storage(process.env, { appUrl, secret: jwtSecret, dir: fileURLToPath(new URL("../.files", import.meta.url)) }),
    logger: true,
  });
}
