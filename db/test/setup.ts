// Gives the tests a migrated database: TEST_DATABASE_URL if set (a throwaway Neon branch, already migrated, connected
// as the owner), otherwise an in-memory Postgres 17 (PGlite) served over the wire protocol, with every migration applied.
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext { dbUrl: string }
}

export default async function setup(project: TestProject) {
  try { process.loadEnvFile("../.env"); } catch {} // shell variables win; no .env is fine
  const given = process.env.TEST_DATABASE_URL;
  if (given) return project.provide("dbUrl", given);

  const pglite = await PGlite.create({ extensions: { citext } });
  const server = new PGLiteSocketServer({ db: pglite, port: 0, host: "127.0.0.1", maxConnections: 10 });
  await server.start();
  const url = `postgres://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable`;
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await migrate(drizzle({ client }), { migrationsFolder: fileURLToPath(new URL("../migrations", import.meta.url)) });
  await client.end();
  project.provide("dbUrl", url);
  return async () => {
    await server.stop();
    await pglite.close();
  };
}
