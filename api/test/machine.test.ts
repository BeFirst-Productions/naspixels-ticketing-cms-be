// The ticket state machine (docs/SCAFFOLD.md §6) against next(), row by row: from every status, what each role may move a
// ticket to. A status added to the enum fails here until the table below says what it allows.
import { describe, expect, it } from "vitest";
import { ticketStatus } from "@nas/db";
import { next } from "../src/modules/tickets.ts";

type Status = (typeof ticketStatus.enumValues)[number];
type Settings = Parameters<typeof next>[2];
const plain: Settings = { closureRequiresAdmin: false, reopenWindowDays: 7, tempPasswordTtlHours: 72 } as Settings;
const DAY = 864e5;
const now = new Date("2026-12-10T08:00:00Z");
// a ticket in a status; a closed one was closed `closedDays` ago
const at = (status: Status, closedDays = 1, confirmed = false) =>
  ({ status, closedAt: status === "closed" ? new Date(now.getTime() - closedDays * DAY) : null, closureConfirmedBy: confirmed ? "someone" : null });

// §6, with closure by the customer and a closed ticket inside the reopen window; a status not listed allows nothing
const TABLE: Record<"staff" | "technician" | "customer", Partial<Record<Status, Status[]>>> = {
  staff: { under_review: ["assigned", "closed"], assigned: ["assigned"], accepted: ["assigned"], reopened: ["assigned"], resolved: ["reopened"], closed: ["reopened"] },
  technician: { assigned: ["accepted"], accepted: ["in_progress"], on_hold: ["in_progress"], in_progress: ["on_hold", "resolved"] },
  customer: { resolved: ["closed", "reopened"], closed: ["reopened"] },
};

describe("the ticket state machine", () => {
  for (const role of ["admin", "supervisor", "technician", "customer"] as const) {
    it(`gives the ${role} exactly the moves of the table`, () => {
      const rows = TABLE[role === "admin" || role === "supervisor" ? "staff" : role];
      for (const s of ticketStatus.enumValues) expect([s, next(at(s), role, plain, now)]).toEqual([s, rows[s] ?? []]);
    });
  }

  it("reopens a closed ticket only inside the window", () => {
    for (const role of ["admin", "customer"] as const) {
      expect(next(at("closed", 6.9), role, plain, now)).toEqual(["reopened"]);
      expect(next(at("closed", 7), role, plain, now)).toEqual([]);
    }
    expect(next(at("closed", 20), "admin", { ...plain, reopenWindowDays: 30 }, now)).toEqual(["reopened"]);
  });

  it("with closure approval on, takes the customer's confirmation once and leaves closing to the desk", () => {
    const approval = { ...plain, closureRequiresAdmin: true };
    expect(next(at("resolved"), "admin", approval, now)).toEqual(["closed", "reopened"]);
    expect(next(at("resolved"), "customer", approval, now)).toEqual(["closed", "reopened"]);
    expect(next(at("resolved", 0, true), "customer", approval, now)).toEqual(["reopened"]);
  });
});
