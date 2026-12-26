-- Settings and the fault categories are the admin's to change; everyone signed in still reads them (set_read, cat_read in 0002_rls.sql).
drop policy set_staff on settings;
--> statement-breakpoint
create policy set_admin on settings for update to app_rw using (app.role() = 'admin') with check (app.role() = 'admin');
--> statement-breakpoint
drop policy cat_staff on complaint_categories;
--> statement-breakpoint
create policy cat_admin on complaint_categories for all to app_rw using (app.role() = 'admin') with check (app.role() = 'admin');
