# euphoricfm-website — AI coding instructions

These apply to Claude Code and any AI coding tool working in this repo.

## Agent usage

Always spawn agents to do work. Haiku for lookups. Sonnet for coding. Opus for planning.

Use agents proactively — delegation is the default, not a fallback. Match the model to the task:

- **Haiku** — file discovery, repository searches, quick lookups, lightweight analysis, and simple verification.
- **Sonnet** — coding, implementation, refactoring, debugging, writing tests, editing documentation, and normal technical work.
- **Opus** — architecture, complex planning, cross-repository strategy, high-risk changes, difficult debugging strategy, and final reconciliation.

How to delegate well:

- Run independent work in parallel; serialize only when there is a real dependency.
- Give every delegated task a precise scope and a concrete expected output.
- Require every agent to cite the paths, symbols, commands, or repository evidence behind its conclusions.
- Demand actionable results, not generic summaries.
- Never let two agents edit the same file at once — assign explicit file ownership and coordinate overlaps through the orchestrator.
- Resolve conflicting recommendations with repository evidence, not preference.
- Validate every agent's output before accepting it; re-run or re-scope on doubt.
- Use agents to improve speed or quality — not to create pointless duplication.
- The orchestrator reviews all delegated work and remains responsible for final correctness.

## Mandatory rules

### 1. Always update CHANGELOG.md
Every meaningful change adds a line under a **real semver heading**, never
`## [Unreleased]`. If your PR is the first change since the last release,
create the next section: `## [0.2.0] — YYYY-MM-DD` at the top. Bump
`package.json` "version" in the same commit.

### 2. Commit often
Small, focused commits. Each commit message starts with a verb in present
tense ("add", "fix", "wire up").

### 3. Project board card per PR
Every PR gets a card on the dedicated **euphoricfm-website** Project board
before the PR is opened. Link them via `gh project item-add`.

### 4. Caddy IS the public ingress (changed in 0.4.0)
As of 0.4.0 Caddy binds `0.0.0.0:80` + `0.0.0.0:443` directly on the host
and terminates TLS via Let's Encrypt. **No Cloudflare proxy.** This
project is the exception to the account-wide "loopback only" rule because
the primary use case — a custom in-game phone CEF iframe — couldn't load
Cloudflare-fronted content. Container hardening compensates for the wider
exposure: `cap_drop ALL` + `cap_add NET_BIND_SERVICE` +
`no-new-privileges:true` + `read_only: true` + tmpfs `/tmp` + named
volumes only for `/data` and `/config` (LE cert persistence).

### 5. Iframe-safe by default
This site is embedded inside the in-game phone's iframe browser. The Caddyfile
emits `Content-Security-Policy: frame-ancestors *` and does NOT set
`X-Frame-Options`. Don't add framebusting code, don't use `window.top`, and
don't break out of the iframe.

### 6. Phone-sized everything
Design for ~360–400px wide and a mouse cursor. 48px tap targets minimum. No
hover-only affordances. Use the `.phone` container utility for max-width.

### 7. Editable copy stays in `src/site.config.ts`; webhook URLs are runtime env-injected
About text, business AD info, station name, `discord.avatarUrl`, and other editable strings live in `src/site.config.ts`. Don't sprinkle copy across components.

The Discord contact webhook (`DISCORD_CONTACT_WEBHOOK`, the only one left since song submission moved to the music portal) is **never** in the browser, hardcoded or build-time inlined. It lives only in the `efm-requests` sidecar's runtime env; the contact and event-inquiry modals POST JSON to the same-origin relay `/contact/message` and `/contact/event` (`server/index.mjs`), which validates, rate-limits per IP, forwards with `allowed_mentions: {parse: []}` and never logs the URL. There is no `/efm-runtime-config.js` any more (it answers 410).

## Architecture

```
src/
  layouts/BaseLayout.astro     window.__EFM_CONFIG__ injected here; `scripts="site"` (default)
                               ships nowplaying/effects/stats/events + the webhook runtime config,
                               `scripts="none"` ships neither (the Web Player loads its own entry)
  pages/index.astro            composes the page top-to-bottom
  pages/events.astro           the EuphoricFM Events explainer (Header → EventsHero →
                               EventsHowItWorks → EventsServices → EventStatus → Footer). A <head>
                               script sends TOP-LEVEL visits to events.euphoric.fm
                               (`window.self === window.parent`, never window.top); inside an
                               iframe (in-game phone) the page stays. No inquiry pop-up here
  pages/player.astro           the Web Player (/player/, dist/player/index.html): the shared top bar
                               (Web Player marked current), full layout + pop-out strip (no bar)
                               (?popout=1 or ≤420×260 → html.efm-popout), reuses RequestModal.
                               No Discord anywhere on it. Styles: styles/player.css (.efmp-*)
  components/Header.astro      the shared EuphoricFM top bar (Release 3): logo · Listen · About ·
                               Events · Stats · Music ▾ · Contact · gold Web Player, phone Menu
                               sheet; <details>/<summary> menus (work with JS off). Rendered from
                               shared/nav.json with shared/efm-bar.css, same data + CSS as the
                               portal's music/src/components/SiteBar.tsx
  site.config.ts               single source of truth for editable strings (NOT webhook URLs);
                               includes the `events` block — all /events copy lives here
  scripts/np-core.ts           shared now-playing poller (subscribeNowPlaying), art proxy rewrite,
                               Media Session helpers — used by nowplaying.ts and player.ts
  scripts/stream-audio.ts      shared live-stream engine (HLS first with a one-shot MP3 fallback,
                               play/stop, ?t= cache-bust, Web Audio
                               analyser → --efm-* vars, effects gating, window.__efmAudio bridge)
                               — used by PlayerCard.astro and player.ts
  scripts/nowplaying.ts        home now-playing card + recently played + RAF progress bar
  scripts/player.ts            Web Player page driver (data-np bindings, stream picker: HLS +
                               station.mounts, MP3-only .pls/.m3u, pop-out, history, volume/mute)
  scripts/effects.ts           music-reactive visual effects (spring physics, album-art theming,
                               OKLCH colour extractor, effects master toggle)
  scripts/stats.ts              station stats section: fetch/render, hand-rolled SVG charts,
                               top-tracks/top-artists drill-down (no chart libraries)
  scripts/events.ts             /events live driver: polls the Euphoric Events station's
                               PUBLIC schedule API and hydrates EventStatus (ON AIR card +
                               "On the Calendar" upcoming list); config override wins
  lib/azuracast.ts             TS types + URL helpers
  lib/player-data.ts           pure helpers (formatting, ad/break filter, mounts → stream/picker options,
                               .pls/.m3u builders) — imported by node:test straight from source
  lib/version.ts               version + sha for footer
  lib/stats.ts                  TS types for the /stats/* payloads (kept in sync with server/stats.mjs)
  styles/tokens.css            centralised CSS colour tokens (brand palette + semantic roles)
  components/*.astro            includes Stats.astro (stats section skeleton, hydrated by
                               scripts/stats.ts)
  components/EventsHero.astro, EventsHowItWorks.astro, EventsServices.astro,
    EventStatus.astro, EventInquiryModal.astro
                               /events page components; EventInquiryModal (home page only,
                               "Plan an event") posts to the /contact/event relay;
                               EventStatus renders off-air/on-air/calendar blocks hydrated by
                               scripts/events.ts from the events station's schedule ("~"
                               helper playlists hidden, lib/event-schedule.ts) — a
                               non-null site.events.status.current still overrides it
shared/                        files BOTH sites use: nav.json (top-bar items) + efm-bar.css (its
                               styles). The portal builds from music/ only, so it keeps byte-for-
                               byte copies in music/src/shared/ — after editing run
                               `node shared/sync.mjs`; test/shared-drift.test.mjs (pnpm test:site,
                               CI) fails on any drift, incl. tokens.css vs music/src/app/tokens.css
public/
  fonts/                       Begaron (Euphoric) + Cortado Script (FM)
  favicon.svg
server/                        efm-requests Node sidecar — shared pending song-request queue
                               PLUS full-time station stats aggregation/backfill (/stats/*)
  index.mjs                    zero-dep HTTP service (pending list, rate limiting, pruning);
                               wires in stats.mjs's handler ahead of its own 404 fallthrough
  stats.mjs                     station stats: 30s listener sampling, watermarked play
                               ingestion off the nowplaying poll, full-history backfill via
                               AzuraCast's auth-only history API (AZURACAST_API_KEY, never
                               exposed to clients), /stats/* endpoints (summary, listeners,
                               track, artist, health)
  index.test.mjs               test suite (run with `pnpm test` via node:test)
  stats.test.mjs                stats.mjs test suite (backfill idempotence, timezone bucketing,
                               endpoints, XSS sanitisation, persistence)
  Dockerfile                   separate image: ghcr.io/jason-tucker/euphoricfm-website-requests
Dockerfile                     multi-stage: pnpm build → caddy static
Caddyfile                      iframe-safe CSP, runtime-config endpoint, reverse-proxy rules,
                               tickets.euphoric.gg second virtual host
docker-compose.yml             efm-web (Caddy) + efm-requests + watchtower
.github/workflows/build-and-publish.yml
                               parallel jobs: `build` (site) + `build-requests` (server sidecar)
```

### Cross-repo operational dependency

The Caddyfile serves a second virtual host (`{$TICKETS_GG_HOSTNAME:tickets.euphoric.gg}`) that reverse-proxies to `tickets-web:3000` on the shared `efm-public-net` Docker network. This is the **euphoric-tickets-web** app. Both stacks must be on `efm-public-net` for the proxy to resolve. DNS for `tickets.euphoric.gg` must point directly at the VPS IP with Cloudflare proxy **off** (same CEF iframe constraint as `info.euphoric.fm`). The `.fm` sibling (`tickets.euphoric.fm`) goes through the existing cloudflared tunnel and is NOT served by this Caddy.

## Stack (locked)

- Astro 7 (static, no SSR) · Tailwind 4 · TypeScript strict
- Caddy 2 binds 0.0.0.0:80+443 directly and terminates TLS via Let's Encrypt — no cloudflared, no Cloudflare proxy (in-game CEF iframe compatibility; see Rule 4)
- pnpm 10 · Node 24
- Watchtower for auto-deploy on new GHCR images

## Deployment

`main` → CI builds + pushes `ghcr.io/jason-tucker/euphoricfm-website:latest` (site) and
`ghcr.io/jason-tucker/euphoricfm-website-requests:latest` (server sidecar) in parallel jobs →
watchtower (in compose) auto-pulls within ~60s. Push to `main` → live in ~60–90s. Public ingress is
Caddy 2 binding 0.0.0.0:80+443 directly and terminating TLS via Let's Encrypt — no cloudflared,
no Cloudflare proxy (in-game CEF iframe compatibility; see Rule 4). The footer of every page
displays `v<package.json version> · <short SHA>` so you always know which build is running.

## Build and dev commands

| Command | What it does |
|---|---|
| `pnpm dev` | `astro dev` — local dev server |
| `pnpm build` | `astro build` — production static build |
| `pnpm preview` | `astro preview` — preview the production build locally |
| `pnpm test` | `node --test server/*.test.mjs` — server sidecar test suite (node:test, zero deps) |
| `pnpm test:site` | `node --test test/*.test.mjs` — dist/ checks (needs `pnpm build`), shared top-bar drift checks, player helper tests |
| `pnpm sync:shared` | copy `shared/nav.json` + `shared/efm-bar.css` into `music/src/shared/` (the portal's copies) |
| `sh test/caddy-player.sh` | Caddy serves /player/ as the player (not the SPA fallback), /player → 308 (needs `pnpm build` + docker) |

There is **no `typecheck` script** in `package.json`. Type-checking runs as `pnpm exec astro check`. CI runs it with `continue-on-error: true` — type errors warn but do not fail the build.

## AzuraCast specifics

- Station shortcode: `euphoricfm`. The numeric internal ID is `1`, surfaced in
  request URLs (e.g. `/api/station/1/request/<id>`) — don't hardcode `1`, use
  `request_url` from the requests endpoint payload instead.
- Second station: shortcode `event` ("Euphoric Events") — carries event
  programming. Its `GET /api/station/event/schedule` is PUBLIC (CORS `*`) and
  feeds the /events calendar directly from the browser (`scripts/events.ts`,
  config in `site.events.station`); no key, no proxy, CSP already allows
  euphoric.fm. Its public player lives at https://euphoric.fm/public/event.
- The `now_playing` object includes `sh_id` (unique per playback), `played_at`
  (unix seconds), `duration`, and `elapsed`. Use `played_at` + `duration` for
  client-side progress interpolation, and `sh_id` for track-change detection.
- Listener count is `listeners.current`. History is `song_history[]`.
- The full history endpoint (`GET /api/station/<station>/history`) is **auth-only**
  (403 without an `X-API-Key`) — full-time station stats therefore flow through
  the `efm-requests` sidecar (`server/stats.mjs`), which holds
  `AZURACAST_API_KEY` server-side and backfills history there; it degrades
  gracefully to live-only accumulation with no key. The frontend never calls
  AzuraCast's history endpoint directly — it consumes same-origin `/stats/*`
  (Caddy reverse-proxies to `efm-requests:3000`, same pattern as `/requests/*`).

## Discord webhooks

The "contact us" form (and the /events inquiry form) POST to a Discord webhook. Song
submission is NOT a form any more: the "Submit music" button opens the portal at
music.euphoric.fm, and `/music` 302-redirects there (see the Caddyfile "Music portal entry"
block). The contact/event webhook is
**server-side only** (see Rule 7): the modals POST to `/contact/*` on the same origin and the
`efm-requests` sidecar relays to Discord from `DISCORD_CONTACT_WEBHOOK`. Nothing about Discord
reaches the static build or the browser. Match the embed shape that AzuraCast's existing button uses —
`username`, `avatar_url`, `thread_name`, `embeds[{ title, description, fields,
color, timestamp, footer }]` — so the team's existing Discord thread routing
keeps working.
