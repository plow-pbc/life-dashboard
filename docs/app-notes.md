# life-dashboard-viewer

Tiny React app that shows the next 12 events from a shared Google Calendar, served by a Node proxy on the kiosk box.

## Local dev

```sh
cp .env.example .env
# Optionally fill in ICAL_URL as a fallback to the pushed calendar feed.

npm install
just dev    # starts Vite (5173) + API server (5174), Vite proxies /api → 5174
```

Open http://localhost:5173.

## Tests

```sh
just test
```

## Kiosk deploy

The canonical bring-up is the repo-root [`README.md`](../README.md) § Bring-up
on a fresh Pi, with the updater bootstrap in
[`updater/README.md`](../updater/README.md) § Bootstrap — this repo no longer
ships as a SEED. The unit files at the repo root
(`life-dashboard-viewer.service`, `life-kiosk-viewer.service`) are systemd
**user** units using the `%h` home-dir specifier; Chromium is a system package
at `/usr/bin/chromium`. `life-kiosk-viewer.service` orders itself
`After=life-dashboard-viewer.service` and recycles Chromium hourly
(`RuntimeMaxSec=1h`) so any manual navigation away from the kiosk URL resets
within the hour.

## Configuration

| Variable | Required | Default | Notes |
|---|---|---|---|
| `ICAL_URL` | no | — | Full private ICS URL. Secret. Used when no fresh pushed feed is available; blank → `/api/ical` answers 502 and, without a stale feed, the client shows its "Can't reach calendar" state. |
| `NEXT_N` | no | `12` | Max events displayed. **Baked at build time** — rebuild to change. |
| `REFRESH_MS` | no | `300000` | Page reload interval (5 min). **Baked at build time**. |
| `DASHBOARD_TOKEN` | no | — | Bearer token for the remote write APIs (`/api/message`, `/api/calendar`, the texted-photo CRUD `POST`/`DELETE /api/banners`) and, in fork mode, the off-box `GET /api/version` verification read (see `KIOSK_REMOTE_URL` below for paired mode, which binds loopback only). Setting it enables those routes and binds the server on `0.0.0.0` (LAN-reachable). Secret. |
| `KIOSK_REMOTE_URL` | no | — | Remote store mode: the Plow kiosk store's cards URL, written by `bootstrap.sh --pair`. `/api/message` is served from a 60 s poll of it (write-through to `data/messages.json` for last-good), `POST /api/message` answers 405, the server binds loopback only, and no banner CRUD mounts. `DASHBOARD_TOKEN` is then the kiosk read token. Blank = local mode, unchanged. |
| `KIOSK_STATUS_URL` | no | — | Remote store mode: where the updater PUTs `{sha, deployed_at, last_result}` after every run (`updater/README.md`). Read by the updater's unit via `--env-file=%h/ld-current/.env` (a symlink to `~/ld-data/.env`), same as the viewer unit. |
| `PINCH_DATA_FILE` | no | — | Recipe library JSON for the Home recipe tile; cached photos are read from its sibling `photos/`. Blank → `/api/pinch/*` never mounts and the tile shows its placeholder. |

## Cook Tonight (optional)

A photo-first Home tile showing one recipe from a Paprika library (see § Home layout for when it takes the hero). Tapping it opens the Meals tab at that recipe.

**This app never writes the recipe files.** A separate out-of-process sync job owns them and rewrites the library on a schedule; the dashboard only reads, which is why the store has no lock and no write path. See [`SEED.md`](../../SEED.md) § Recipe sync for installing that job. Without it, leave `PINCH_DATA_FILE` blank and its slot shows an "open spot" placeholder.

Which recipe shows: the most recently cooked, else anything in the library.

Reads are loopback-only like every other read — a recipe library is household data — and served under the same Host guard. The tile is display-only: there is no cooking mode, grocery list, or recipe detail here, and no route mutates anything.

Only a photo served by this app's own `/api/pinch/photos/<id>` route is rendered. The sync stores Paprika's URL verbatim when it is publicly fetchable, so a recipe imported from the web can carry a remote one; rendering that would have the kiosk fetch a third-party endpoint on every reload.

**That is a contract with the sync, which is not versioned in this repo** (see `SEED.md` § Recipe sync): it must emit `photoUrl` as exactly `/api/pinch/photos/<id>`, with `<id>` matching the route's `[A-Za-z0-9_-]{1,128}`. A local URL in any other shape — an extension, a cache-busting query, a wider alphabet — is treated as remote and falls back to the placeholder for every recipe at once.

## Architecture

One Node process serves the Vite-built React SPA, stores the bearer-pushed calendar feed at `/api/calendar`, and proxies the secret ICS fallback at `/api/ical` with a 60-second in-memory cache and stale-on-failure fallback. The React app prefers a fresh pushed feed, then parses ICS with `ical.js` (recurrence-aware, drops `STATUS:CANCELLED`), then renders a stale pushed feed with its last-updated time, then shows "Can't reach calendar". A successful empty source shows "No upcoming events." It renders at most `NEXT_N` events. The page calls `location.reload()` every `REFRESH_MS` (5 min default) — that, not in-app polling, is the freshness + state-recovery mechanism. Without `DASHBOARD_TOKEN` the server binds loopback only; with it (fork mode), it binds `0.0.0.0` so remote producers can reach the write APIs. A Host-header allowlist defends loopback callers against DNS rebinding; non-loopback callers may only POST `/api/message` or `/api/calendar`, mutate banners via `POST`/`DELETE /api/banners`, and read `GET /api/version` — all with the bearer (every other read, the banner listing, and the SPA stay loopback) plus the open `/healthz` probe. In paired mode (`KIOSK_REMOTE_URL` set) the server binds loopback only regardless — see the row above.

## Messages (optional)

Plow posts messages from the `ld-*` bundles (in the `plow-pbc/seed-life-dashboard-agent`
repo, under `ref/team-skills/`; rendered-card text is capped producer-side — see the
`SKILL.md` bundles there — sized to this app's `--t-card`/line-clamp budget) directly
to this server's `/api/message`
endpoint — local/fork mode only. In paired mode producers instead POST to the
Plow kiosk-store endpoint (`docs/kiosk-protocol.md`); this server polls it via
`KIOSK_REMOTE_URL` and `/api/message` here answers 405. Storage is a file-backed
JSON store (`data/messages.json`) keyed by **card number**: in local/fork mode
each POST writes the latest message for its card slot, so a chatty producer
can never evict another card's content; in paired mode the 60 s poll
write-through does the same. The kiosk browser fetches `/api/message?card=N` from
the same-origin server (the bearer token never reaches the browser) for the
cards Home shows (see Home layout). The to-do tile with no stored message
renders a quiet invitation placeholder so the layout stays fixed all day.

### Home layout

Home is a fixed 4×6 grid (`src/home/layout.ts`); every slot is a whole number
of units and only which widget fills a slot changes, never its size:

```
┌───────────────────────────────┐
│ clock · date · card 2 line    │  header, 4×1
│ card 1 alert                  │
├───────────────────────────────┤
│             hero              │  4×2 — the moment picks what fills it
├───────────────┬───────────────┤
│   calendar    │  side slot 1  │
│  (2 weeks +   ├───────────────┤
│   up next)    │  side slot 2  │  three 2×1 slots
├───────────────┼───────────────┤
│ card 6 to-dos │  side slot 3  │
└───────────────┴───────────────┘
```

Home shows three posted cards. **Card 2** is the line under the clock, shrunk
to fit and clamped, so keep it to one short line. **Card 1** (the alert) sits
beneath it on one ellipsized line and disappears when the card is empty.
**Card 6** (the to-do list) fills the 2×1 tile under the calendar with its
producer's HTML. The hero shows
weather from 5 to 11am, a followed team's game from 2h before its start until
4h after, and otherwise the planned (else most recent) meal; a dinner planned
tonight holds the hero until 7:30pm (`src/home/moments.ts`). Whatever is in the
hero leaves the side slots; the rest fill them in the order cooking, sports,
weather, photos, so photos always take the last slot.

The recipe snapshot may carry an optional `plan` array (meals for the coming
week); the recipe tile then labels its pick "Tonight", "Thu dinner" and so on.
A snapshot without one falls back to the most recently cooked recipe.

### Wire contract

POST body: `{ card, type, text }` — all three required, trimmed; any non-empty
string is accepted for each field. An optional `title` (string) controls the
card's eyebrow. GET with `?card=K` returns `{ message }` (null when the slot has
no content). Every card is accepted and stored, but Home fetches and displays only cards
`'1'`, `'2'` and `'6'`.

**The card's eyebrow is producer-controlled via the optional `title`** — omit it
and the card shows its `type` as the small uppercase label (`type: 'affirmation'`
shows "AFFIRMATION"); send `title: "Scores"` to override it; send `title: ""` to
**hide the eyebrow entirely** (reclaims the vertical space — e.g. alert /
affirmation / sports run title-less). **The message's `text` is the
renderable payload**: a *self-contained* HTML fragment the viewer drops into the
card body verbatim (`dangerouslySetInnerHTML`) — it carries its **own `<style>`
block**, so all widget-specific styling lives in the producer's HTML, not the
viewer. The viewer has **no per-type rendering code and no per-widget CSS** —
weather, sports, and any future widget render through this one path. Adding or
restyling a widget is a pure producer change; the viewer never changes. The one
shared contract is the viewer's theme tokens and bundled fonts (`--ink`,
`--muted`, `--live-red`, the DM Sans / DM Mono weights, …) that the producer's
`<style>` may reference; the viewer itself styles only the generic prose path
(`.message-text`).

A producer that still posts a bare prose string (the legacy alert / message /
digest path) is auto-wrapped in `<p class="message-text">` — and HTML-escaped —
so it keeps prose styling with no lockstep cutover. There is **no
sanitization** of producer HTML: the single trusted household writer is
bearer-gated and reads are loopback-only, so XSS is out of scope by design.

There is no expiry: the latest post per card stays on screen until a newer one
for the same card lands. **To clear a card, post a newer message to that card**
(e.g. empty-state wording), since nothing expires on its own.

To enable (local/fork mode; paired mode instead sets `KIOSK_REMOTE_URL` via
`bootstrap.sh --pair` and producers POST to Plow — see `docs/kiosk-protocol.md`):

1. **Generate a token:** `openssl rand -hex 32`. Set `DASHBOARD_TOKEN=<token>` in `.env` on the Pi, then restart `life-dashboard-viewer.service`. The server will bind `0.0.0.0:5174` and register `/api/message`.
2. **Configure producers** (e.g. Plow on the Mac) to POST `{"card","type","text"}` with `Authorization: Bearer <token>` to `http://<pi-tailscale-hostname>:5174/api/message`. Default to a Tailscale hostname — the bearer is then WireGuard-encrypted on the wire. A raw LAN hostname/IP works as a trusted-household fallback, with the bearer transiting in plaintext. The remote surface is write-only except `GET /api/version` (bearer-gated, for deploy verification): every other GET is loopback-only (the kiosk).

If `DASHBOARD_TOKEN` is not set, the `/api/message` route is not registered and the message cards render as muted empty-state placeholders (the calendar still works).

## Banners (optional)

Drop image files (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`) into `./banners/` next to `server.js`. The dashboard fetches the listing at page load and shows one banner across the top row (3 tiles wide, beside the weather card), cycling through the sorted list once an hour. Selection is keyed off the wall clock (`floor(now / 1h) % count`), so it survives the kiosk's `REFRESH_MS` page reloads — every reload within the same hour shows the same banner. The hourly pick is only the baseline: a horizontal swipe on the image steps to the next/previous photo locally, until the next page reload re-bases to the hourly index. With an empty or missing folder `<Banner/>` renders nothing and the grid uses the bannerless layout (via `.app:has(.banner)`) — no photo row, and the message cards fill the top row instead. When banners are present, the photo takes the top row (3 tiles wide) beside the weather card. Files are served straight off disk; no rebuild required when adding new banners (changes pick up at the next page reload).

### Texted-photo uploads (when `DASHBOARD_TOKEN` is set)

Two file families share `./banners/`: **curated** files (e.g. the `s2_*` family set) and **agent-uploaded** "texted" photos, which are always namespaced `up_<ms>_<rand>_<slug>.jpg`. The bearer-gated CRUD only ever touches the `up_*` set — curated files are never modified. **The `up_` prefix is reserved for uploads:** the cap/clear/delete operations match files by that prefix, so don't name a curated drop-in `up_*` or it will be treated as an upload and can be trimmed or cleared.

- `POST /api/banners` — body `{ "filename": "...", "data": "<base64 image>" }` (≤15 MB; JPEG/PNG/WebP/GIF only, enforced by a magic-byte check; HEIC must be converted client-side). Validates, bakes in EXIF orientation, strips metadata, resizes to ≤1600px longest side, re-encodes JPEG, and caps the `up_*` set to the newest 10. Returns `{ stored, upCount }`.
- `DELETE /api/banners` — removes **all** `up_*` photos (curated files survive).
- `GET /api/banners` — the loopback listing the kiosk reads (unchanged).

Plow posts messages and texted photos via the `ld-*` team-skills (`plow-pbc/seed-life-dashboard-agent`).
