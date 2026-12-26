-- The roles are admin, supervisor, technician and customer: super_admin is now admin, and the old admin is now supervisor.
-- Renamed in place and in this order, so every account keeps exactly the rights it had. (What drizzle-kit generates here,
-- a new type and a cast, would hand the old admins the full admin's rights.) Runs as the owner, which bypasses RLS.
ALTER TYPE "public"."role" RENAME VALUE 'admin' TO 'supervisor';--> statement-breakpoint
ALTER TYPE "public"."role" RENAME VALUE 'super_admin' TO 'admin';--> statement-breakpoint

-- RLS (see 0002_rls.sql): these three name a staff role
create or replace function app.is_staff() returns boolean language sql stable as $$ select app.role() in ('admin', 'supervisor') $$;
--> statement-breakpoint
drop policy a_read on audit_log;
--> statement-breakpoint
create policy a_read on audit_log for select to app_rw using (app.role() = 'admin');
--> statement-breakpoint
-- supervisors edit technicians and customers only; admins edit anyone
drop policy u_admin_write on users;
--> statement-breakpoint
create policy u_admin_write on users for update to app_rw
  using (app.role() = 'admin' or (app.role() = 'supervisor' and role in ('technician', 'customer')))
  with check (app.role() = 'admin' or (app.role() = 'supervisor' and role in ('technician', 'customer')));
--> statement-breakpoint

-- the seed's two sample staff logins follow, where a database has them; the supervisor first, to free the admin's address
UPDATE "users" SET "email" = 'supervisor@example.com', "full_name" = 'Supervisor' WHERE "email" = 'admin@example.com' AND "role" = 'supervisor';--> statement-breakpoint
UPDATE "users" SET "email" = 'admin@example.com', "full_name" = 'Admin' WHERE "email" = 'superadmin@example.com' AND "role" = 'admin';
