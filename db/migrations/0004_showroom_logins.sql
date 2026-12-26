-- Logins move from companies to showrooms: a customer login belongs to one showroom and sees only that showroom.
-- The company keeps its name and address; its contact name and phone become its first showroom's on-site contact.
-- Runs as the owner, which bypasses RLS (Neon's owner, or PGlite's superuser in the tests).
ALTER TABLE "users" ADD COLUMN "showroom_id" uuid;--> statement-breakpoint
ALTER TABLE "showrooms" ADD CONSTRAINT "showrooms_id_customerId_unique" UNIQUE("id","customer_id");--> statement-breakpoint
-- a company with a login but no showroom gets one, named after it, so the login keeps working
INSERT INTO "showrooms" ("customer_id", "name", "address")
  SELECT c."id", c."company_name", c."address" FROM "customers" c
  WHERE EXISTS (SELECT 1 FROM "users" u WHERE u."customer_id" = c."id")
    AND NOT EXISTS (SELECT 1 FROM "showrooms" s WHERE s."customer_id" = c."id");--> statement-breakpoint
-- each company login moves to the company's first showroom: the oldest, and by name among those made together
UPDATE "users" u SET "showroom_id" = (
  SELECT s."id" FROM "showrooms" s WHERE s."customer_id" = u."customer_id" ORDER BY s."created_at", s."name", s."id" LIMIT 1)
  WHERE u."role" = 'customer';--> statement-breakpoint
-- the company's contact fills that showroom's on-site contact where it has none
UPDATE "showrooms" s SET "contact_person" = coalesce(s."contact_person", c."contact_name"),
    "contact_phone" = coalesce(s."contact_phone", c."phone")
  FROM "customers" c
  WHERE c."id" = s."customer_id"
    AND s."id" = (SELECT f."id" FROM "showrooms" f WHERE f."customer_id" = c."id" ORDER BY f."created_at", f."name", f."id" LIMIT 1);--> statement-breakpoint
-- a company without a login has its email nowhere else; keep it in the company's notes
UPDATE "customers" c SET "notes" = concat_ws(E'\n', c."notes", 'Email before showroom logins: ' || c."email")
  WHERE NOT EXISTS (SELECT 1 FROM "users" u WHERE u."customer_id" = c."id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_showroom_id_customer_id_showrooms_id_customer_id_fk" FOREIGN KEY ("showroom_id","customer_id") REFERENCES "public"."showrooms"("id","customer_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "users_showroom_id_index" ON "users" USING btree ("showroom_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_showroom_link" CHECK (("users"."role" = 'customer') = ("users"."showroom_id" is not null));--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "contact_name";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "email";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "phone";--> statement-breakpoint

-- RLS (see 0002_rls.sql): withUser() sets app.showroom_id for a customer login, and every customer policy checks it
create function app.sid() returns uuid language sql stable as $$ select nullif(current_setting('app.showroom_id', true), '')::uuid $$;
--> statement-breakpoint
grant select (showroom_id) on users to app_rw;
--> statement-breakpoint
drop policy t_cust_read on tickets;
--> statement-breakpoint
create policy t_cust_read on tickets for select to app_rw
  using (app.role() = 'customer' and customer_id = app.cid() and showroom_id = app.sid());
--> statement-breakpoint
drop policy t_cust_insert on tickets;
--> statement-breakpoint
-- the device must be in the login's own showroom, and nobody is assigned yet
create policy t_cust_insert on tickets for insert to app_rw with check (
  app.role() = 'customer' and customer_id = app.cid() and showroom_id = app.sid() and created_by = app.uid()
  and status = 'new' and assigned_technician_id is null
  and exists (select 1 from devices d
              where d.id = tickets.device_id and d.showroom_id = app.sid() and d.customer_id = app.cid()));
--> statement-breakpoint
drop policy t_cust_update on tickets;
--> statement-breakpoint
create policy t_cust_update on tickets for update to app_rw
  using (app.role() = 'customer' and customer_id = app.cid() and showroom_id = app.sid())
  with check (customer_id = app.cid() and showroom_id = app.sid());
--> statement-breakpoint
drop policy s_cust on showrooms;
--> statement-breakpoint
create policy s_cust on showrooms for select to app_rw using (app.role() = 'customer' and id = app.sid() and customer_id = app.cid());
--> statement-breakpoint
drop policy d_cust on devices;
--> statement-breakpoint
create policy d_cust on devices for select to app_rw
  using (app.role() = 'customer' and showroom_id = app.sid() and customer_id = app.cid());
