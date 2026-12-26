-- The kind of device now lives in the desk's list (0005): each unit reaches it through its device list entry.
ALTER TABLE "devices" DROP COLUMN "category";--> statement-breakpoint
DROP TYPE "public"."device_category";