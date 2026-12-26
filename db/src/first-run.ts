// Prepares an empty, migrated database for real use: one admin, the settings row and the complaint categories. No sample data.
// In Backend: DATABASE_URL_MIGRATE=<owner url> pnpm db:first-run admin@company.com "Full Name"
// The temporary password is made here and shown once; it must be changed at first sign-in.
import { randomBytes } from "node:crypto";
import { hash } from "@node-rs/argon2";
import pg from "pg";
import { CATEGORIES } from "./categories.ts";
import { createDb } from "./index.ts";
import * as s from "./schema.ts";

try { process.loadEnvFile("../.env"); } catch {}

const url = process.env.DATABASE_URL_MIGRATE;
const [email, fullName] = process.argv.slice(2).map((v) => v.trim());
if (!url) throw new Error("DATABASE_URL_MIGRATE is not set (see .env.example).");
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email ?? "") || !fullName) throw new Error('Usage: pnpm db:first-run admin@company.com "Full Name"');

const { hostname, pathname } = new URL(url);
console.log(`Database: ${hostname}${pathname}`);

const client = new pg.Client({ connectionString: url });
await client.connect();
const db = createDb(client);
try {
  const password = randomBytes(12).toString("base64url");
  await db.transaction(async (tx) => {
    const users = await tx.$count(s.users);
    if (users) throw new Error(`The database already has ${users} users. This runs only on a new one.`);
    await tx.insert(s.settings).values({}).onConflictDoNothing();
    await tx.insert(s.complaintCategories).values(CATEGORIES.map((name) => ({ name }))).onConflictDoNothing();
    // no expiry: nobody else could send this person a new invite
    await tx.insert(s.users).values({ email, fullName, role: "admin", passwordHash: await hash(password), mustChangePassword: true });
  });
  console.log(`Admin created: ${email}\nTemporary password (shown once): ${password}`);
} finally {
  await client.end();
}
