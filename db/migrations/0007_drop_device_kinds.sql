-- There is no "kind of device": a device in the list is its name, model and pixel pitch. 0005 added kinds; this takes them out.
-- The column first (its foreign key and index go with it), then the table (its policy and grants go with it).
ALTER TABLE "device_catalog" DROP COLUMN "kind_id";--> statement-breakpoint
DROP TABLE "device_kinds";
