# Hosting handover

For the developer who puts NAS Pixels live. How to host it is your choice; this lists what the two apps need.

**The apps.** Two private repositories: `Backend` (Node API: Fastify, TypeScript run directly by Node) and `Frontend` (Next.js). Node 24 and pnpm 9.15.9. The server is a Hostinger VPS in Indonesia; the live address is `https://ticket.naspixels.com`.

| | Install and build | Start | Port |
|---|---|---|---|
| Backend | `pnpm install --frozen-lockfile` | in `api/`: `NODE_ENV=production node src/server.ts` | `PORT`, 4000 by default, on 127.0.0.1 only |
| Frontend | `pnpm install --frozen-lockfile`, `pnpm build` | `pnpm start -H 127.0.0.1 -p 3000` | as given |

**Settings.** `.env.example` in each repository lists every name. The live values come from the owner privately, never through GitHub. In production the API refuses to start without its email and R2 settings.

**What has to be right**

- One address for both: the web server sends `/api/` to the API and everything else to the website, over HTTPS, with HTTP redirected. If the API isn't at `http://127.0.0.1:4000`, set `API_URL` for the website, when building and when running. No `/` at the end of it: with one, every request answers `UNAUTHENTICATED`. Build again after changing it.
- The web server passes `Host` and `X-Forwarded-Proto`, and sets `X-Forwarded-For` to the visitor's address, replacing what the visitor sent: sign-in limits count by it. The API trusts it only from the same machine.
- `/api/events` is a long-lived stream (server-sent events, a ping every 25 s): no buffering there. Use HTTP/2, or a person with six open tabs finds the seventh stuck.
- `APP_URL` is exactly `https://ticket.naspixels.com`, with no `/` at the end. Any other value makes the API refuse every save.
- `JWT_SECRET` is the same in both apps.
- Run the API as **one process**, not a cluster: live updates and rate limits live in its memory. Restart it after a crash or reboot, and give it 12 s to stop.
- Keep the `VAPID_*` pair. A new one switches off notifications on everyone's devices.
- The `nas-crm-prod` bucket is private, and its CORS policy allows `PUT` with `Content-Type` from the live address.

**Database.** Neon project `nas-pixels-prod` (Singapore, Postgres 18), already migrated and still empty. The app uses two limited logins, `app_rw` and `app_system`. The owner login (`DATABASE_URL_MIGRATE`) has full control, is needed only for migrations and the first admin, and does not belong on the server.

- First admin, once, from a computer with that address: `DATABASE_URL_MIGRATE=<owner address> pnpm db:first-run admin@company.com "Full Name"` in `Backend`. It shows a temporary password once.
- An update that adds a file to `db/migrations`: back up, then `DATABASE_URL_MIGRATE=<owner address> pnpm db:migrate`, then deploy the API, then the website.
- Never run `pnpm db:seed` on the live database: it adds sample people and tickets.

**Check it works.** `GET /api/health` answers `{"ok":true}`, or 503 when the database is out of reach. Then sign in, file a ticket with a photo, and turn on notifications on a phone.

**Also needed before real customers:** nightly database backups with one tested restore (`pg_dump` 18 or newer), a copy of the photos, an alert when the site is down, and the open items in `PRODUCTION.md`.

## Dev site (Vercel, `dev` branch only)

Nothing here concerns the live server. A push to `dev` runs `.github/workflows/dev.yml` in that repository: checks first, then a deploy to Vercel (team KINKI). Web: https://nas-pixels-web-teal.vercel.app. API: https://nas-pixels-api.vercel.app.

- **GitHub:** each repository needs the Actions secret `VERCEL_TOKEN`.
- **Vercel, `nas-pixels-api`** (Root Directory `api`): `DATABASE_URL`, `DATABASE_URL_SYSTEM`, `JWT_SECRET`, `APP_URL` (the web address), `MAIL=log`, `NODE_OPTIONS=--experimental-require-module` and the four `R2_*` values of the dev bucket, whose CORS must allow the web address. `VAPID_*` is optional. Never the live database or bucket.
- **Vercel, `nas-pixels-web`** (Root Directory empty): `JWT_SECRET` (the same value) and `API_URL` (the API address).
- **Migrations are not automatic:** run `pnpm db:migrate` against the dev database before pushing code that needs them.
- **Limits:** live updates can miss a browser (each copy of the API only knows its own), the daily clean-up does not run, and with `MAIL=log` emails go to the Vercel log, temporary passwords included.
