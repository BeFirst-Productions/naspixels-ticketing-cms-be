-- The desk's managed lists: kinds of device and the device list (the Devices page), with no company or showroom.
-- Installed units copy what they are from the list. Runs as the owner, which bypasses RLS.
CREATE TABLE "device_catalog" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind_id" uuid NOT NULL,
	"model" text,
	"pixel_pitch" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "device_kinds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "device_kinds_name_unique" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "catalog_id" uuid;--> statement-breakpoint
ALTER TABLE "device_catalog" ADD CONSTRAINT "device_catalog_kind_id_device_kinds_id_fk" FOREIGN KEY ("kind_id") REFERENCES "public"."device_kinds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_catalog_kind_id_index" ON "device_catalog" USING btree ("kind_id");--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_catalog_id_device_catalog_id_fk" FOREIGN KEY ("catalog_id") REFERENCES "public"."device_catalog"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "devices_catalog_id_index" ON "devices" USING btree ("catalog_id");
--> statement-breakpoint
-- the five kinds that were fixed in code start the list
INSERT INTO "device_kinds" ("name") VALUES ('Indoor LED panel'), ('Outdoor LED screen'), ('COB video wall'), ('Interactive kiosk'), ('Other device');--> statement-breakpoint
-- every unit installed so far gets its entry: one per distinct name, kind, model and pixel pitch
INSERT INTO "device_catalog" ("name", "kind_id", "model", "pixel_pitch")
  SELECT DISTINCT d."name", k."id", d."model", d."pixel_pitch" FROM "devices" d
  JOIN "device_kinds" k ON k."name" = CASE d."category"::text WHEN 'indoor_panel' THEN 'Indoor LED panel' WHEN 'outdoor_screen' THEN 'Outdoor LED screen'
    WHEN 'cob_video_wall' THEN 'COB video wall' WHEN 'kiosk' THEN 'Interactive kiosk' ELSE 'Other device' END;--> statement-breakpoint
UPDATE "devices" d SET "catalog_id" = c."id" FROM "device_catalog" c JOIN "device_kinds" k ON k."id" = c."kind_id"
  WHERE c."name" = d."name" AND c."model" IS NOT DISTINCT FROM d."model" AND c."pixel_pitch" IS NOT DISTINCT FROM d."pixel_pitch"
    AND k."name" = CASE d."category"::text WHEN 'indoor_panel' THEN 'Indoor LED panel' WHEN 'outdoor_screen' THEN 'Outdoor LED screen'
    WHEN 'cob_video_wall' THEN 'COB video wall' WHEN 'kiosk' THEN 'Interactive kiosk' ELSE 'Other device' END;--> statement-breakpoint

-- RLS (see 0002_rls.sql): only the desk keeps and reads these lists; customers and technicians see each unit's own copy
alter table device_kinds enable row level security, force row level security;
--> statement-breakpoint
alter table device_catalog enable row level security, force row level security;
--> statement-breakpoint
grant select, insert, update, delete on device_kinds, device_catalog to app_rw;
--> statement-breakpoint
create policy dk_staff on device_kinds for all to app_rw using (app.is_staff()) with check (app.is_staff());
--> statement-breakpoint
create policy dc_staff on device_catalog for all to app_rw using (app.is_staff()) with check (app.is_staff());
--> statement-breakpoint
-- fault categories are now managed too: one no ticket used can be deleted (a used one answers IN_USE through its foreign key)
grant delete on complaint_categories to app_rw;
