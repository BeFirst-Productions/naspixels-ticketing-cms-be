# Production checklist

Written 25 Dec 2026 from a read of the code; the code items were built on 26 Dec 2026. Tick items as they are done. "Build" needs code; "Set up" is accounts, servers or settings; "Decide" is the owner's call.

## 1. Must be done before any real customer signs in

- [ ] **Decide: the host.** The plan is a Hostinger VPS at `crm.naspixels.com` (SCAFFOLD §13, step 13); the demo runs on Vercel. Section 3 assumes the VPS. On Vercel, sign-in limits and live updates are kept per running copy, so both are unreliable there.
- [ ] **Set up: email,** used only for invites and password resets, a few a week. Set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `MAIL_FROM`, and don't set `MAIL=log`. Until then every new login's password is `123456` and temporary passwords are printed in the logs (`api/src/env.ts`, `api/src/mail.ts`).
- [ ] **Set up: SPF, DKIM and DMARC** for the sending domain, then send an invite and a password reset to Gmail and Outlook and check they reach the inbox.
- [x] **Build: a first-run script** (26 Dec 2026). On an empty, migrated database, in `Backend`: `DATABASE_URL_MIGRATE=<owner address> pnpm db:first-run admin@company.com "Full Name"`. It creates one admin, the settings row and the complaint categories, shows the temporary password once, and refuses a database that already has users.
- [ ] **Set up: the production database.** Migrate an empty Neon branch, set new passwords for `app_rw` and `app_system` by hand, and run the first-run script. Never copy `dev` or run the seed there.
- [ ] **Set up: new production secrets.** A new `JWT_SECRET`, the same in Backend and Frontend; an R2 token limited to `nas-crm-prod`. Reuse nothing from `dev` or the Vercel demo.
- [ ] **Set up: device notifications.** Ticket updates send no email, so without this people hear of them only with the app open. Run `pnpm push:keys` in `Backend` and set `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` on the API. Keep the pair: a new one ends every device's sign-up until its owner next opens the app.
- [ ] **Set up: `NODE_ENV=production`** for the API. Without it, a missing email or R2 setting is not refused at start-up.
- [ ] **Set up: backups.** A nightly `pg_dump` to a private bucket, and a check of Neon's restore window. **Restore one backup** into a spare branch and open the app on it. Decide how ticket photos in R2 are protected too.
- [ ] **Decide: the demo site.** Take it down or protect it once production is live. It holds sample logins.

## 2. Security

- [x] **Build: security headers** (26 Dec 2026, `Frontend/next.config.ts`). The Content-Security-Policy allows inline scripts, because prerendered pages can't carry a one-time code. Still to do: one photo upload and view against real R2 with it on; the tests used a stand-in address.
- [x] **Build: a rate limit on `/auth/reset-password`** (26 Dec 2026): 10 per 15 minutes per network address, and the link is checked before the password is hashed.
- [x] **Build: limits on the other routes that cost money or work** (26 Dec 2026), per person: 30 new tickets and 60 uploads in 10 minutes, 10 report files a minute.
- [ ] **Decide: "email not found" at sign-in.** It tells strangers which emails have accounts. Chosen on 18 Dec 2026; confirm it for production.
- [ ] **Decide: the 15-minute gap.** A deactivated person's open session keeps working for up to 15 minutes (`api/src/modules/customers.ts`).
- [x] **Update Next.js and Fastify** (26 Dec 2026): Next 16.5.3, Fastify 5.12.10.
- [x] **Fix the two warnings inside `exceljs`** (26 Dec 2026): `Backend/package.json` gives it patched `unzipper` and `uuid` (`pnpm.overrides`). Remove the overrides if a newer `exceljs` brings its own. `pnpm audit --prod` is clean in both projects; plain `pnpm audit` in Backend still lists a moderate one in `drizzle-kit`, a development tool that never runs on the server.
- [ ] **Turn on two-step sign-in** for GitHub, Neon, Cloudflare, the VPS provider, the domain and the email account.

## 3. Server and deployment (VPS)

- [ ] VPS in Germany, near Neon Frankfurt. Firewall open for SSH, 80 and 443 only; SSH by key; automatic security updates.
- [ ] Node 24, as CI uses, and pnpm 9.15.9.
- [ ] Nginx from SCAFFOLD §15, plus what that sample leaves out: HTTPS with automatic renewal, an HTTP redirect, and `proxy_set_header Host $host` and `X-Forwarded-Proto` (check that sign-in redirects stay on the real address).
- [ ] pm2 starts both apps and restarts them after a crash or reboot. Run the API as **one process**, not cluster mode: live updates and rate limits live in its memory.
- [ ] `APP_URL` is exactly `https://crm.naspixels.com`; any other value makes the API refuse every save.
- [ ] R2 CORS on `nas-crm-prod` allows that address.
- [x] **Build: a health address** (26 Dec 2026): `GET /api/health` answers 200, or 503 when the database is out of reach. Each check wakes the Neon database, so a check every minute keeps it running (and billed).
- [x] **Build: a clean shutdown** (26 Dec 2026): requests under way and their notifications get up to 10 s. Set `kill_timeout: 12000` in pm2; its default cuts the API off after 1.6 s.
- [ ] **Write the deploy steps:** back up, migrate, API, web, check. Include how to go back one version.
- [ ] A staging copy with its own database, to try each release first.

## 4. Code and releases

- [ ] Push both repositories to private GitHub repositories. They exist on one Mac only.
- [ ] CI green on GitHub in both, and required before merging to `main`.
- [ ] Put `pnpm e2e` back in CI, or make it a written step before each release. It left CI when the repositories were split.
- [ ] Delete the sample data in `Frontend/lib/data.ts`, keeping the labels and date helpers real pages use, along with `/kitchen-sink`.
- [ ] Replace the starter `Frontend/README.md` with how to run and deploy.

## 5. Monitoring

- [ ] Uptime check on the site and the health address, alerting a person.
- [ ] Error tracking for both apps (Sentry or similar). Errors go only to the console today.
- [ ] Log files rotated and kept for a set time, with no passwords in them.
- [ ] Alerts for a failed backup, a full disk, failed emails and Neon usage limits.

## 6. Data and scale

- [x] **Build: paging on the ticket list** (26 Dec 2026): 50 a page, with tabs, counts and search worked out in the database.
- [x] **Build: daily clean-up** (26 Dec 2026, `api/src/cleanup.ts`) of unfinished uploads, expired sessions and old password links. It runs when the API starts and every 24 hours after; not on Vercel.
- [ ] Load test with about 5,000 tickets and the expected number of people signed in.

## 7. Real-world checks

- [ ] A real iPhone (Safari) and Android phone (Chrome): install the app, take and upload a photo, go offline, sign in the next day, and turn on notifications and receive one with the app closed (on the iPhone, from the home-screen app).
- [ ] Scan a printed QR label.
- [ ] Open an exported report in Microsoft Excel and the PDF in Acrobat. Arabic names don't print correctly in PDFs yet; decide if that matters.
- [ ] One full ticket on production, from complaint to rating, with every notification received, plus an invite and a password-reset email.

## 8. Business and handover

- [ ] Official NAS Pixels logo in place of the text one, and in the app icons.
- [ ] Privacy notice and terms, checked by someone who knows UAE data protection law; how long tickets, photos and logins are kept.
- [ ] Real companies, showrooms and devices entered. There is no import, so decide between typing them in and building one.
- [ ] Short guides for admins, technicians and customers, and a training session.
- [ ] Who owns each account and pays for it, who answers when the site is down, and the signed handover.
