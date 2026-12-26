# NAS Pixels CRM: Build Scaffold

Source: *BEFIRST CRM Proposal for NAS Pixels* (8 Dec 2026). The proposal names MongoDB, Next.js APIs and in-app/email notifications. This build uses Neon Postgres, a Node API and Cloudflare R2 instead; the proposal allows it ("Technology may change based on the final design and scope structure", p.8 and p.10). Postgres gives real row-level security (RLS), which MongoDB does not.

## 0. What we're building (from the proposal + additions)

| Area | Requirement |
|---|---|
| Roles | Admin, Supervisor, Technician, Customer (a company; each of its showrooms has its own login). One site, routes gated by role. Admin and Supervisor share the desk; only an Admin adds companies, showrooms, technicians and supervisors, manages other admins and supervisors, and reads the audit log. |
| Customer onboarding | Admin creates the company (name and address), then adds each showroom with its login email. Saving a showroom emails that login a temporary password; the login must set a new password on first sign-in and sees only its own showroom. LED devices are added under each showroom. |
| Customer portal | List of their products. Product detail with service history and **Report an issue**. Live ticket tracking. |
| Admin desk | Incoming tickets. Validate, set priority, assign or reassign a technician, reopen, review reports. |
| Technician desk | Assigned jobs with full customer, showroom and device details. Accept, start, hold or resolve. Before/after photos. Visit log. |
| Cross-cutting | RLS in Postgres, audit log, notifications (in the app and on devices), reports with Excel/PDF export, QR code per device, satisfaction rating. |
| UX | Responsive desktop layout. On mobile it should look and feel like a native app: installable PWA, bottom tabs, bottom sheets. |
| Stack | Next.js (web), Node + Fastify (API), Neon Postgres + Drizzle, Cloudflare R2, hosted on Hostinger VPS. |

## 1. Architecture

```
                    crm.naspixels.com  (one origin → first-party cookies)
                               │
                          ┌── Nginx ──┐
             /  ──────────┤           ├────────── /api/*
                          └───────────┘
        Next.js 15 (App Router, :3000)        Fastify API (Node 22, :4000)
        UI, route gating, SSR reads    ──▶    Auth, business rules, state machine,
        via /api with cookies                 presigned R2 URLs, SSE, cron jobs
                                                     │
                                  ┌──────────────────┼──────────────────┐
                            Neon Postgres       Cloudflare R2        SMTP (Hostinger
                            (RLS enforced)      (private bucket)     mail / Resend)
```

Security works in three layers:
1. **Next proxy** (`Frontend/proxy.ts`; Next 16 renamed middleware to proxy) hides pages a role shouldn't see. This is for UX only.
2. **API guards** check role, run zod validation and enforce the ticket state machine.
3. **Postgres RLS** is the final wall. Even a buggy query can't return another customer's rows.

## 2. Repository layout (two separate projects, each its own git repository: `Frontend`, and `Backend`, a pnpm workspace of `api` and `db`; each has its own install, lock file and `.env`)

```
nas-pixels-crm/
├─ Frontend/                        # Next.js 16, React 19, Tailwind v4 (no component kit)
│  ├─ app/
│  │  ├─ (auth)/login/  change-password/  forgot-password/  reset-password/[token]/
│  │  ├─ (app)/layout.tsx        # AppShell: sidebar ≥1024px, bottom tabs <768px
│  │  │  ├─ admin/               # admin + supervisor
│  │  │  │  ├─ page.tsx          # dashboard
│  │  │  │  ├─ tickets/ [id]/
│  │  │  │  ├─ customers/ new/ [id]/
│  │  │  │  ├─ devices/ technicians/ reports/ settings/
│  │  │  │  └─ users/            # admin only
│  │  │  ├─ tech/                # technician
│  │  │  │  ├─ jobs/ [id]/  schedule/
│  │  │  ├─ portal/              # customer
│  │  │  │  ├─ products/ [id]/ [id]/report/
│  │  │  │  ├─ tickets/ [id]/
│  │  │  ├─ notifications/  profile/
│  │  ├─ d/[qrToken]/page.tsx    # QR entry → report flow
│  │  ├─ manifest.ts             # PWA; the worker is public/sw.js
│  ├─ components/ui/             # house components, see DESIGN.md §5
│  ├─ components/app/            # AppShell, BottomTabs, PageHeader, StatusBadge,
│  │                             # PriorityBadge, TicketStepper, ResponsiveDialog,
│  │                             # DataList (table↔cards), ImageUploader, EmptyState
│  ├─ lib/ api.ts  session.ts  query-client.ts  sse.ts   # api.ts: server components read the API with the user's cookie
│  ├─ e2e/                       # Playwright: the golden paths (playwright.config.ts starts the stack)
│  └─ proxy.ts                   # route gating (was middleware.ts before Next 16)
├─ Backend/
│  ├─ api/                          # Fastify 5, TypeScript, run by Node's type stripping (no build step)
│  │  │                             # so far: src/app.ts (hooks, errors), server.ts, mail.ts, modules/auth.ts, customers.ts, devices.ts
│  │  │                             # test/: the API suites, machine.test.ts, e2e-server.ts (the stack for the browser tests)
│  │  └─ src/
│  │     ├─ server.ts
│  │     ├─ plugins/ auth.ts  db.ts  rbac.ts  rate-limit.ts  error.ts
│  │     ├─ modules/ auth/ users/ customers/ showrooms/ devices/ tickets/
│  │     │           attachments/ notifications/ reports/ settings/ qr/
│  │     ├─ services/ mailer.ts  r2.ts  ticket-machine.ts  events-bus.ts
│  │     └─ jobs/ temp-password-expiry.ts  db-backup.ts
│  ├─ docs/ DESIGN.md  SCAFFOLD.md  RLS.md
│  └─ db/          # Drizzle schema, migrations, rls/*.sql, seed.ts, test helpers
├─ packages/      # planned, not created yet
│  ├─ shared/      # zod schemas, enums, ticket state machine, permission map
│  ├─ emails/      # react-email templates
│  └─ config/      # tsconfig, eslint, prettier
└─ infra/ nginx.conf  ecosystem.config.cjs (pm2)  deploy.yml (GitHub Actions)
```

Key libraries:
- **API:** fastify, @fastify/cookie, @fastify/rate-limit, @fastify/helmet, jose, @node-rs/argon2, drizzle-orm, pg, zod, @aws-sdk/client-s3, @aws-sdk/s3-request-presigner, nodemailer, node-cron, exceljs, pdfmake, qrcode.
- **Web:** @tanstack/react-query, react-hook-form, zod, lucide-react, sonner (toasts), browser-image-compression, date-fns (no @serwist/next: the worker is 40 lines of `public/sw.js`).

## 3. Database schema (Neon Postgres + Drizzle)

**Enums**
- `role`: admin, supervisor, technician, customer (migrations/0008 renamed super_admin to admin and the old admin to supervisor)
- `ticket_status`: new, under_review, assigned, accepted, in_progress, on_hold, resolved, closed, reopened
- `priority`: low, medium, high, critical
- `attachment_kind`: complaint, before, after, report
- `visit_mode`: onsite, remote, phone
- `event_type`: status_change, assigned, comment, priority, escalated (history only, no longer written), attachment

**Tables** (all use `id uuid pk default gen_random_uuid()`, plus `created_at` and `updated_at`)

| Table | Key columns |
|---|---|
| `customers` | company_name, address, notes, is_active (people, phones and logins belong to its showrooms) |
| `users` | email citext unique, password_hash, role, full_name, phone, customer_id → customers and showroom_id → showrooms (customer role only, and the showroom must be that customer's: one login per showroom), is_active, must_change_password bool, temp_password_expires_at, failed_logins, locked_until, last_login_at |
| `sessions` | user_id, refresh_token_hash, user_agent, ip, expires_at, revoked_at, replaced_by |
| `password_tokens` | user_id, token_hash, purpose (reset), expires_at, used_at |
| `showrooms` | customer_id, name, address, city, emirate, map_url, contact_person, contact_phone |
| `device_catalog` | name, model, pixel_pitch: the desk's device list (the Devices page), no company or showroom. Staff only (RLS) |
| `devices` | customer_id, showroom_id, catalog_id, name, model, pixel_pitch (copied from its list entry, and updated when the entry is edited), serial_number unique, size, install_date, warranty_until, qr_token unique, notes |
| `complaint_categories` | name unique, is_active (e.g. Display fault, Dead pixels, Power, Controller, Content, Other). The report form shows the active ones |
| `tickets` | ticket_no text unique (`NP-0001`, default `app.next_ticket_no()`), customer_id, showroom_id, device_id, category_id, title, description, priority, status, assigned_technician_id, created_by, validated_at, assigned_at, accepted_at, started_at, resolved_at, closed_at, reopen_count, resolution_summary, customer_rating (1–5), customer_feedback, closure_confirmed_by |
| `ticket_events` | ticket_id, actor_id, type (status_change / assigned / comment / priority / escalated, history only / attachment), from_status, to_status, note, is_internal, meta jsonb. **Append-only.** |
| `ticket_attachments` | ticket_id, kind, r2_key, mime, size_bytes, width, height, uploaded_by, confirmed_at |
| `technician_visits` | ticket_id, technician_id, mode, scheduled_for, arrived_at, completed_at, notes |
| `notifications` | user_id, ticket_id, type, title, body, read_at |
| `audit_log` | actor_id, action (account_created / invite_resent / user_deactivated / settings_changed / …), entity, entity_id, meta jsonb. **Append-only.** Non-ticket actions; ticket actions live in `ticket_events`. |
| `settings` | single row (a `singleton` column, always true and unique): closure_requires_admin bool, reopen_window_days int, temp_password_ttl_hours int (72, not on the Settings page) |

Ticket number:

```sql
create sequence ticket_no_seq;
-- greatest(): plain lpad(…, 4) truncates, so ticket 10000 would become NP-1000 and collide
create function app.next_ticket_no() returns text language sql as $$
  select 'NP-' || lpad(n::text, greatest(4, length(n::text)), '0') from nextval('ticket_no_seq') n $$;
alter table tickets alter column ticket_no set default app.next_ticket_no();
```

Not a generated column: generated columns are NULL inside BEFORE triggers, which would make the guard trigger in §4.5 reject every update.

Add indexes on `tickets(status)`, `tickets(customer_id)`, `tickets(assigned_technician_id)`, `tickets(created_at)`, `devices(customer_id)` and `ticket_events(ticket_id, created_at)`. Also `tickets(device_id)` (the technician device policy looks tickets up by device) and an index on every other foreign key that a list or policy filters by.

In code: `Backend/db/src/schema.ts`. `migrations/0000_bootstrap.sql` (hand-written: citext, the `app` schema, the sequence and `app.next_ticket_no()`) runs before `0001_tables.sql` (generated). Never run `drizzle-kit push`: the schema file doesn't declare the RLS policies, so push would drop them. Change the schema with `pnpm db:generate` and hand-written migrations only.

## 4. Row-level security (the core of "proper RLS")

### 4.1 Database roles

| Role | Used by | RLS |
|---|---|---|
| `neondb_owner` | Migrations only | Owner |
| `app_rw` | Every user request | `NOBYPASSRLS`, so policies always apply |
| `app_system` | Login lookup, password writes, notifications, cron jobs, invite emails | `BYPASSRLS`, used only inside narrowly scoped service functions |

Set `FORCE ROW LEVEL SECURITY` on every table so policies apply even to the owner. (On Neon `neondb_owner` has BYPASSRLS anyway, so FORCE mostly guards against a future owner without it.)

`migrations/0002_rls.sql` creates both roles with plain SQL and no passwords. Set each password once per branch, as the owner:

```sql
alter role app_rw with password '<openssl rand -base64 24>';
alter role app_system with password '<another one>';
```

Never create `app_rw` in the Neon console or with `neon roles create` (without `--access`): those roles join `neon_superuser` and could `SET ROLE` past every policy. The test suite fails if `app_rw` is a member of any role.

`app_rw` never touches secrets: grant it column-level `select`/`update` on `users` that leaves out `password_hash`, `failed_logins`, `locked_until` and `temp_password_expires_at`. Login, change-password and invites read and write those as `app_system`. (RLS filters rows, so without this an admin query with `select *` would return every password hash.) `temp_password_expires_at` is readable, so the admin's "Invite sent · expires in 72h" chip needs no system query, but only `app_system` writes it. `app_rw` cannot insert or delete users at all: accounts are created by `app_system`.

### 4.2 Request identity → Postgres session variables

In code: `withUser(db, user, fn)` in `Backend/db/src/index.ts`. It also runs `set_config('role', 'app_rw', true)` in the same statement, so a pool misconfigured with the owner's URL still gets the policies. The sketch:

```ts
// Backend/api/src/plugins/db.ts
export async function withUser<T>(u: AuthUser, fn: (tx: Tx) => Promise<T>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      select set_config('app.user_id', ${u.id}, true),
             set_config('app.role', ${u.role}, true),
             set_config('app.customer_id', ${u.customerId ?? ''}, true),
             set_config('app.showroom_id', ${u.showroomId ?? ''}, true)`);
    return fn(tx);
  });
}
```

`true` means transaction-local, so the variables are safe with Neon's pooled (PgBouncer, transaction mode) endpoint. Use `pg` with the `-pooler` connection string.

### 4.3 Helper functions

```sql
create schema if not exists app;

create function app.uid()  returns uuid language sql stable as
$$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
create function app.role() returns text language sql stable as
$$ select coalesce(current_setting('app.role', true), '') $$;
create function app.cid()  returns uuid language sql stable as
$$ select nullif(current_setting('app.customer_id', true), '')::uuid $$;
create function app.sid()  returns uuid language sql stable as   -- migrations/0004: a customer login's showroom
$$ select nullif(current_setting('app.showroom_id', true), '')::uuid $$;
create function app.is_staff() returns boolean language sql stable as
$$ select app.role() in ('admin','supervisor') $$;
```

No SECURITY DEFINER helpers. Under FORCE RLS a definer function owned by `neondb_owner` matches no policy and always returns false, so technicians would see no devices. Plain subqueries on `tickets` work instead. Postgres only raises "infinite recursion detected in policy" when a cycle's policies all contain subqueries. **Rule: `tickets` read policies must never contain a subquery.**

### 4.4 Policies

The source of truth is `Backend/db/migrations/0002_rls.sql`, which adds policies for every table, and `0004_showroom_logins.sql`. It differs from the sketch below in these ways:
- A customer login is one showroom's (0004): every customer policy on tickets and devices also checks `showroom_id = app.sid()`, and on showrooms `id = app.sid()`. The login sees its company's name, its own showroom, and nothing of the company's other showrooms.
- A customer's new ticket must also use the device's own showroom and have no technician assigned.
- Technicians see only the showrooms their jobs are at, not all of that customer's showrooms.
- Customers can't add internal notes.
- Customers can upload only `complaint` photos, and technicians only `before`/`after`.
- `u_admin_write` is update only.
- Categories and settings are readable by anyone signed in, and only an admin changes them (0010).
- Notifications: users read their own and mark them read.
- `sessions` and `password_tokens` have no `app_rw` access at all.

Every refusal (missing grant, policy or guard trigger) is error `42501`, so the API can map them all to 403.

```sql
-- TICKETS
alter table tickets enable row level security;
alter table tickets force row level security;

create policy t_staff on tickets for all to app_rw
  using (app.is_staff()) with check (app.is_staff());

create policy t_cust_read on tickets for select to app_rw
  using (app.role() = 'customer' and customer_id = app.cid());

create policy t_cust_insert on tickets for insert to app_rw
  with check (app.role() = 'customer' and customer_id = app.cid()
    and created_by = app.uid() and status = 'new'
    and exists (select 1 from devices d
                where d.id = device_id and d.customer_id = app.cid()));

create policy t_cust_update on tickets for update to app_rw
  using (app.role() = 'customer' and customer_id = app.cid())
  with check (customer_id = app.cid());          -- column limits: see trigger below

create policy t_tech_read on tickets for select to app_rw
  using (app.role() = 'technician' and assigned_technician_id = app.uid());

create policy t_tech_update on tickets for update to app_rw
  using (app.role() = 'technician' and assigned_technician_id = app.uid())
  with check (assigned_technician_id = app.uid());

-- CUSTOMERS / SHOWROOMS / DEVICES (same pattern)
create policy d_staff on devices for all to app_rw using (app.is_staff()) with check (app.is_staff());
create policy d_cust  on devices for select to app_rw using (app.role()='customer' and customer_id = app.cid());
create policy d_tech  on devices for select to app_rw      -- tickets subquery is RLS-filtered to the tech's jobs
  using (app.role()='technician' and exists (select 1 from tickets t where t.device_id = devices.id));
-- customers: id = app.cid() for customers; exists(tickets t where t.customer_id = customers.id) for techs
-- showrooms: customer_id = app.cid() for customers; exists(tickets t where t.customer_id = showrooms.customer_id) for techs

-- CHILD TABLES inherit visibility from the parent ticket.
-- The subquery on tickets is itself RLS-filtered, so this one rule works for all roles.
create policy ev_read on ticket_events for select to app_rw
  using (exists (select 1 from tickets t where t.id = ticket_id)
         and (app.role() <> 'customer' or is_internal = false));
create policy ev_insert on ticket_events for insert to app_rw
  with check (actor_id = app.uid() and exists (select 1 from tickets t where t.id = ticket_id));
-- no UPDATE/DELETE policies on ticket_events → append-only audit log
-- ticket_attachments, technician_visits: same exists(...) pattern

-- AUDIT LOG (append-only, admins read)
create policy a_read   on audit_log for select to app_rw using (app.role() = 'admin');
create policy a_insert on audit_log for insert to app_rw with check (actor_id = app.uid());

-- USERS
create policy u_self  on users for select to app_rw using (id = app.uid());
create policy u_staff on users for select to app_rw using (app.is_staff());
create policy u_admin_write on users for all to app_rw
  using (app.role() = 'admin'
         or (app.role() = 'supervisor' and role in ('technician','customer')))
  with check (app.role() = 'admin'
         or (app.role() = 'supervisor' and role in ('technician','customer')));
create policy u_cust_sees_tech on users for select to app_rw   -- customers see their tech's name
  using (app.role() = 'customer' and role = 'technician'
         and exists (select 1 from tickets t where t.assigned_technician_id = users.id));

-- NOTIFICATIONS (rows for other users are written by app_system, see §8)
create policy n_own on notifications for all to app_rw
  using (user_id = app.uid()) with check (user_id = app.uid());
```

### 4.5 Column guard trigger

RLS filters rows, not columns. This trigger freezes every column a technician or customer doesn't own (an allowlist, so new columns are frozen by default), and limits which status changes they can make.

```sql
create function app.tickets_guard() returns trigger language plpgsql as $$
declare
  -- columns each role may change; staff and app_system (null) are not limited here
  allowed text[] := case app.role()
    when 'technician' then array['status','accepted_at','started_at','resolved_at',
                                 'resolution_summary','updated_at']
    when 'customer'   then array['status','closed_at','reopen_count','customer_rating',
                                 'customer_feedback','closure_confirmed_by','updated_at']
  end;
begin
  if allowed is not null
     and (to_jsonb(new) - allowed) is distinct from (to_jsonb(old) - allowed)
  then raise exception '% cannot modify these fields', app.role(); end if;

  if new.status is distinct from old.status and (
       (app.role() = 'technician'
        and new.status not in ('accepted','in_progress','on_hold','resolved')) or
       (app.role() = 'customer' and not (
          (old.status = 'resolved' and new.status = 'closed') or
          (old.status in ('resolved','closed') and new.status = 'reopened'))))
  then raise exception '% cannot make this status change', app.role(); end if;
  return new;
end $$;

create trigger tickets_guard before update on tickets
  for each row execute function app.tickets_guard();
```

The full transition table (§6), including the reopen window, is enforced in the API. The trigger is the backstop.

### 4.6 RLS test suite (non-negotiable)

Run it with `pnpm db:test` (`Backend/db/test/rls.test.ts`).
- By default the suite starts an in-memory Postgres 17 (PGlite) and applies the migrations, so it needs no network.
- To test a throwaway Neon branch, set `TEST_DATABASE_URL` to that branch's owner URL after migrating it. CI runs PGlite; a Neon run there needs `TEST_DATABASE_URL` as a repository secret (step 13).
- The fixtures live in one transaction that is rolled back, so a run leaves no rows behind. Only `ticket_no_seq` advances.

It seeds two customers, two technicians, a supervisor and an admin. For each role, assert:
- Customer A reading tickets, devices or attachments of B → **0 rows**.
- Customer inserting a ticket for B's device → **error**.
- Technician 1 reading Technician 2's job → **0 rows**.
- Technician changing priority → **error**.
- Customer reading `is_internal` events → **0 rows**.
- Supervisor creating, promoting or editing an admin → **error**.
- `app_rw` selecting `users.password_hash` → **error**.

And the positive side, because a policy that denies everything passes every test above:
- Customer A sees exactly A's devices, showrooms and tickets, and can insert a ticket for A's device.
- Technician 1 sees their assigned ticket plus its device, showroom and customer, and can move it `assigned → accepted`.
- Customer reopens a closed ticket → **ok**. Customer sets priority → **error**.
- Admin sees all tickets.

Also checked:
- Every table has RLS enabled and forced.
- `app_rw` has no BYPASSRLS and belongs to no role.
- Ticket history and the audit log can't be edited.
- A connection with no identity sees no tickets.

Each protection was broken on purpose once, and each break failed at least one test.

## 5. Authentication and the customer onboarding flow

### 5.1 Sessions
- **Access token:** JWT (jose, HS256, 15 min) in cookie `nas_at`. Carries `sub, role, cid, scope`.
- **Refresh token:** opaque 32-byte value in cookie `nas_rt` (30 days, `Path=/api/auth`). Stored as a SHA-256 hash in `sessions`. Rotated on every refresh; if an old token is reused, every session for that user is revoked. The token that was just replaced stays valid for 30 s, so parallel requests and open tabs don't trip reuse detection and log the user out. In that window it returns only a new access token and leaves the refresh cookie alone (the browser already has, or is about to get, the new one). Reuse detection applies only to rotated tokens: a token ended by sign-out or a password change simply fails.
- **Expired access token on page load:** `nas_rt` is only sent to `/api/auth/*`, so the Next proxy can't refresh. It redirects to `GET /api/auth/refresh?next=<path>`, which rotates and 302s back (or to `/login` if the refresh fails). `next` must be a same-origin path (no open redirect). Client fetches do the same with one shared in-flight refresh on 401.
- **Cookies:** `HttpOnly; Secure; SameSite=Lax`. Same origin via Nginx, so no CORS is needed.
- **CSRF:** SameSite plus an `Origin` header check on all mutating requests. A missing `Origin` is refused too, so `APP_URL` must be the exact origin people open (in development `http://localhost:3100`, not `127.0.0.1`).
- **Passwords:** argon2id. Lock the account for 15 min after 5 failed logins (423 `LOCKED`). Rate-limit login to 10 a minute per IP + email, forgot-password to 3 and reset-password to 10 per 15 minutes per IP.
- **Fail closed:** every API route outside `/api/auth` (and `/api/health`) needs a full-scope access token, checked in one `onRequest` hook in `Backend/api/src/app.ts`, so a new route can't forget it.

### 5.2 Admin creates a customer → account → forced password change

```
Admin ▸ Companies ▸ New  (one short form: company name*, company address)
  → Save opens the customer's page. With no showroom yet, the page is the form for the first one.

Customer detail ▸ first showroom form, or [Add showroom] once there is one
  Showroom: name*, address, city/emirate, map link, on-site contact and phone, login email*
  → Save: the showroom, then its login in the same request. A login email already in use (409 EMAIL_TAKEN)
    saves nothing. LED devices are added under each showroom: [Add device] picks one from the Devices list
    ("+ Add new device" first in its dropdown adds to the list on the spot), then its serial number, size and dates.
  The login (app_system, in one transaction; app_system bypasses RLS, so the showroom is first looked up through
       RLS as the signed-in admin or supervisor; only admins add companies, showrooms, technicians and supervisors):
   1. temp = readable 12-char random (no ambiguous chars); until email is connected (no SMTP_HOST), always 123456
      (temporary: anyone who knows an invited email could sign in first, so connect email before real customers get logins)
   2. insert users(role='customer', customer_id, showroom_id, email,
                   password_hash=argon2(temp), must_change_password=true,
                   temp_password_expires_at = now() + settings.temp_password_ttl_hours)
   3. audit_log row "account_created" (actor = admin)
   4. email "Your NAS Pixels service portal login":
      login URL, email, temporary password, expiry time
  If that email fails, the showroom stays without a login ({ invite: "failed" }), its panel shows "No login",
  and its Login sheet sends the invite again (POST /customers/:id/showrooms/:sid/account {email}).
  UI: each showroom's panel shows its login email and chip ("Invite sent", with the expiry); its Login sheet has
      [Resend invite] [Change email] [Deactivate]. Deleting a showroom (only one with no devices or tickets) deletes its login too.
  Change email (POST …/account/email {email}): for a mistyped address or a new person at the showroom. The login starts
      again as an invite to the new address; its old password, sessions and unused reset links stop working.
      Same address: 409 SAME_EMAIL; one in use: 409 EMAIL_TAKEN; a deactivated login: 409 ACCOUNT_INACTIVE.
      (Resend regenerates the temp password; the old one, and any session it opened, stop working.
       Only before the first password change: after that it answers ALREADY_ACTIVE, and the customer uses Forgot password.)
  The email goes out inside the transaction: if it fails (502 MAIL_FAILED), no login is made and the admin tries again.
  Deactivate ends every session; Reactivate does not revive them.

Customer signs in with the temp password
  → API returns session with scope = "password_change"
  → API rejects every route except /auth/change-password and /auth/logout
     with 403 PASSWORD_CHANGE_REQUIRED
  → Next proxy redirects every page to /change-password
  /change-password: new + confirm; ≥10 chars, must differ from temp (strength meter: step 11)
     (no current password here: they just signed in with it; opened from Profile, it asks for the current one)
  → must_change_password=false, revoke other sessions, issue full-scope session
  → redirect to /portal (the customer's home)
Expired temp password → "Your invite expired, ask NAS Pixels to resend it."
```

Technicians, supervisors and admins created by an admin use the same invite and forced-change flow. **Forgot password** emails a single-use reset token (hashed, 30 min).

## 6. Ticket lifecycle (shared state machine)

Put this in `packages/shared/ticket-machine.ts`. The API uses it to validate every transition, and the UI uses it to decide which buttons to show.

| From | To | Who | Requires |
|---|---|---|---|
| — | new | customer (or admin on their behalf) | device, category, description, ≥0 photos |
| new | under_review | admin (automatic when opened: the staff read of `GET /tickets/:id` moves it) | — |
| under_review | assigned | admin | technician, priority |
| under_review | closed | admin | rejection reason (invalid or duplicate) |
| assigned / accepted | assigned | admin | new technician (reassign; logged) |
| assigned | accepted | technician | optional visit date |
| accepted / on_hold | in_progress | technician | — |
| in_progress | on_hold | technician | reason (parts, customer, access) |
| in_progress | resolved | technician | resolution notes, visit mode, ≥1 "after" photo |
| resolved | closed | customer confirms, or admin (if `closure_requires_admin`) | optional rating + feedback |
| resolved / closed (within N days) | reopened | customer or admin | reason |
| reopened | assigned | admin | technician |

**Customer progress meter**

| Status | Progress | Stepper label |
|---|---|---|
| new | 10% | Complaint submitted |
| under_review | 20% | Admin validating |
| assigned / accepted | 40% | Technician assigned (name + visit date shown) |
| in_progress | 60% | Work in progress |
| on_hold | 60% | Work in progress, with a "Paused: waiting for parts" chip |
| resolved | 90% | Resolved (confirm or reopen buttons, before/after photos) |
| closed | 100% | Closed (rating prompt) |
| reopened | 25% | Reopened |

## 7. File storage (Cloudflare R2)

- **Buckets:** `nas-crm-prod` and `nas-crm-dev`, both **private**. CORS allows `PUT` with a `Content-Type` header from the app origin only.
- **Without R2 (development only):** when `R2_BUCKET` is unset, the API keeps files in `Backend/api/.files` and signs its own short-lived URLs (`/api/dev-files/...`), so the browser runs the same flow. Production refuses to start without the R2 variables.
- **Key format:** `tickets/{ticketId}/{kind}/{uuid}.{ext}`
- **Upload flow:**
  1. The client compresses the image (max 1920px, JPEG/WebP ~0.8).
  2. `POST /api/tickets/:id/attachments/presign` with `{kind, mime, size}`. The API checks ticket visibility under RLS and the role-to-kind rule: customer → complaint, technician → before/after.
  3. The API returns a presigned PUT URL (5 min). Allowed types are image/jpeg, png, webp, heic and PDF, up to 10 MB each and 8 per ticket. The signature covers `Content-Type` and `Content-Length`, so R2 refuses (403) any other type or size; without that, R2 takes whatever is sent.
  4. The client PUTs directly to R2.
  5. `POST .../confirm`. The API runs `HeadObject` and checks the object is exactly the size and type declared at presign (otherwise it deletes it: 400 `BAD_FILE`), then sets `confirmed_at` and logs an event. Only the uploader confirms.
- **Viewing:** `GET /api/files/:attachmentId`. The RLS check runs first, then a 302 redirect to a presigned GET URL (10 min).
- **Cleanup:** once a day the API deletes uploads left unconfirmed for 24h, row and object (`Backend/api/src/cleanup.ts`, run by `server.ts`; not on Vercel).
- **Mobile camera:** `<input type="file" accept="image/*" capture="environment" multiple>`.

## 8. Notifications and real-time updates

"Customer" below is the login of the ticket's showroom: a company with several showrooms has one login per showroom.

| Event | Alert (in the app and on their devices) |
|---|---|
| Ticket created | Desk |
| Goes under review | Customer |
| Assigned or reassigned | Technician, customer, desk |
| Job moved to someone else | The technician who lost it (links to their job list) |
| Accepted, started, resumed, on hold, resolved | Customer, desk |
| Visit booked | Customer, desk |
| Closed | Customer, desk, technician (with the rating, if given) |
| Customer confirmed, closure approval on | Desk |
| Reopened | Desk, technician, customer |
| Comment | Customer, desk, technician |
| Internal note | Desk, technician |
| Priority changed after assignment | Desk, technician |
| Rated later | Desk, technician |

**Messages from an admin** (`/admin/notifications`): to everyone, or any mix of groups and people, in the app and on all their devices, each logged in `audit_log` as `message_sent`. A login has one `push_subscriptions` row per device. The sender and deactivated logins get nothing.

"Desk" is every admin and supervisor. The table lives in `Backend/api/src/notify.ts` (`RULES`). Photos and settings changes alert nobody.

- **Who writes them:** the notifier runs as `app_system` after the user's transaction commits. The actor can't read the recipients' user rows (a customer can't see admins), and `n_own` blocks inserting rows for other users.
- **Real-time:** an SSE endpoint `GET /api/events` keeps one stream per user. On a ticket event the API publishes to an in-memory bus. The stream carries only "reload ticket X" and "a new alert"; the web app reloads the page's data (`router.refresh()`) when it shows that ticket or a list, and recounts the unread alerts. A stream ends after 10 minutes and the browser reconnects, renewing an expired session first. A single VPS process is enough. If you scale out later, switch to Postgres LISTEN/NOTIFY over Neon's *direct* (non-pooled) connection.
- **Email:** sign-in only: invites with a temporary password, and password resets (nodemailer + SMTP, plain text). Ticket updates sent no email from 26 Dec 2026 on, at the owner's request; someone who never turns on device notifications sees them only in the app.
- **A person never gets an alert for their own move.** Going under review tells only the customer.
- **On the device (Web Push, 26 Dec 2026):** every alert also goes to the browsers and phones where the person tapped "Turn on notifications" (a banner once, then in Profile), also when the app is closed. The API needs `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (`pnpm push:keys`, one pair per environment); without them the app doesn't offer it. iPhones and iPads need the app on the home screen, and all devices need https (or localhost). Devices are in `push_subscriptions` (app_system only). Signing out, a password change or a deactivated login ends them, and the next person to sign in on a device takes it over. If a push service is down or busy, the API tries again after 2, 15 and 60 seconds, unless the person has signed out on that device; a restart in that minute drops the tries, not the alert in the app. A device that is off gets it within a day. Only the browsers' own push services are accepted as addresses (`Backend/api/src/push.ts`).
- **Optional / not in price:** WhatsApp via an approved API (per the proposal).

## 9. Reports

Each report is an API endpoint with filters (date range, company, showroom, device model, technician, priority) and a matching dashboard card.

- Complaints by month
- Pending by priority
- Tickets by company / showroom
- Tickets by device model
- Technician assigned vs completed
- Average resolution time
- Reopened list
- Company history

Export with `?format=xlsx` (exceljs) or `?format=pdf` (pdfmake, branded header).

Built as `GET /api/reports/:name` (staff only): `summary`, `by-month`, `pending-by-priority`, `by-customer`, `by-model`, `technicians`, `resolution-time`, `reopened`, `customer-history` (needs `customerId`). Filters: `from`, `to` (UAE days the ticket was filed), `customerId`, `showroomId`, `model`, `technicianId`, `priority`. Every report is `{ title, columns, rows }`, so one exporter serves them all. The PDF uses the built-in Helvetica, which has no Arabic: an Arabic company name would need an embedded font. The dashboard reads `summary`, `pending-by-priority`, `by-month`, `by-model`, `technicians` and `GET /tickets?queue=6`.

## 10. Mobile = native-app feel

| Concern | Implementation |
|---|---|
| Installable | `app/manifest.ts` (display `standalone`, the light paper colour, icons 192/512/maskable in `public/icons`, `app/apple-icon.png`, `app/icon.png`). A small hand-written worker, `public/sw.js`, instead of Serwist: pages and `/api` always go to the network (no stale tickets), built `/_next/static` files are kept after first use, and a page with no network opens `public/offline.html`. Registered in production only; a dev build removes one left on the same address. Install: Chrome's own prompt behind an Install button, and on iPhone and iPad a line saying where Add to Home Screen is; a banner on customer and technician screens until dismissed, and always on the profile page. The icons are the text wordmark until the logo file arrives. |
| Layout | `<768px`: top app bar + **bottom tab bar** with 4 tabs for every role. Customer and technician: top bar with links from 768px. Admin: tabs until 1024px, then a 240px dark sidebar. No icon rail. See DESIGN.md §4. |
| Tabs per role | **Customer:** Home · Products · Tickets · Profile. **Technician:** Jobs · Schedule · Profile. **Admin:** Dashboard · Tickets · Companies · More. Alerts is the bell at the top right; while the tabs show, the bell is the top bar's only icon. |
| Dialogs | One `Sheet` on the native `<dialog>`: bottom sheet on mobile, centred from 768px. No vaul. |
| Lists | One `DataList`: table on desktop, tappable cards on mobile. Same data, same filters. |
| Forms | Sticky bottom primary button on mobile, 16px inputs (prevents iOS zoom), native date/time pickers. |
| Feel | `viewport-fit=cover`, safe-area insets, `100dvh`, `touch-action: manipulation`, 44px touch targets, skeleton loaders, optimistic updates, refetch on focus. |
| Quick actions | Customer product detail has a sticky "Report an issue" action bar on phones and a header button on desktop (no FAB). Technician job detail has a sticky action bar (Accept → Start → Resolve). |

## 11. Page inventory

**Customer**
- `/portal`: home. Figures (open tickets, repairs to confirm, closed, products in warranty), the open tickets, and **Open a ticket** as the page's one filled button.
- `/portal/tickets/new`: Open a ticket, step one: pick the screen (same list as products), then its report form; a customer with one screen goes straight to the form.
- `/portal/products`: grouped by showroom. Each card shows device name, model, serial, warranty chip and an open-ticket badge.
- `/portal/products/[id]`: specs, warranty, service history timeline and a **Report an issue** button.
- `/portal/products/[id]/report`: category, description and photos → submit → success screen with the ticket number.
- `/portal/tickets` and `/portal/tickets/[id]`: progress meter, stepper, technician card, public timeline, photos, confirm/reopen, rating.
- `/d/[qrToken]`: from a QR scan. Goes to the report form if the user is signed in and owns the device, otherwise to login first.

**Technician**
- `/tech/jobs`: filter chips (Today · Active · On hold · Done). Each job card shows priority, showroom, device and the next visit.
- `/tech/jobs/[id]`: customer/showroom (tap-to-call, map link), device, complaint and photos, status actions, visit log, before/after uploader, work notes, completion report.
- `/tech/schedule`: list view on mobile, week calendar on desktop.

**Admin / Supervisor**
- `/admin`: the dashboard from proposal p.4 (counters, an attention queue sorted by priority then age, open tickets by priority as one stacked bar, monthly bars, tickets by model, technician workload). No gauges or donuts.
- `/admin/tickets`: inbox with saved views (New, Unassigned, Reopened, Resolved) and bulk assign.
- `/admin/tickets/[id]`: validate, priority, assign/reassign, reject, internal notes, approve closure.
- `/admin/customers`, `/new` (admin only) and `/[id]`: the company form, then each showroom with its login and its devices. Only an admin adds a company or a showroom (0009); a supervisor edits them.
- `/admin/devices`: the desk's device list: name, model, pixel pitch, with no company or showroom. Add, edit (it updates every unit made from it) and delete (only one no showroom has). A showroom's Add device form picks from it; each unit there adds its serial number, size and dates, where it is edited and where its QR label is downloaded (a 100 x 150 mm PDF label, or the code alone as PNG).
- `/admin/technicians`: list and performance. An admin also adds technicians here, resends an invite, and deactivates or reactivates a login.
- `/admin/supervisors`: admin only, a tab only an admin has. The same for supervisors.
- `/admin/reports`: filters and exports.
- `/admin/settings`: admin only, a tab only an admin has. Closure rules and the fault categories behind the report form's dropdown (add, rename, delete one no ticket has, or hide it from the report form instead).
- Not built yet: creating admins, and seeing a user's sessions.
- `/admin/audit`: admin only (`audit_log` + ticket events).

## 12. API surface (Fastify, all under `/api`)

```
POST   /auth/login | /auth/logout | /auth/change-password
GET|POST /auth/refresh            (GET: proxy redirect, ?next=<same-origin path>)
POST   /auth/forgot-password | /auth/reset-password
GET    /me
POST   /users                     (admin: adds a technician or a supervisor and emails the invite)
POST   /users/:id/resend   PATCH /users/:id {active}   (admin: technicians and supervisors only)
GET/POST/PATCH  /customers        POST /customers/:id/showrooms/:sid/account {email}   POST …/account/resend   POST …/account/email {email}
                                  PATCH /customers/:id/showrooms/:sid/account {active}   (deactivate, reactivate)
POST /customers/:id/showrooms|devices   PATCH|DELETE /customers/:id/showrooms/:sid | /devices/:did
                                  (DELETE answers 409 IN_USE while devices or tickets point at it)
GET    /devices  /devices/:id  /devices/:id/history  /devices/:id/qr  GET /qr/:token
GET    /health                    (no session: 200, or 503 when the database is out of reach)
GET    /tickets?view&q&page       (50 a page, with the count of every view)   GET /tickets/queue?limit   (the dashboard)
POST   /tickets                   GET /tickets/:id   GET /categories
POST   /tickets/:id/transition   {to, note?, technicianId?, priority?, visit?}
POST   /tickets/:id/comments {note, internal?}   POST /tickets/:id/rating
POST   /tickets/:id/priority {priority}           (staff)
POST   /tickets/:id/visits {visitAt, mode}        (the technician books a visit on an accepted, started or paused job)
GET    /technicians               (staff: workload, resolved in 30 days, average rating)
GET    /supervisors               (admin)
POST   /tickets/:id/attachments/presign   POST /tickets/:id/attachments/:aid/confirm
GET    /files/:attachmentId
GET    /notifications   GET /notifications/unread   POST /notifications/read {ids?}   GET /events (SSE)
GET/POST /messages                (admin: sends a notification to {to: [everyone | customers | technicians | supervisors | admins | a user id, …], title, body}; who has devices, latest 5 sent)
GET    /messages/sent?page       (admin: all sent notifications, 20 a page)
GET    /push/key   POST /push/subscribe | /push/unsubscribe   (notifications on this device)
GET    /reports/:name?from&to&...&format=json|xlsx|pdf
GET/PATCH /settings               (admin, like /complaint-categories)
```

Every handler follows the same pattern: `zod parse → rbac guard → withUser(tx) → machine check → write + ticket_event → commit → publish event → notify (app_system)`.

## 13. Step-by-step build plan (fits the proposal's 21–23 working days)

| # | Days | Step | Done when |
|---|---|---|---|
| **0** | 1 | Monorepo setup (pnpm, Turborepo, TS strict, ESLint/Prettier, Husky). Neon project with `main` + `dev` branches. R2 buckets + API token. `.env.example`. | `pnpm dev` runs web on :3000 and API on :4000 behind a local proxy. **Neon done** (9 Dec 2026): project `nas-pixels-crm` (`cool-hall-43547346`) on Postgres 17 in Frankfurt (`aws-eu-central-1`, Neon has no Middle East region; put the Hostinger VPS in Germany next to it). Branches: `main` (empty until deploy, step 13), `dev` (migrated and seeded; `.env` points here) and `test` (migrated, no seed; `TEST_DATABASE_URL`). The app roles' passwords are set on `dev` only. **R2 buckets done** (9 Dec 2026): `nas-crm-dev` (uploads from `http://localhost:3100`) and `nas-crm-prod` (from `https://crm.naspixels.com`), private, CORS `PUT` with `Content-Type` only. Use one R2 API token per bucket: the dev machine gets only the `nas-crm-dev` one (in `.env`); create the prod token at deploy (step 13). Checked end to end: a complaint with three phone photos went browser → R2 → ticket page in 6.9 s. |
| **1** | 1–3 | **Design system.** Tokens in Tailwind v4 `@theme` (done, `Frontend/app/globals.css`). Shell (sidebar/top bar/bottom tabs), PageHeader, StatusBadge, PriorityChip, Stepper, Sheet, TicketList, EmptyState, skeletons, PhotoPicker, PendingForm (done, `Frontend/components`). Build a `/kitchen-sink` page. | Every component renders correctly at 375 / 768 / 1280px in light and dark. |
| **2** | 4–5 | **Database.** Drizzle schema, migrations, sequence, indexes, seed (1 admin, 1 supervisor, 3 techs, 2 customers with showrooms/devices, 30 tickets). | `pnpm db:migrate && pnpm db:seed` works on a fresh Neon branch. **Done** against a local PGlite (Postgres 17 over the wire protocol), and on the Neon `dev` branch. Seed needs `DATABASE_URL_MIGRATE` and `SEED_PASSWORD` (see `.env.example`) and refuses a database that already has users. |
| **3** | 5–6 | **RLS.** Roles, helper functions, policies, guard trigger, `withUser()`. Write the full RLS test suite. | All cross-tenant tests (negative and positive) are green in CI. **Done** locally: 19 tests green with `pnpm db:test`, on PGlite and on a migrated and seeded database. Also green on the Neon `test` branch (and the 30 API tests). Not in CI yet (no repository or CI yet). |
| **4** | 6–7 | **Auth.** Login, refresh rotation, logout, rate limits, lockout, forgot/reset, forced change scope, Next middleware gating + role home redirect. | Each seeded role lands on its home page. Wrong-role URLs redirect. Temp-password users are stuck on `/change-password` until they change it. **Done** locally, checked in a browser against the seeded local database: each role's home, wrong-role redirects, expired access token, sign-out, `?next=`, the forced change and reset. 11 API tests (`pnpm test`). Email is printed to the API console until SMTP is set. |
| **5** | 8–9 | **Customer onboarding (admin).** 3-step form, showrooms/devices CRUD, Create account + invite email + resend + deactivate, QR token generation. | Admin creates a customer, the email arrives, the customer logs in, changes password and sees their products. **Done** locally, checked in a browser: the 3-step form, edit and remove sheets, create, resend, deactivate and reactivate the account, and the customer's products, product page and report page from the API. 10 API tests. Not built: CSV import, customer notes, search on the customer list. Later added: the `/admin/devices` list (§11). |
| **6** | 9–11 | **Customer portal.** Products list/detail, service history, report-issue form with R2 upload flow, tickets list, tracking page with stepper + timeline, confirm/reopen, rating. | A customer files a complaint with 3 phone photos in under a minute. The ticket number shows and the admin sees it. **Done** locally, checked in a browser at phone size: a seeded customer filed a complaint with three 4032×3024 photos (1.5 MB each). The phone shrank them to 1920 px (about 470 KB), they went up in 0.5 s, and the ticket number showed. The admin finds it in the inbox (New and Unassigned views, search) and sees the photos on its page; the dashboard counts it. Confirm, rating and reopen were checked on a resolved ticket. 9 API tests (30 in all). The customer's side of §6 only: `next` lists the moves the signed-in user may make, and step 7 adds the admin's. The admin inbox, ticket page and dashboard now read real tickets, but their actions are step 7, and the dashboard works its numbers out from the full ticket list until step 10. Not built: the upload cleanup, and adding photos after filing. Later run against Neon `dev` and the `nas-crm-dev` bucket too (step 0). |
| **7** | 12–14 | **Admin desk.** Ticket inbox + saved views, detail page, validate/priority/assign/reassign/escalate/reject, internal notes, closure approval, technicians page. | The full transition table (§6) works for admin actions. Illegal transitions return 409. **Done** against Neon `dev`, checked in a browser at desktop and phone size: opening a new ticket puts it under review; validate and assign with priority (sets `sla_due_at` from the complaint time and the settings' hours); reassign; reject with a reason the customer reads; escalate; change priority; internal notes; the technicians page; the settings page (SLA hours, closure approval, reopen window, temporary password lifetime, logged to `audit_log`). Closure approval and the admin's reopen are covered by API tests. 7 new API tests, 37 in all. Not built: bulk assign in the inbox, managing complaint categories in settings, the emails and alerts (step 9). |
| **8** | 14–16 | **Technician desk.** Jobs list, job detail, accept/start/hold/resolve, visit log, before/after uploads, completion report, schedule view. | A technician completes a job end-to-end on a phone. The customer's tracker updates live. **Done** against Neon `dev` and the `nas-crm-dev` bucket, checked in a browser at phone size: a seeded technician took NP-0035 from assigned to resolved in 25 s (accept with a visit, start, hold for parts, resume, then before and after photos and work notes), and the customer's tracker showed it resolved at 90% with both repair photos. Visit times are entered and shown in UAE time. Resolving needs at least one confirmed after photo and closes the open booked visit, or logs one. 2 new API tests, 39 in all. Not live yet: the tracker shows changes on the next load, and live updates come with SSE in step 9. Not built: the week calendar on desktop (one list by day for now), a PDF service report upload. |
| **9** | 17–18 | **Notifications + SLA.** Notifications table, bell + Alerts tab, SSE live updates, email templates, SLA computation, `sla-checker` cron (every 5 min), overdue alerts. | Every row in §8 triggers correctly. An overdue ticket alerts the admin once. **Done** against Neon `dev`: 3 new API tests (42 in all) walk one ticket through every §8 row, in the app and by email, check the overdue alert fires once and again only after the due time moves, and that alerts stay their owner's. In a browser, a customer's open tracker moved from New to Assigned to Accepted while the desk and a technician acted elsewhere, without a reload, about 4 s after each move from this machine (mostly the page re-reading Neon); the bell, the Alerts tab and the admin sidebar show the unread count, and opening Alerts clears it. The SLA check runs at start-up and every 5 minutes in the API process (`setInterval`, not node-cron). Not built: react-email templates (plain text for now), an alert for the technician a job is taken from on a reassign. |
| **10** | 18–19 | **Dashboard + reports.** Aggregate queries, dashboard widgets, reports page, xlsx/pdf export, QR label download. | Dashboard numbers match SQL spot-checks. Exports open correctly in Excel and as PDF. **Done** against Neon `dev`: every dashboard number (25 open, 8 unassigned, 8 past SLA, 11 done; by priority, month and technician) matched a direct SQL count; 5 new API tests (47 in all) check the reports add up to SQL for one customer, the filters, staff-only access, that the workbook reads back and the PDF is a PDF, and the QR routes. In a browser: the reports page with its filters and both downloads, the QR label sheet, and a scan as the customer (own label: the report form; another company's: a message; signed out: sign-in first). The PDF and the label were checked as rendered pages. Not built: charts on the reports page (tables, with the charts on the dashboard), a total row, Arabic text in PDFs. Exports were checked by reading them back, not opened in Microsoft Excel itself. |
| **11** | 20–21 | **PWA + polish.** Manifest, icons, service worker, offline page, install prompt, safe areas, empty/error/loading states, accessibility pass (keyboard, contrast, labels). | Lighthouse PWA installable. Accessibility score ≥ 95 on main screens. Tested on iOS Safari + Android Chrome. **Done** on the production build: Lighthouse 12 (phone) scores 100 for accessibility and 100 for best practices on all 21 signed-in main screens of the three roles, sign-in and forgot-password. Chrome reports no installability errors (a normal profile; an incognito one is never installable); the worker serves `offline.html` with the network off, and Try again returns to the page. Keyboard: skip link first, focus rings everywhere, a dialog keeps focus and Escape returns it. Error screens (`error.tsx`, inside each area's shell) and not-found screens were checked by stopping the API. iOS was checked as an iPhone-shaped Chromium, not on a real iPhone or Android phone: those need the HTTPS site (step 13), since a phone on the office network sees plain http and gets no service worker or install. |
| **12** | 21–22 | **Testing.** Vitest (machine, services), RLS suite, Playwright E2E for the 3 golden paths (onboard → complain → assign → resolve → close). | CI green. No P1 bugs. **Done.** Run everything as CI does: `pnpm typecheck` and `pnpm test` in `Backend`; `pnpm typecheck`, `pnpm lint` and `pnpm build` in `Frontend` (each repository's `.github/workflows/ci.yml`, no secrets). `pnpm e2e` in `Frontend` runs locally only: it needs both folders side by side. **State machine:** `Backend/api/test/machine.test.ts` checks `next()` against every row of §6 for each role, with the reopen window and closure approval. **Services:** the API suites (auth, customers, tickets with photos, notifications, the live stream, reports, QR): 54 tests. **RLS:** 22 tests, now with alerts, settings, sessions and password tokens. **Golden paths:** `Frontend/e2e/golden-paths.spec.ts` in Chrome: the desk onboards a customer, who signs in with the emailed temporary password and sets their own; the customer reports a fault with a photo and the desk assigns it, while the customer's page follows live; the technician accepts, starts and resolves with an after photo, and the customer confirms and rates. They run against a throwaway stack (`Backend/api/test/e2e-server.ts`: in-memory database with the seed, mail to a file, files in a temp folder; a production build on :3300), beside `pnpm dev`. All green locally, on PGlite and (unit suites) on the Neon test branch; GitHub runs it once the repository is there (step 13). The tests found no app bug. PGlite's socket server mixes up requests that arrive on several connections at once, so the tests use one connection; `pnpm db:local` has the same limit with the API's pool. |
| **13** | 22–23 | **Deploy + handover.** Hostinger VPS (Ubuntu, Node 22, pm2, Nginx, Let's Encrypt), GitHub Actions deploy, Neon prod branch, nightly `pg_dump` → R2 backup, error logging (pino → file + optional Sentry), admin training, user guide. | Production at `crm.naspixels.com`. Backup restore tested once. Handover doc signed. Until then the app runs on Vercel (§16). |

**12 Dec 2026:** SLA (due times, overdue alerts, the SLA check and its Vercel cron, the SLA settings and report columns) and escalation were removed at the client's request: `migrations/0003_drop_sla_and_escalation.sql`. The step 7, 9 and 10 rows record what was built then. Past escalations stay in each ticket's history.

## 14. Environment variables

**Local development without Neon:**
Run `pnpm install` in `Backend` and in `Frontend`, and give each its `.env` (from its `.env.example`, with the same `JWT_SECRET` in both).
1. In `Backend`, `pnpm db:local` starts PGlite (Postgres 17) on 127.0.0.1:5433, with its data kept in `Backend/db/.pglite`.
2. In `Backend`, run `pnpm db:migrate` and `pnpm db:seed` once.
3. `pnpm dev` in `Backend` starts the API on :4000; `pnpm dev` in `Frontend` starts the web app on :3100, which forwards `/api` to the API.

PGlite runs every connection as a superuser, so RLS there comes only from `withUser()`'s role switch. Test the real roles on a Neon branch.


```bash
# Backend/api
DATABASE_URL=postgres://app_rw:***@ep-xxx-pooler.region.aws.neon.tech/neondb?sslmode=require
DATABASE_URL_SYSTEM=postgres://app_system:***@ep-xxx-pooler.../neondb?sslmode=require
DATABASE_URL_MIGRATE=postgres://neondb_owner:***@ep-xxx.../neondb?sslmode=require   # direct, not pooled
TEST_DATABASE_URL=          # optional: a throwaway Neon branch's owner URL for pnpm db:test (default: in-memory PGlite)
JWT_SECRET=                 # 64+ random bytes
APP_URL=https://crm.naspixels.com
R2_ACCOUNT_ID=  R2_ACCESS_KEY_ID=  R2_SECRET_ACCESS_KEY=  R2_BUCKET=nas-crm-prod
VAPID_PUBLIC_KEY=  VAPID_PRIVATE_KEY=   # device notifications (§8)
SMTP_HOST=  SMTP_PORT=465  SMTP_USER=  SMTP_PASS=  MAIL_FROM="NAS Pixels Service <service@naspixels.com>"
# Frontend
NEXT_PUBLIC_APP_URL=https://crm.naspixels.com
JWT_SECRET=                 # same value, used by proxy.ts to verify only
API_URL=http://127.0.0.1:4000  # where next.config rewrites /api in development (Nginx does it in production)
```

## 15. Nginx (same-origin setup)

```nginx
server {
  server_name crm.naspixels.com;
  client_max_body_size 2m;               # uploads go straight to R2
  location /api/events { proxy_pass http://127.0.0.1:4000; proxy_buffering off;
                         proxy_read_timeout 1h; proxy_set_header Connection ''; proxy_http_version 1.1; }
  location /api/ { proxy_pass http://127.0.0.1:4000; proxy_set_header X-Forwarded-For $remote_addr; }
  location /     { proxy_pass http://127.0.0.1:3000; }
}
```

## 16. Temporary host: Vercel (until step 13)

Live since 11 Dec 2026 for demos: web **https://nas-pixels-web-teal.vercel.app**, API https://nas-pixels-api.vercel.app (Vercel team KINKI, Hobby plan, functions in `fra1` next to Neon). It moves to the Hostinger VPS under a subdomain at step 13; nothing below is needed there.

- **Two projects, two repos.** `nas-pixels-web` (repository `Frontend`, Root Directory empty, Next.js) forwards `/api` to `nas-pixels-api` (repository `Backend`, Root Directory `api`, Fastify preset) through `API_URL`, which is baked in at build time. Cookies and the `Origin` check see the web address, as they do behind Nginx.
- **Data:** Neon branch `vercel`, copied from `dev` (sample data and the app roles' passwords); changes there don't touch `dev`. Files go to `nas-crm-dev`, whose CORS also allows the web address.
- **How the API runs:** Vercel's compiler keeps `.ts` import paths and can't run `@nas/db`'s `.ts` source, so the `vercel-build` script bundles `Backend/api/index.ts` into `app.mjs` with esbuild (every package stays external). The Fastify preset picks `app.mjs` (a root `app.*` beats `index.*`) and serves the server it sees `listen()`. `NODE_OPTIONS=--experimental-require-module` lets pdfkit `require()` the ES-only fontkit and `@noble/*`; Vercel turns that off by default.
- **Variables** (Production and Preview). API: `DATABASE_URL`, `DATABASE_URL_SYSTEM` (pooled, branch `vercel`), `JWT_SECRET`, `APP_URL` (the web address), `MAIL=log`, `NODE_OPTIONS`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`. Web: `JWT_SECRET` (the same value), `API_URL`. `JWT_SECRET` was generated for Vercel and differs from the local `.env` files, so a local sign-in doesn't carry over.
- **Redeploy** the API from `Backend` and the web app from `Frontend`, signed in to the KINKI team (`npx vercel@68.9.0 login`); the upload skips what `.vercelignore` lists, `.env` included. A changed variable needs a redeploy, and a changed `API_URL` a web rebuild.
  New migrations go to the `vercel` branch first, as its owner (the Neon CLI gives the address; keep it out of the terminal's output): `DATABASE_URL_MIGRATE="$(neon connection-string vercel --project-id cool-hall-43547346 --role-name neondb_owner --database-name neondb)" pnpm exec drizzle-kit migrate` in `Backend/db`. 19 Dec 2026: 0004–0007 applied there; 21 Dec 2026: 0008–0010.
  ```bash
  VERCEL_ORG_ID=team_44VSM5weeMXP9pWz161NheP5 VERCEL_PROJECT_ID=prj_uZSp0eSGcm2Rd89fSujWUHBWsu78 npx vercel@68.9.0 deploy --prod   # API, in Backend
  VERCEL_ORG_ID=team_44VSM5weeMXP9pWz161NheP5 VERCEL_PROJECT_ID=prj_piMfMqexucLZrhRsxvkG0uJriUMv npx vercel@68.9.0 deploy --prod   # web, in Frontend
  ```
- **Limits, fine for a demo:**
  - `MAIL=log`: no email goes out. Messages, temporary passwords included, are printed to the API's Vercel logs, which anyone with access to the project can read; until SMTP_HOST is set, every new login's temporary password is 123456.
  - Live updates: each running copy of the API nudges only the browsers connected to it, so a page may now and then not refresh by itself; a reload always shows the latest. A stream ends after 4 minutes and reconnects (Vercel stops a function at 5).
  - An open tab keeps the API running for its live stream, which counts against the Hobby plan's monthly allowance.
