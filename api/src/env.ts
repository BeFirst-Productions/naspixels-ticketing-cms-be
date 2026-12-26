import pg from "pg";
import { createDb } from "@nas/db";
import { buildApp } from "./app.ts";
import { fileURLToPath } from "node:url";
import { mailer } from "./mail.ts";
import { pusher } from "./push.ts";
import { storage } from "./storage.ts";

// pg closes idle connections after 10 s by default, and a new one to Neon costs about a second of handshakes, so keep them 5 minutes.
// The listener stops a connection the server drops while idle from crashing the process; the pool opens a new one when needed.
const pool = (connectionString: string) =>
  new pg.Pool({ connectionString, idleTimeoutMillis: 5 * 60_000, connectionTimeoutMillis: 10_000 }).on("error", (err) => console.error("Idle database connection dropped:", err.message));

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`Set ${k} (see .env.example).`);
  return v;
};

// the app from environment variables: src/server.ts on a long-running host, index.ts on Vercel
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
