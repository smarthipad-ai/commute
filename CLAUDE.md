# RMV commute notifier

Personal commute and morning-brief notifier for one person in Frankfurt. It pings a phone through ntfy.sh.
- **Live commute** runs on a Cloudflare Worker (`worker/`, https://commute.smarthipad.workers.dev): its own cron checks RMV every
  5 min, and it serves the live page fresh on each visit and the RMV relay at `/hapi/`.
- **Morning brief** runs on GitHub Actions and publishes `/brief/` to GitHub Pages. The Pages root `/` only redirects to the Worker.

**This repo and its Pages site are public.** Never commit an address, coordinates, key, token or the ntfy topic.
They live only in repo secrets.

## What runs when (Europe/Berlin)

| Time | What | Code |
|---|---|---|
| 06:45 Mon–Fri | Morning brief ping + `/brief/` page; then watches the 07:30 trips until 07:00 | `brief.py` (morning) |
| 07:00–09:00 Mon–Fri | Live session home → work: check every 5 min, hourly status ping, instant ping on a new cancellation or each delay step (+5, 10, 20, 30), quiet "back to normal" ping, one "RMV is down" / "RMV is back" pair, "time to go" ping ~10 min before the first clean trip from 07:30 | Worker `tick()` |
| 15:00–17:30 Mon–Fri | Live session work → home (time-to-go only if `WORK_LEAVE` is set) | Worker `tick()` |
| 20:00 daily | Evening heads-up for tomorrow, sent only when something needs doing. Its page also carries news since the morning (page only, never the ping, and not written to `news.json`). Before a workday it's the full preview (Sunday always sends). Before a weekend/holiday it only checks bins, reminders and DWD warnings | `brief.py` (evening) |

No brief and no live sessions on Hesse public holidays (`commute.holiday()`).

## How it gets triggered — important

**GitHub's own `schedule:` cron is not reliable for this repo.** In October 2026 it started runs 4–5 hours late (or not at all),
so every run missed its window and quit silently. The real trigger is **the Worker's second cron** (`15 4,5,12,13,17,18 * * *` UTC,
since 2026-12-06; before that cron-job.org):

- `kick()` in `worker/src/index.js` runs at both UTC offsets and dispatches only when it is **06:15, 14:15 or 19:15 Berlin**:
  `POST https://api.github.com/repos/$GH_REPO/actions/workflows/brief.yml/dispatches` with `{"ref":"main","inputs":{"auto":"true"}}`.
- It authenticates with the Worker secret `GH_TOKEN`: a fine-grained PAT scoped to this repo only, with **Actions: Read and write**.
  Without it `kick()` only logs "GH_TOKEN not set". A 403/404 in `npm run logs` means the token expired or lost access.
- `brief.py` decides from the **actual clock** what to do, so extra or late runs are harmless.
- `tick.yml` (which starts `brief.yml` with `auto=true`) is kept for manual or external triggers.
- The GitHub crons in `brief.yml` are kept only as a slow fallback.
- The live commute doesn't use any of this: the Worker's cron (`worker/wrangler.toml`, every 5 min 05–16 UTC Mon–Fri) is on time,
  and `tick()` decides from the Berlin clock. Session state (steps told, last hourly ping, time-to-go sent, failed checks) is in
  Workers KV under `st:<date>:am|pm`, kept 2 days.

Duplicate protection: `brief.py` tags each ping with a marker (`brief-YYYY-MM-DD`, `evening-YYYY-MM-DD`, `late-YYYY-MM-DD`)
and `sent_today()` checks ntfy's ~12 h message cache before sending. A morning run that starts after 09:00 sends one
"Morning brief skipped" notice instead of failing silently.

Workflow inputs: `brief.yml` `evening` (send heads-up now) and `auto` (behave like a scheduled run). A plain manual dispatch
(no inputs) sends one ping right away (`FORCE=true`). A commute ping now: `curl -H "x-relay-key: <key>" https://commute.smarthipad.workers.dev/ping`.

## Files

- `worker/src/index.js` — the live commute: a JS port of `commute.py`'s `model`/`trips`/`render`/`notify`/`go_ping`/`sig`/`fine`/`holiday`
  plus `tick()` (live cron), `kick()` (brief cron), `log()`/`weekly()` (delay history), `/` (page), `/stats` (history page), `/act` (ping buttons), `/ping` and `/hapi/*` (both need `x-relay-key`). **Keep it in step with `commute.py`** when changing
  trip or alert logic. Times there are Berlin wall-clock ms stored as UTC, like RMV's local strings.
- `worker/schema.sql` — D1 table `rides` (binding `DB`, database `commute`): one row per ride per day and direction, upserted by every
  live check (`delay` = last seen, i.e. closest to departure; `worst`; `cancelled` sticks). Unchanged rows aren't rewritten
  (~25–1500 row writes a day; free plan allows 100k). `/stats?days=7|28|90` shows it (public, like `/`); `weekly()` sends one summary ping
  on Fridays from 17:45 (KV `wk:<date>`). Apply schema changes with `npx wrangler d1 execute commute --remote --file schema.sql`.
- **Ping buttons** (ntfy `http` actions → `POST /act`): 🚶 Leaving HH:MM (watch only that trip's rides until it arrives: no hourly or
  time-to-go pings, and the RMV search starts at its departure so it stays visible after you've left), 🔕 Mute till end of session,
  🏠 WFH today (morning only; quiet all day). Each answers with a quiet confirmation ping carrying ↩ Undo. Muted/WFH sessions still check
  and log to `/stats`. URLs carry an HMAC of action+day+session+trip keyed by `RELAY_KEY`, valid only that day, so the key never goes
  to ntfy. KV: `off:<date>`, `x:<date>:am|pm` = `{ mute, track: { leave, arr, rides } }`. Live/time-to-go pings carry the buttons;
  `/ping` keeps the plain Details link.
- `commute.py` — RMV HAPI client (`hapi`, `trips`, `model`) and helpers (`get`, `now`, `hm`, `holiday`, `publish`) used by the brief.
  Its `watch` loop no longer runs on GitHub; it still runs standalone: `--live`, `--back`, `--check`, `--watch`.
- `brief.py` — the brief. Each section is `f(d, evening) -> Sec | None` in `SECTIONS`; one failing section shows as "unavailable"
  instead of breaking the brief. `message()` builds the ping, `run()` builds and publishes the page, `main()` decides morning/evening.
- `brief_ui.py` — HTML for `/brief/`: renderers keyed by `Sec.kind` in `RENDER`, page order in `ORDER`, inline CSS/JS,
  home-screen app files (`app_files()`, generated PNG icons).
- `brief_data.py` — static content: quotes, German words of the day, bin colours.
- `.github/workflows/` — `tick.yml` (manual/external entry point), `brief.yml`.

## Secrets and variables

Required secrets: `RMV_KEY`, `NTFY_TOPIC`, `HOME_ADDR`, `WORK_ADDR`.
Optional secrets: `REMINDERS` (format in `brief.reminders()` docstring), `GCAL_ICS` (Google Calendar secret iCal URL),
`FES_ICS` (FrankfurtPlus bin calendar iCal), `WATCHLIST` (`SYMBOL:Label, …`, Yahoo Finance symbols),
`GEMINI_API_KEY` (free-tier Google AI Studio key for the news summary; without it the News card shows headlines only).
`RMV_RELAY` + `RMV_RELAY_KEY` (`https://commute.smarthipad.workers.dev` and its `RELAY_KEY`; RMV calls go through it first and
fall back to RMV directly). Optional repo variables: `LIVE_URL` (the Worker's page, linked from the brief), `FX` (default `INR`), `WORK_LEAVE` (e.g. `17:00`), `GEMINI_MODEL` (default `gemini-3.5-flash-lite`,
falls back to `gemini-3.8-flash`, which is slower).
The user keeps reminders in a git-ignored local `reminders.txt` and uploads it with `gh secret set REMINDERS < reminders.txt`.

## Rules to keep

- **Privacy:** sections with personal data (`calendar`, `notes`/reminders, `bins`) are `Sec(private=True)`. They go only into the ntfy
  ping — never onto the public page (it shows a 🔒 placeholder) and never into the public Actions log (`send(..., log=...)` prints the
  public version). The radar is centred on the city, rounded to 0.1°, never on the home address. Don't print secrets or raw
  reminder lines.
- **gh-pages is one orphan commit**, force-pushed with `--force-with-lease` and retried if the other workflow raced it. This keeps
  old pages out of the public history. Use `publish(html, path, extra=…)`; don't push to gh-pages any other way.
- **Decide from the real clock, not the cron time.** `brief.mode()` and `commute.session()` use `now()` windows.
- **Ping limits:** ntfy rejects or attaches messages over 4096 bytes; `send()` truncates at ~3.8 KB. Notification links get `?v=<timestamp>`
  so the phone never shows a cached page (GitHub Pages caches ~10 min). Pages builds are soft-limited to ~10/hour, so the live session
  republishes at most every 10 min.
- **All outside calls go through `commute.get()`** (retries timeouts, resets, 5xx and 429; not other 4xx). ntfy posts use `tries=5`
  (~2 min), because a missed ping is the failure that matters most.

## Gotchas learned the hard way

- **RMV trip legs:** `JNY` = scheduled ride; `TETA`/`TAXI` = on-demand shuttle (e.g. KNUT, evenings; must be booked in an app), modelled as
  `kind="demand"`, and trips without one are preferred; anything else = walk/transfer. Use RMV's own first-origin / last-destination times
  for leave/arrive; summing only one walk leg was wrong by up to 30 min. Occupancy `raw` 11–14 = quiet…packed.
- **RMV alerts (`himsearch`):** the `lines=` filter matches by name (bus "64" exists in many towns), so match on `lineId` and check the
  alert text mentions the line; respect `dailyStartingAt`/`dailyDuration` (night-only works).
- **Open-Meteo** applies one UTC offset to the whole response, so after a clock change its times are an hour off;
  `brief.local_times()` re-anchors them.
- **Yahoo chart closes are float32**, so compare prices loosely. CARTO basemaps now need a key, so the radar uses OpenStreetMap tiles
  + RainViewer frames (max native zoom 7) in the browser.
- **RMV blocks GitHub's runners for hours at a time** (seen 29 Oct and 2–3 Nov 2026): TCP to www.rmv.de times out from every Azure runner
  tried, while Open-Meteo/DWD answer and RMV works from a home connection. A fresh runner doesn't help. v6.db.transport.rest also timed out
  and bahn.de's API returns 403, so neither is a fallback. The code degrades (`get()` skips a dead host for 10 min, weather falls back
  to central Frankfurt, one "RMV is down" ping). The fix is the Cloudflare relay: `/hapi/` on the Worker in `worker/`, in the user's free
  Cloudflare account, with a `RELAY_KEY` secret matching the repo's `RMV_RELAY_KEY`. The live commute avoids the problem by running there. `hapi()` uses it when `RMV_RELAY` is set. Cloudflare rejects Python's default `Python-urllib` user agent (403, error code 1010), so relay calls send `User-Agent: commute-bot`.
- **Workers free plan: 10 ms CPU per invocation** (fetch waits don't count). Parsing RMV's ~90 KB trip pages is what costs, so `trips()`
  sends each page through the `SELF` service binding to `/_trip` (`chunk()`, `PER` pages per call), which fetches, parses and returns only
  the modelled trips. Measured: `/_trip` 1–6 ms, main run 2–7 ms. Also: no `Intl`/`toLocale*` with a time zone (tens of ms on a fresh isolate;
  `now()` applies EU summer time by hand), trip requests turn off tariff/poly/passlist/freq data, and address lookups are cached in KV
  (`place:HOME_ADDR`, refreshed when the secret changes). Check with `npx wrangler tail --format json` (`cpuTime`). 50 outside calls and
  1000 KV writes a day. The Cache API is a no-op on workers.dev, so the page reuses its last render in memory for 60 s (`?fresh=1` skips it;
  the page's Refresh button uses that).
- **GitHub runner** is pinned to `ubuntu-24.04`; actions are `checkout@v5`, `setup-python@v6` (Node 24).

- **Live alerts:** `sig()` emits one item per delay step reached, and `watch()` keeps every item told, so a delay wobbling around a step can't
  re-ping. A ride only counts as recovered when RMV shows the ride itself at +`CLEAR` min or less: trips drop out of RMV's list without notice,
  so absence proves nothing. `OUTAGE` failed checks in a row send the one "down" ping; a single failed check stays silent.
- **News:** `same_story()` merges one event across feeds (3 shared words, 30% of the shorter headline; 4 words and 45% against the last briefs), so `NEWS_STOP` holds words that say nothing about the event.
  Headlines of the last briefs live in `brief/news.json` on the public page, read back to skip near-identical repeats the next day.

## Testing

Worker (Node is in `~/.local/opt/node`): `cd worker && npx wrangler dev --test-scheduled`, then open `/` or
`curl "localhost:8787/__scheduled?cron=*/5+5-16+*+*+MON-FRI"` (needs a git-ignored `.dev.vars` with the secrets). Or import `src/index.js`
in Node with `fetch`, `Date.now` and a Map-backed `KV` faked, and call `scheduled()` for each 5-min slot.
In `worker/`: `npm run deploy`, `npm run logs` (live log with CPU time per call), `npx wrangler secret put NAME`.

There are no unit test files; test by running pieces locally with real or faked inputs:

- `python commute.py --live` writes `commute.html`; `python brief.py --now` (or `--evening`) prints the ping and writes `brief_index.html`.
  Without `GH_REMOTE`/`NTFY_TOPIC` nothing is published or sent. Delete these output files afterwards; they are not meant for the repo.
- The brief needs `pip install icalendar==6.3.2 recurring-ical-events==3.8.0` (use a venv in the scratchpad).
- Time logic: monkeypatch `commute.datetime` / `brief.datetime` (or `commute.now`) and `time.sleep` to simulate a day; check `mode()`,
  `session()`, `watch()` ping timing, summer and winter time.
- `publish()` can be tested against a local bare repo (`git init --bare -b gh-pages`) as `GH_REMOTE`.
- To check on GitHub, POST the same dispatch request cron-job.org sends to `tick.yml` (no ping on most times of day),
  or run `gh workflow run brief.yml` (sends a real test ping). Run logs: `gh api repos/smarthipad-ai/commute/actions/runs/<id>/logs` (zip).
- Before committing: `grep` the code for anything address-, key- or topic-like, and view `/brief/` on a phone-sized viewport.

## Style

Terse Python in the existing style: short helpers, comments only where the *why* isn't obvious, no new dependencies unless the
workflow installs them. Commit messages explain what changed and why.
