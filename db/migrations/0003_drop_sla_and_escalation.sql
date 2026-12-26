DROP INDEX "tickets_open_sla_due_at_idx";--> statement-breakpoint
ALTER TABLE "settings" DROP COLUMN "sla_hours";--> statement-breakpoint
ALTER TABLE "tickets" DROP COLUMN "is_escalated";--> statement-breakpoint
ALTER TABLE "tickets" DROP COLUMN "sla_due_at";--> statement-breakpoint
ALTER TABLE "tickets" DROP COLUMN "overdue_notified_at";