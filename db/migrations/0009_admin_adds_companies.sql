-- Only an admin adds a company or a showroom; supervisors still read and edit them.
-- Restrictive, so they narrow c_staff and s_staff (0002_rls.sql).
create policy c_admin_insert on customers as restrictive for insert to app_rw with check (app.role() = 'admin');
--> statement-breakpoint
create policy s_admin_insert on showrooms as restrictive for insert to app_rw with check (app.role() = 'admin');
