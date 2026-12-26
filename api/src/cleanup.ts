// The daily clean-up (src/server.ts runs it): what nobody can use any more. Runs as app_system.
import { and, eq, isNull, lt } from "drizzle-orm";
import { passwordTokens, sessions, ticketAttachments } from "@nas/db";
import type { Deps } from "./app.ts";

const DAY = 864e5;

export async function cleanup({ sys, storage }: Pick<Deps, "sys" | "storage">) {
  const dayAgo = new Date(Date.now() - DAY);
  // revoked sessions stay until they expire: a reused old token must still be recognised (modules/auth.ts, rotate)
  const s = await sys.delete(sessions).where(lt(sessions.expiresAt, new Date()));
  const t = await sys.delete(passwordTokens).where(lt(passwordTokens.expiresAt, dayAgo));

  // uploads never confirmed; an upload link lives 5 minutes, so after a day the file is abandoned
  const stale = and(isNull(ticketAttachments.confirmedAt), lt(ticketAttachments.createdAt, dayAgo));
  let uploads = 0;
  let failed = 0;
  for (const { id } of await sys.select({ id: ticketAttachments.id }).from(ticketAttachments).where(stale)) {
    try {
      // the row goes only if its file does, so a storage error is tried again the next day
      await sys.transaction(async (tx) => {
        const [gone] = await tx.delete(ticketAttachments).where(and(eq(ticketAttachments.id, id), stale)).returning({ key: ticketAttachments.r2Key });
        if (!gone) return;
        await storage.remove(gone.key);
        uploads++;
      });
    } catch {
      failed++;
    }
  }
  return { sessions: s.rowCount ?? 0, passwordLinks: t.rowCount ?? 0, uploads, failed };
}
