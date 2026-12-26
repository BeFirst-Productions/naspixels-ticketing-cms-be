import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Client, Pool } from "pg";
import * as schema from "./schema.ts";

export * from "./schema.ts";
export { schema };

export const createDb = (client: Pool | Client) => drizzle({ client, schema, casing: "snake_case" });
export type Db = ReturnType<typeof createDb>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// a customer login carries its company and its showroom; staff and technicians carry neither
export type AuthUser = { id: string; role: (typeof schema.role.enumValues)[number]; customerId: string | null; showroomId: string | null };

// Runs fn in a transaction as app_rw with the caller's identity, which every policy in migrations/0002_rls.sql reads.
// `true` keeps each setting transaction-local, so it is safe on Neon's pooled (transaction mode) endpoint.
// Switching role here too means a pool misconfigured with the owner (which bypasses RLS on Neon) still gets policies.
export const withUser = <T>(db: Db | Tx, u: AuthUser, fn: (tx: Tx) => Promise<T>): Promise<T> =>
  db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('role', 'app_rw', true), set_config('app.user_id', ${u.id}, true),
      set_config('app.role', ${u.role}, true), set_config('app.customer_id', ${u.customerId ?? ""}, true),
      set_config('app.showroom_id', ${u.showroomId ?? ""}, true)`);
    return fn(tx);
  });
