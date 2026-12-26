// A local Postgres 17 for development without Neon: PGlite, kept in Backend/db/.pglite, on 127.0.0.1:5433.
// It ignores the user and password in the URL and runs everything as a superuser, so withUser()'s role switch is what
// applies RLS here. Point DATABASE_URL, DATABASE_URL_SYSTEM and DATABASE_URL_MIGRATE at it (see .env.example).
// shortcut: PGlite is one session, and its socket server mixes up requests arriving on several connections at once, so
// a page that fires API calls in parallel (the dashboard) can stall here; the tests use one connection. Use Neon for real work.
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const db = await PGlite.create({ dataDir: fileURLToPath(new URL("../.pglite", import.meta.url)), extensions: { citext } });
const server = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 5433, maxConnections: 20 });
await server.start();
console.log("Local Postgres on postgres://postgres:postgres@127.0.0.1:5433/postgres (Ctrl+C to stop)");
process.on("SIGINT", async () => { await server.stop(); await db.close(); process.exit(0); });
