# NAS Pixels CRM — Design System

The source of truth is `Frontend/app/globals.css`: tokens, dark mode and every component class live there. This file says what they are for and the rules that keep screens consistent. Change the CSS and this file together.

The green is sampled from the NAS Pixels logo and the proposal's dashboard preview. Check it against the official logo file before launch.

## Principles
1. **Minimal.** One accent (NAS green), green-tinted neutrals, lots of space. Colour only carries meaning: status, priority, the one main action.
2. **Consistent.** Every screen uses the same tokens and component classes. No one-off colours, sizes or shadows. No literal colour or font outside the token block.
3. **App-like on phones.** Bottom tabs, bottom sheets, a sticky action bar, 44px touch targets.
4. **Real states.** Every data region has loading, empty, error and full states. A form that is not wired yet says so: "Nothing was sent: …". It never fakes success.

## 1. Colour

All colours are OKLCH tokens in `@theme`. Tailwind utilities use the same names (`bg-paper-2`, `text-muted`, `text-link`).

### Surfaces and text (light / dark)
| Token | Light | Dark | Use |
|---|---|---|---|
| paper | 95% | 13.5% | the canvas, behind every panel |
| paper-2 | 97.2% | 22% | areas inside a panel (`.well`), table heads, hover |
| paper-3 | 92.4% | 25.5% | selected, tracks, skeletons, the view switcher's track |
| raised | 99.6% | 18.5% | panels, cards, inputs, the top bar's pills |
| rule | 91.8% | 27% | hairlines between rows |
| rule-strong | 84% | 36% | quiet button edges, card hover ring |
| field | 62% | 56% | input edges (≥ 3:1 on canvas and panel) |
| muted | 50% | 70% | secondary text (≥ 4.5:1 on paper) |
| ink-2 | 38% | 83% | body copy under headings |
| ink | 21% | 95% | text, the primary button, the current section's pill |

The surface ladder, after the reference dashboard: the canvas is grey, a grouped region is a white `.panel` (24px radius, no border, no shadow), an area inside a panel is a `.well`, and only tappable items that sit straight on the canvas are `.card`s. Lists inside a panel are rows, never cards. Never a card inside a card.

### Brand and signals
| Token | Light | Dark | Use |
|---|---|---|---|
| accent | 78.2% 0.125 148 | 80% 0.11 148 | the one green block per screen: the next-step panel's tint (`.panel[data-tone="accent"]`, 16% / 14% into raised), meters, done steps, the chart's current month. Never text on paper. |
| accent-strong, accent-deep, accent-glow, on-accent-strong | 52% 0.13 148, 40% 0.11 160, 72% 0.15 135, 99% 0.004 148 | same | the dashboard's Open tickets tile: a gradient from accent-strong to accent-deep (150deg), a glow at half strength from the arrow's corner, white type, bar and arrow circle (5.5:1 or more where text sits). Every green fill is a gradient (12 Dec 2026): `--gradient-accent` for surfaces (the tile, the count badge, done steps, legend swatches; white on them), `--gradient-accent-x` / `-y` for marks (bars, meters, tile share bars, report columns, the month chart's current bar: deep at the baseline, light at the tip), and a light wash of it on the next-step panel. Text and icons stay flat. |
| accent-ink | 17% | 17% | text on accent (dark on green, like the logo) |
| link | 46% 0.1 148 | 80% 0.11 148 | links, current tab, current step ring |
| focus | 50% 0.13 148 | 80% 0.11 148 | focus rings (≥ 3:1) |
| success / warning / error / info | 46–50% | 71–83% | text that states a result, at body weight: "Out of warranty" |

Accent covers under 5% of any screen. No violet anywhere.

### Ticket status
Badge = the tone at 12% (14% in dark) mixed into paper, label in `ink` at weight 500. The tint only groups; it stays faint so a list of tickets does not read as a wall of colour. The label never wears the tone colour, and there is no dot. Tones group statuses by who holds the ticket; the label says which status it is.

| Status | Tone | Progress | Step |
|---|---|---|---|
| New, Under review | blue | 10%, 20% | Complaint submitted, Admin validating |
| Assigned, Accepted | amber | 40% | Technician assigned |
| In progress | green | 60% | Work in progress |
| On hold | grey | 60% | Work in progress (paused, reason shown) |
| Resolved | teal | 90% | Resolved |
| Closed | none (outline) | 100% | Closed |
| Reopened | orange | 25% | Admin validating |

`Frontend/lib/data.ts` → `STATUS` holds this table in code.

### Priority
No box and no fill: a signal-bars glyph (lucide `SignalLow` / `SignalMedium` / `SignalHigh` / `Signal`, 16px) and the label. The bar count says the level, so it reads without colour.

| Priority | Display |
|---|---|
| Low, Medium | `muted` bars, `ink-2` label |
| High | `ink` bars, `ink-2` label |
| Critical | `error` bars, `ink` label at 600. The only priority with colour. |

The `high` and `critical` tokens are now chart colours only (the open-by-priority bar).

### Charts
One accent series; everything else is `tone-grey`. Bars ≤ 24px, from zero, labels in ink. Parts of a whole are one stacked bar with a key. No pie, donut or gauge. Text never wears a data colour.

## 2. Typography
- **Headings:** Poppins 600 (`--font-display`), `text-wrap: balance`.
- **UI and body:** Inter (`--font-sans`), 16px body, weight 400 light / 350 dark.
- **IDs:** JetBrains Mono (`.ref`) for ticket and serial numbers only, `translate="no"`.
- **Figures:** Inter with `font-variant-numeric: tabular-nums` (`.num`), including the dashboard counts.
- All three load through `next/font/google` in `app/layout.tsx`.

| Token | Size | Use |
|---|---|---|
| 2xl | 1.728rem | h1 from 64rem, dashboard figures |
| xl | 1.44rem | h1 on phones |
| lg | 1.2rem | h2 |
| md | 1rem | body, h3 (Inter 600) |
| sm | 0.875rem | meta, table text, labels, help |
| xs | 0.75rem | tab bar labels |

Ratio 1.2. Labels, table heads and tabs are sentence case, untracked, never uppercase. No eyebrows. No middle-dot meta strings: meta items sit side by side with a gap, or join with commas.

## 3. Spacing, radius, elevation
- **Spacing tokens:** 3xs 2, 2xs 4, xs 8, sm 12, md 16, lg 24, xl 40, 2xl 64, 3xl 96 (px). Utilities: `gap-md`, `p-lg`, `mb-xl`.
- **Gutter:** 16 / 24 / 32 at < 48rem / 48rem / 64rem. Content max-width 1280.
- **Radius:** concentric. xl 24 (panels, sheets), lg 18 (cards, figure tiles), md 12 (inputs, wells, table-head ends), sm 8 (chips), pill (buttons, nav pills, view switcher, badges, meter).
- **Elevation:** flat. White on grey does the lifting; no shadows on panels. `--shadow-pop` only on floating layers; in dark it becomes an inset ring.
- **Icons:** lucide-react, stroke 1.75, 18–22px, always beside a label (the tab bar puts the label under the icon). Icon-only buttons carry `aria-label`. No icon tiles.

## 4. Layout and navigation
| Role | < 48rem | 48–72rem | ≥ 72rem |
|---|---|---|---|
| Desk (6 destinations for a Supervisor; an Admin also has Supervisors, Notifications and Settings) | top bar + 4 bottom tabs (Dashboard, Tickets, Companies, More) | same | top bar with all of them as pill tabs |
| Customer (Home, Products, Tickets) | top bar with the bell only + 4 bottom tabs (Home, Products, Tickets, Profile) | top bar with pill tabs | same |
| Technician (Jobs, Schedule) | top bar with the bell only + 3 bottom tabs (Jobs, Schedule, Profile) | top bar with pill tabs | same |

One top bar for every role, three white pills on the canvas: the wordmark on the left, the sections in the middle (the current one an ink pill), alerts and profile on the right. On phones the current bottom tab's icon sits in the same ink pill. Pages below a tab (details, what More lists) hide the tabs and show a back link instead. No sidebar, no icon rail.

- Filters and views live in the URL: `/admin/tickets?view=reopened&q=…`, `/tech/jobs?filter=hold`.
- Tables come first, inside a panel; under 48rem the same list renders as rows in that panel (`TicketList`).
- **Reports:** the report is a switcher of links under the header (the filters ride along); the filters hang from one Filters button at the top right beside Excel and PDF (a `<details>`, so no script; across the page on a phone), and the ones in use show as removable chips. Each report draws its own rows: figures summed from them (`.figures`, hairlines, no boxes), then columns over time (`Columns`) or ranked bars (`Bars`) with the open part in the accent at the baseline and the rest grey, priorities in their colours, and the table behind "Show the rows as a table". The two ticket lists (reopened, customer history) lead with the table.
- The admin dashboard is a grid: four figure tiles (Open tickets the green one), each with a corner arrow (the tile is the link; from 48rem) and a green share bar under the figure (white on the green tile), said again in words ("4 critical", "of 21 open"). Complaints by month and technician workload across the top; the attention queue (8 columns) below, with priority and models beside it.
- Detail pages: 12-column grid from 64rem, main column 7–8, side column 4–5.
- Sign in: two equal halves from 48rem, the technician photo as a 24px-radius panel on the left, the form on the right; under 48rem the form alone. The photo is decorative (empty `alt`) and carries no text.
- Adding a customer is one short form (company name and address), for admins only; Save opens its page, which, with no showroom yet, is the form for the first showroom and its login email.
- The customer page: one panel per showroom (a store icon in a paper-2 tile, then name, address, on-site contact, and its login: email and status chip), its devices as rows in a `.well` below, so a showroom and its devices never read as the same kind of row; each panel with its own Add device (that showroom only) and Login sheet (a key icon: resend the invite, change the email, deactivate, or add one when there is no login). While the invite is unsent, a Send invite button under the status chip opens the same sheet. Add showroom and Edit details sit in the page header, the company's address under its name; a Company summary (address, counts, logins) takes the side column. Under 40rem a showroom's buttons become one ⋮ menu, an action sheet with Edit showroom, Login and Delete showroom; each device keeps one Edit button, and its QR label and Remove move to the foot of its Edit sheet (a sheet opened from a sheet stacks on top, Escape closes one at a time), and Add device becomes a full-width button at the foot of the showroom.

## 5. Components (`Frontend/components`)
| Component | Notes |
|---|---|
| `Shell` | skip link, top bar, tab bar. The live nav reads the URL inside `<Suspense>`; `NavStatic` is its fallback. |
| `.btn`, `.btn-quiet`, `.btn-danger` | pills. Primary is ink with raised text (it inverts in dark mode); quiet is a white pill with a rule-strong edge; danger is a white pill with an error edge. Verb + object labels ("Assign technician"). 44px under 64rem, 40px above. Labels never wrap. One primary per screen. `.btn-icon` makes a square one for row actions in a dense list (edit, remove, QR label): an icon, the full verb in `aria-label` and the tooltip; a danger one keeps the quiet edge until hover. |
| `.panel`, `.well`, `.card`, `.tile` | see §1. `.tabs` is a segmented control: the current view a white pill on a paper-3 track. `.table` has a paper-2 head band with round ends and hairlines between rows. |
| `.field`, `.label`, `.input`, `.help` | label above, help below; help turns into the error text (`data-state="error"`). Required fields keep an empty help line so errors don't shift layout. Password fields use `PasswordInput`: an eye button inside the field's right end shows or hides that one field ("Show password", `aria-pressed`). |
| `PendingForm` | real validation, focuses the first error, then announces "Nothing was sent: …" in an `aria-live` region. Swap for a server action when the API lands. |
| `ApiForm` | `PendingForm`'s validation, then sends the fields as JSON. Dotted names nest (`showrooms.0.name`). In a `Sheet`, `then="refresh"` closes it and reloads the page's data; `saved` says so after the reload ("Settings saved."). API error codes map to sentences that say how to fix it. A failed send shows its message in the error colour under the submit button, like a field's error. |
| `Field`, `CompanyFields`, `ShowroomFields`, `DeviceFields` | in `components/customers.tsx`: one set of fields for the 3-step form and the edit sheets. A field without `required` gets `<small>optional</small>`. |
| `AddableSelect` | a dropdown of one of the desk's lists (the Devices list) whose first entry is "+ Add new …": it opens a sheet over the form, saves the new entry, adds it to the dropdown and chooses it; the form behind keeps what was typed. Fixed lists (emirates, priority, statuses, visit type, hold reasons) stay plain selects. |
| `AddPerson`, `PersonLogin` | in `components/people.tsx`, admins only: add a technician or supervisor, and a key-icon sheet per person with the login's state, Resend invite and Deactivate or Reactivate. The lists show a login's badge only when it isn't active. |
| `StatusBadge`, `PriorityChip` | from the tables in §1. Never invent new ones. |
| `Progress` + `Stepper` | the customer's signature view: meter + six steps, vertical on phones, across from 48rem. Done = accent fill with a check, current = link ring + bold label, upcoming = paper-3. No pulse. |
| `TicketList` | table from 48rem (whole row is the link), rows below; the caller puts it in a panel. |
| `Sheet` | native `<dialog>`: bottom sheet on phones, centred from 48rem. Escape and backdrop close it. Used for every confirm step (reject, hold, reopen). A sheet may open another (an action sheet's items); a form that saves closes the whole stack. |
| `TypeToConfirm` | the submit of a delete that can't be undone (a showroom): disabled until the user types the phrase shown ("i need to delete Showroom A"); case and spacing don't count, since phone keyboards capitalise. |
| `PhotoPicker` | 88px thumbnails, camera on phones (`capture="environment"`), remove buttons, up to N. `onFiles` hands the picked files to a form that uploads them. |
| `ReportForm` | The customer's complaint: device, category, description, photos. Files the ticket first, then shrinks each photo on the phone (1920px, JPEG 0.8) and sends it straight to storage. Ends on the ticket number with "Track this ticket"; a photo that fails twice is named, not retried forever. |
| `Live`, `UnreadCount` | One live stream per tab (`components/live.tsx`), mounted once in the shell. A ticket nudge reloads the page's data when the page shows that ticket or a list. The unread count is a small link-coloured pill on the bell; opening Alerts clears it. |
| `MessageForm` | The admin's Notifications form (`components/recipients.tsx`): Select all, a box per group (half-ticked when only some are chosen), and the group's people behind its arrow. |
| `PushPrompt`, `PushSync` | Notifications on this device (`components/push.tsx`). `PushPrompt banner` in the shell offers it once, after the install offer; on the Profile page it stays, with Turn on, Turn off, or why it can't. |
| `ResolveForm` | The technician's completion report: before and after photos (at least one after), how it was fixed, work notes. Sends the photos the same way as `ReportForm`, then marks the job resolved; a second press sends only what failed. Its progress shows in the sticky action bar, next to the button. |
| `.actionbar` | sticky above the tab bar on phones for a screen's main action. |
| `EmptyState` | line icon, one sentence that says what will appear here, at most one action. |
| `PageSkeleton`, `TicketListSkeleton`, `.skeleton` | loading states. No page spinners. |
| `RouteError`, `Missing` | an area's `error.tsx` and `not-found.tsx`: an `EmptyState` inside the shell, so the tabs still work; Try again, or a link home. |
| `InstallDialog`, `InstallPrompt`, `ServiceWorker` | `components/install.tsx`. The install line (Chrome's prompt behind a button; on iPhone and iPad, where Add to Home Screen is). As a banner (customer and technician screens on a computer) it goes for good on Not now. On phones `InstallDialog` asks every role on their dashboard after signing in, Cancel or Add; Cancel holds until the next sign-in. |
| `ModeToggle` | System / Light / Dark radios in Profile. |
| `MonthBars`, `StackedBar` | the two chart forms (§1 Charts). |

## 6. Motion
- Durations: 120ms (hover, press), 220ms (state changes), 420ms (sheet in). Ease-out `cubic-bezier(0.16, 1, 0.3, 1)`.
- Animate `transform` and `opacity` only. Never `transition: all`.
- Motion shows state only: press, sheet in, skeleton shimmer. No decorative motion.
- `prefers-reduced-motion: reduce` turns all of it off.

## 7. Dark mode
- Follows the system by default. Profile → Appearance sets `<html data-mode="light|dark">`, saved in `localStorage`; an inline script restores it before first paint.
- Dark is re-derived, not inverted: same hue, elevation as lightness, no shadows, body weight 350.
- `color-scheme` follows the mode, so native controls and scrollbars match.

## 8. Accessibility
- Text ≥ 4.5:1, focus rings and field edges ≥ 3:1, in both modes.
- `:focus-visible` on everything, instant (no transition).
- Status is never colour alone: the badge always has its label.
- Touch targets ≥ 44px. Every field has a `<label>`; placeholders only show an example and end with "…".
- `overflow-x: clip` on `html` and `body`; scroll padding clears the sticky top bar and the tab bar.

## 9. Voice
- Short, plain, second person: "Report an issue", "Confirm the fix", "Mark as resolved". No exclamation marks, no "Learn more" or "Get started".
- Errors say how to fix it: "Write at least a sentence: where on the screen, and since when."
- Dates: `9 Dec 2026, 14:30`, Asia/Dubai, via `Intl.DateTimeFormat` (`lib/data.ts`). Ticket numbers always mono: `NP-0248`.
