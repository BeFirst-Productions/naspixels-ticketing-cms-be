-- Step 3: database roles, row-level security and the ticket guard (docs/SCAFFOLD.md §4).
-- Error code 42501 (insufficient_privilege) marks every refusal: missing grants, policies and the guard trigger.

-- No passwords here: set them once per branch by hand (SCAFFOLD §4.1). Create app_rw only with SQL, never in the
-- Neon console or with `neon roles create`: those roles join neon_superuser and could SET ROLE past every policy.
do $$ begin
  if not exists (select from pg_roles where rolname = 'app_rw') then create role app_rw login nobypassrls; end if;
  if not exists (select from pg_roles where rolname = 'app_system') then create role app_system login bypassrls; end if;
end $$;
--> statement-breakpoint
-- lets the migration role switch into app_rw: the RLS tests use it, and withUser() sets it even on a misconfigured pool
grant app_rw to current_user;
--> statement-breakpoint

-- Helpers. withUser() sets these per transaction. No SECURITY DEFINER: see SCAFFOLD §4.3.
create function app.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
--> statement-breakpoint
create function app.role() returns text language sql stable as $$ select coalesce(current_setting('app.role', true), '') $$;
--> statement-breakpoint
create function app.cid() returns uuid language sql stable as $$ select nullif(current_setting('app.customer_id', true), '')::uuid $$;
--> statement-breakpoint
create function app.is_staff() returns boolean language sql stable as $$ select app.role() in ('super_admin', 'admin') $$;
--> statement-breakpoint

-- Grants. app_system (login, invites, notifications, cron) gets everything, now and for tables added later.
-- app_rw gets only what each role's screens need; a table added later starts with no access for it.
grant usage on schema public, app to app_rw, app_system;
--> statement-breakpoint
grant usage on sequence ticket_no_seq to app_rw, app_system;
--> statement-breakpoint
grant select, insert, update, delete on all tables in schema public to app_system;
--> statement-breakpoint
alter default privileges in schema public grant select, insert, update, delete on tables to app_system;
--> statement-breakpoint
alter default privileges in schema public grant usage on sequences to app_system;
--> statement-breakpoint
grant select, insert, update on customers, tickets, complaint_categories, technician_visits to app_rw;
--> statement-breakpoint
grant select, insert, update, delete on showrooms, devices to app_rw;
--> statement-breakpoint
-- append-only for app_rw
grant select, insert on ticket_events, audit_log, ticket_attachments to app_rw;
--> statement-breakpoint
grant update (confirmed_at, updated_at) on ticket_attachments to app_rw;
--> statement-breakpoint
grant select, update (read_at, updated_at) on notifications to app_rw;
--> statement-breakpoint
grant select, update on settings to app_rw;
--> statement-breakpoint
-- users: no password_hash, failed_logins or locked_until, so `select *` fails instead of returning hashes.
-- Accounts are created and passwords written by app_system (SCAFFOLD §5.2). sessions, password_tokens: app_system only.
grant select (id, email, role, full_name, phone, customer_id, is_active, must_change_password, temp_password_expires_at,
  last_login_at, created_at, updated_at) on users to app_rw;
--> statement-breakpoint
grant update (email, role, full_name, phone, customer_id, is_active, updated_at) on users to app_rw;
--> statement-breakpoint

-- Every table: RLS on and forced. Tables added later need the same two lines (the test suite checks).
do $$ declare t text; begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table %I enable row level security, force row level security', t);
  end loop;
end $$;
--> statement-breakpoint

-- TICKETS. Rule: no ticket read or update policy may contain a subquery, because the policies on other tables
-- look tickets up (Postgres stops at a cycle in which every policy has a subquery).
create policy t_staff on tickets for all to app_rw using (app.is_staff()) with check (app.is_staff());
--> statement-breakpoint
create policy t_cust_read on tickets for select to app_rw using (app.role() = 'customer' and customer_id = app.cid());
--> statement-breakpoint
-- the device and the showroom must both be the customer's, and nobody is assigned yet
create policy t_cust_insert on tickets for insert to app_rw with check (
  app.role() = 'customer' and customer_id = app.cid() and created_by = app.uid()
  and status = 'new' and assigned_technician_id is null
  and exists (select 1 from devices d
              where d.id = tickets.device_id and d.showroom_id = tickets.showroom_id and d.customer_id = app.cid()));
--> statement-breakpoint
create policy t_cust_update on tickets for update to app_rw
  using (app.role() = 'customer' and customer_id = app.cid()) with check (customer_id = app.cid());
--> statement-breakpoint
create policy t_tech_read on tickets for select to app_rw
  using (app.role() = 'technician' and assigned_technician_id = app.uid());
--> statement-breakpoint
create policy t_tech_update on tickets for update to app_rw
  using (app.role() = 'technician' and assigned_technician_id = app.uid()) with check (assigned_technician_id = app.uid());
--> statement-breakpoint

-- CUSTOMERS, SHOWROOMS, DEVICES: staff manage, customers read their own, technicians read what their jobs point at.
-- The tickets subqueries are themselves filtered by the ticket policies, so a technician only reaches their own jobs.
create policy c_staff on customers for all to app_rw using (app.is_staff()) with check (app.is_staff());
--> statement-breakpoint
create policy c_cust on customers for select to app_rw using (app.role() = 'customer' and id = app.cid());
--> statement-breakpoint
create policy c_tech on customers for select to app_rw
  using (app.role() = 'technician' and exists (select 1 from tickets t where t.customer_id = customers.id));
--> statement-breakpoint
create policy s_staff on showrooms for all to app_rw using (app.is_staff()) with check (app.is_staff());
--> statement-breakpoint
create policy s_cust on showrooms for select to app_rw using (app.role() = 'customer' and customer_id = app.cid());
--> statement-breakpoint
create policy s_tech on showrooms for select to app_rw
  using (app.role() = 'technician' and exists (select 1 from tickets t where t.showroom_id = showrooms.id));
--> statement-breakpoint
create policy d_staff on devices for all to app_rw using (app.is_staff()) with check (app.is_staff());
--> statement-breakpoint
create policy d_cust on devices for select to app_rw using (app.role() = 'customer' and customer_id = app.cid());
--> statement-breakpoint
create policy d_tech on devices for select to app_rw
  using (app.role() = 'technician' and exists (select 1 from tickets t where t.device_id = devices.id));
--> statement-breakpoint

-- CATEGORIES, SETTINGS: everyone signed in reads, staff write
create policy cat_read on complaint_categories for select to app_rw using (app.uid() is not null);
--> statement-breakpoint
create policy cat_staff on complaint_categories for all to app_rw using (app.is_staff()) with check (app.is_staff());
--> statement-breakpoint
create policy set_read on settings for select to app_rw using (app.uid() is not null);
--> statement-breakpoint
create policy set_staff on settings for update to app_rw using (app.is_staff()) with check (app.is_staff());
--> statement-breakpoint

-- CHILD TABLES see what the parent ticket's policies let the caller see
create policy ev_read on ticket_events for select to app_rw using (
  exists (select 1 from tickets t where t.id = ticket_events.ticket_id) and (app.role() <> 'customer' or not is_internal));
--> statement-breakpoint
create policy ev_insert on ticket_events for insert to app_rw with check (
  actor_id = app.uid() and (app.role() <> 'customer' or not is_internal)
  and exists (select 1 from tickets t where t.id = ticket_events.ticket_id));
--> statement-breakpoint
create policy att_read on ticket_attachments for select to app_rw
  using (exists (select 1 from tickets t where t.id = ticket_attachments.ticket_id));
--> statement-breakpoint
-- customers upload complaint photos, technicians before/after (SCAFFOLD §7)
create policy att_insert on ticket_attachments for insert to app_rw with check (
  uploaded_by = app.uid() and exists (select 1 from tickets t where t.id = ticket_attachments.ticket_id)
  and case app.role() when 'customer' then kind = 'complaint' when 'technician' then kind in ('before', 'after') else true end);
--> statement-breakpoint
create policy att_confirm on ticket_attachments for update to app_rw
  using (uploaded_by = app.uid()) with check (uploaded_by = app.uid());
--> statement-breakpoint
create policy v_read on technician_visits for select to app_rw
  using (exists (select 1 from tickets t where t.id = technician_visits.ticket_id));
--> statement-breakpoint
create policy v_write on technician_visits for all to app_rw
  using (app.is_staff() or (app.role() = 'technician' and technician_id = app.uid()))
  with check ((app.is_staff() or (app.role() = 'technician' and technician_id = app.uid()))
              and exists (select 1 from tickets t where t.id = technician_visits.ticket_id));
--> statement-breakpoint

-- AUDIT LOG: append-only, super admins read
create policy a_read on audit_log for select to app_rw using (app.role() = 'super_admin');
--> statement-breakpoint
create policy a_insert on audit_log for insert to app_rw with check (actor_id = app.uid());
--> statement-breakpoint

-- USERS: yourself, staff see everyone, customers see the technicians on their tickets.
-- Admins edit technicians and customers only; super admins edit anyone.
create policy u_self on users for select to app_rw using (id = app.uid());
--> statement-breakpoint
create policy u_staff on users for select to app_rw using (app.is_staff());
--> statement-breakpoint
create policy u_cust_sees_tech on users for select to app_rw using (
  app.role() = 'customer' and role = 'technician'
  and exists (select 1 from tickets t where t.assigned_technician_id = users.id));
--> statement-breakpoint
create policy u_admin_write on users for update to app_rw
  using (app.role() = 'super_admin' or (app.role() = 'admin' and role in ('technician', 'customer')))
  with check (app.role() = 'super_admin' or (app.role() = 'admin' and role in ('technician', 'customer')));
--> statement-breakpoint

-- NOTIFICATIONS: your own; rows for other people are written by app_system (SCAFFOLD §8)
create policy n_own on notifications for all to app_rw using (user_id = app.uid()) with check (user_id = app.uid());
--> statement-breakpoint

-- GUARD. RLS filters rows, not columns: this freezes every ticket column a technician or customer doesn't own
-- (an allowlist, so new columns are frozen by default) and limits their status changes. Staff and app_system pass.
-- The full transition table (SCAFFOLD §6) lives in the API; this is the backstop.
create function app.tickets_guard() returns trigger language plpgsql as $$
declare
  allowed text[] := case app.role()
    when 'technician' then array['status', 'accepted_at', 'started_at', 'resolved_at', 'resolution_summary', 'updated_at']
    when 'customer' then array['status', 'closed_at', 'reopen_count', 'customer_rating', 'customer_feedback',
                               'closure_confirmed_by', 'updated_at']
  end;
begin
  if allowed is not null and (to_jsonb(new) - allowed) is distinct from (to_jsonb(old) - allowed) then
    raise exception '% cannot change these ticket fields', app.role() using errcode = '42501';
  end if;
  if new.status is distinct from old.status and (
       (app.role() = 'technician' and new.status not in ('accepted', 'in_progress', 'on_hold', 'resolved'))
    or (app.role() = 'customer' and not (
         (old.status = 'resolved' and new.status = 'closed')
      or (old.status in ('resolved', 'closed') and new.status = 'reopened')))) then
    raise exception '% cannot move a ticket from % to %', app.role(), old.status, new.status using errcode = '42501';
  end if;
  return new;
end $$;
--> statement-breakpoint
create trigger tickets_guard before update on tickets for each row execute function app.tickets_guard();
