# CLAUDE.md — favoritespage-app (app.favoritespage.us)

Runbook for Claude Code. Read this before touching anything.

## What this is

Multi-user favorites/speed-dial page. One Cloudflare Worker serves a static
single-file HTML app and a tiny token-authenticated state API backed by
Workers KV. No framework, no build step, no database, no accounts or login
UI. Keep it that way. Sync is the PAID tier (Favorites Pro, $3/yr): tokens
are issued by favoritespage.us, a separate Worker in its own repo
(MichalAFerber/favoritespage) sharing this KV namespace — see below. The app
without a token is the free tier and must stay fully functional.

- **Live URL:** https://app.favoritespage.us — moved from `favorites.mykk.us`
  2026-08-25 (owner ruling). The old host is retired: its DNS was gone by
  2026-09-13, and the owner accepted the early retirement.
- **Marketing site:** https://favoritespage.us (repo MichalAFerber/favoritespage)
- **Worker name:** `favoritespage-app` — renamed from `favorites-mykk-us` with the
  host move. (This line previously read `favorites`, which was never the deployed
  name.) Both bound the same KV namespace, so the rename moved no data.
- **Cloudflare account:** TechGuyWithABeard (`8a0d49b1f3fdcdadec135562ec8a4fdc`)
  — the CF credentials on this machine can see multiple accounts (GEA LLC,
  ThompsonBlack LLC). **Only ever operate in the TGWAB account.**
- **KV namespace:** `favorites-state` (`71257de3aef04824ad72e7597d0ed8ac`),
  binding `SHORTCUTS_KV`. Keys: `token:<sha256(token)>` → userId (auth), and
  `state:<userId>` → that user's document.
- **Custom domain:** provisioned via `custom_domain = true` route in
  wrangler.toml. DNS + cert are managed by the deploy. Do not create DNS
  records manually.

## Repo layout

```
favorites/
├── public/
│   ├── index.html    # the entire frontend (HTML+CSS+JS, single file)
│   └── _headers      # noindex, and the Content-Security-Policy
├── worker.js         # /api/state handler + auth
├── issue-token.sh    # issue / map / revoke per-user sync tokens
└── wrangler.toml     # bindings, assets dir, custom domain route
```

Static assets are served before the Worker is invoked. `worker.js` only ever
sees requests that don't match an asset — in practice, `/api/state`.

## API contract (do not break)

```
GET  /api/state   Authorization: Bearer <user's token>
  → 200 JSON document or literal `null` if never synced
PUT  /api/state   Authorization: Bearer <user's token>, body = JSON ≤ 100 KB
  → 200 {"ok":true}
  → 400 bad json | 401 bad/missing token | 413 too large
GET  /icon?host=<hostname>   (unauthenticated — serves <img> tags)
  → always 200 image: Dashboard Icons → DuckDuckGo favicon → site
    /favicon.ico → generated letter-avatar SVG. 400 for non-hostname
    input. Edge-cached; never 404s (that's the point — no console noise).
```

The token is the entire identity: the Worker hashes it (SHA-256), looks up
`token:<hash>` in KV to get the userId, and reads/writes `state:<userId>`.
There is no other user management — issuing a token creates a user.

Licensing Worker (favoritespage.us — repo MichalAFerber/favoritespage, its
own CLAUDE.md is the authority): shares this KV namespace and writes
`token:<hash>` → `u<10 hex>` mappings when it mints a Pro license (the
license key is the token), deleting them on cancellation or expiry —
never `state:*`, so a resubscribe resumes with every favorite intact. Expect
that key shape when inspecting the namespace. Its free-signup endpoint is
retired; tokens now come from Stripe checkout ($3/yr, 30-day trial) or from
issue-token.sh here.

State document shape (per user):

```json
{
  "shortcuts": [{ "id": "sc_...", "name": "GitHub", "url": "https://github.com", "iconUrl": "https://…/icon.png", "page": "homelab" }],
  "settings": { "theme": "dark", "wallpaperUrl": "", "wallpaperUrlMobile": "", "bgColor": "", "searchUrl": "", "pageSort": { "homelab": "manual" } },
  "updatedAt": 1751600000000.42,
  "seen": { "k3f9x2ab": 1751600000000.42 }
}
```

`settings.pageSort` maps a page name to `"manual"`; pages absent from it
render alphabetically. In manual mode the stored array order (per page) is
the source of truth and drag-reordering rewrites it.

`iconUrl` is optional — when present it overrides the favicon service for
that shortcut. `page` is optional — it assigns the shortcut to a named page
(lowercase-normalized) shown via `?p=<page>` in the UI; absent means the
main page.

Conflict model: every write is preceded by a read, and `merge()` combines the
two when both changed. For each shortcut and each setting, the side that
changed it since the last sync wins; if both did, the newer `updatedAt` does.
A device that gets a key adds its own shortcuts to what the server holds, and
never writes before it has read with that key. Until 2026-12 this was
last-write-wins on the whole document, and a new device could replace every
synced favorite with its own empty list.

The rule above all others: no path may leave a person with fewer favorites
than they had, without a word. When the page can't tell, it keeps both sides,
even though a deleted favorite may then come back.

KV can serve a copy a minute old or more, so two devices edited in the same
minute can each write without having seen the other. The later write replaces
the earlier one on the server, and that is not limited to one edit: if a new
device writes before it can see another's list, it is that whole list. The
device whose write was replaced still has everything, and puts it back the
next time its page is opened or looked at. So does a device that only read the
lost favorite, also when the server itself went back to an older document (an
old open tab, or a restored backup). When the server's copy has nothing new to
that device, it waits until two minutes after its own last sync: sooner, that
copy may only be an old one from a cache. Until then the server and the other
devices are missing it, and if that browser's data is cleared first, it is gone.
Only a store that is not eventually consistent (a Durable Object) removes that.

`seen` is how the page can tell. It maps each browser (a random label, made
with the key) to the `updatedAt` of the last write by that browser that the
document includes. If the server's `seen` lacks a write this device knows of,
that write was replaced, so the page merges instead of taking the server's
copy. Never compare `updatedAt` across devices for this: clocks differ. A page
from before 2026-12 hands `seen` on without adding its own write, which
`received()` notes under `"-"`.

Two things would break `seen`, so the page guards them:

- Two browsers with one label: a copied profile, or a browser restored from a
  backup. Each keeps the time of its own last write (`sent`), and when the
  server shows a later one under its label, `rename()` gives it a new label.
  Labels are never removed; each adds about 40 bytes.
- A label's time going down, after a clock is set back. `later()` times a write
  after everything the document holds. The random fraction keeps two browsers
  that still share a label from choosing the same time.

Do not go further: no CRDTs, no per-item
versioning, and no change to the other fields, because older open pages still
read and write them. `test/sync.test.mjs` checks all of this in CI.

The client keeps the server's last seen document beside the token
(`favorites:sync` = `{ token, me, sent, base, at, prev, since }`), so it writes only when
something changed and ignores an old copy from a KV cache. `me` is this
browser's label in `seen`, and `sent` the time of its last write; `at` is when
`base` last changed; `prev` is an earlier `base`, set at `since`, for merging
with a write that crossed one of ours. An exported file has only `shortcuts` and
`settings`.

The sync token lives only in device-local storage on the client and is
intentionally excluded from the synced document. Keep that separation. The
client always talks to its own origin (`location.origin + "/api/state"`) —
there is no endpoint setting.

## Deploy

```bash
cd favorites
wrangler deploy
```

The repo is also connected to the Worker via Workers Builds (Git
integration): every push to `main` after the connection triggers a build
that runs `npx wrangler deploy`. The build's **root directory must be
`favorites`** — the wrangler config is not at the repo root. Note that
connecting the repo does not build retroactively; only pushes made after
the connection fire builds.

The marketing Worker deploys from its own repo
(MichalAFerber/favoritespage), not from here.

## Users and tokens

All from `favorites/` (scripts shell out to wrangler):

```bash
./issue-token.sh alice              # new user: generates + prints a token, stores its hash
./issue-token.sh alice --existing   # map a token already on devices (paste, silent)
./issue-token.sh --revoke           # revoke a token (paste, silent); state doc survives
```

The printed token is shown once and never stored server-side — hand it to the
user for their password manager; they enter it on each device (Settings →
Sync). Rotation = issue a new token for the same userId, then revoke the old
one; state is untouched because it keys on userId, not the token.

## Verify after deploy

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://app.favoritespage.us/            # 200
curl -s -o /dev/null -w '%{http_code}\n' https://app.favoritespage.us/api/state   # 401
curl -s -H "Authorization: Bearer $TOKEN" https://app.favoritespage.us/api/state  # JSON or null
```

## Ops

```bash
wrangler tail                                                                                 # live logs (the Worker named in wrangler.toml)
wrangler kv key list --namespace-id 71257de3aef04824ad72e7597d0ed8ac --remote                 # list users + token hashes
wrangler kv key get "state:<userId>" --namespace-id 71257de3aef04824ad72e7597d0ed8ac --remote # inspect a user's state
wrangler kv key delete "state:<userId>" --namespace-id 71257de3aef04824ad72e7597d0ed8ac --remote # wipe one user (their clients re-seed on next push)
```

Keep `--remote`: wrangler 4 runs `kv key` commands against local storage
without it, so a list returns `[]` and a delete changes nothing on Cloudflare.

KV free tier allows 1,000 writes/day across all users — a handful of active
users is fine; watch this before inviting more.

## Frontend conventions

- Single file. Inline CSS + JS. No bundler, no npm, no CDN dependencies —
  with one deliberate exception: a small inline `<script>` in `<head>`
  that loads the self-hosted Plausible instance (`plausible.tgwab.us`)
  for privacy-friendly, cookieless analytics, but only when
  `location.hostname` is `app.favoritespage.us`, so self-hosted copies send
  it nothing. Do not remove it as "a CDN dependency"; it is intentional.
  There is no Google Analytics. It is the manual version on purpose: every
  tile is one person's own favorite, so no address, `?p=` page name, or
  referrer may reach Plausible. Never load an `outbound-links` or
  `file-downloads` version. `test/analytics.test.mjs` checks this in CI.
- `public/_headers` names the inline `<script>` and `<style>` blocks by hash.
  After any edit inside one, put its new hash there, or browsers refuse the
  block and the page is blank; `node test/harness.mjs` prints it. A `style=` or
  `onclick=` attribute, or a new outside host, is refused too. `_headers` says
  why each loose part of the policy is there.
- `package.json` is CI tooling only (ESLint, Playwright): `npm ci`, then
  `npm run lint` and `npm test`. Nothing in it ships.
- All state mutations go through `persist()` — never call the cache or sync
  layer directly from a handler.
- Tile icons come from the Worker's same-origin `/icon?host=` proxy
  (Dashboard Icons → DuckDuckGo → site favicon → letter-avatar SVG), so the
  Dashboard Icons slugs are tried most-specific first: a small host alias
  map (gmail, outlook, admin-center), the slugified shortcut NAME (the
  client sends `n=` — "Google AI Studio" → google-ai-studio, the strongest
  signal for products under paths), `<brand>-<subdomain>` (google-calendar,
  proton-mail), true middle labels (console.firebase.google.com →
  firebase), then the bare brand — never generic before specific, or
  every Google product tile shows the G. Each slug is tried against the
  native Dashboard Icons repo, then selfh.st's (both on jsdelivr). Bump the `v=` in the icon URLs
  (worker cacheKey + index.html img src) when resolution logic changes;
  icons are cached for days at the edge and in browsers. The
  client never talks to third-party icon services and never logs 404s. The
  DuckDuckGo step is a privacy choice — do not swap it for Google's favicon
  service. `img.onerror` keeps the client-side letter avatar as the
  offline fallback. A shortcut's optional `iconUrl` overrides the proxy
  entirely (icons8, simpleicons, any image CDN).
- Wallpaper renders `cover` / `no-repeat` / `center` / `fixed` — it fills
  the viewport (cropping overflow) now that each device class can have a
  properly shaped image. Viewports under 800px use
  `wallpaperUrlMobile` when set (falling back to the desktop wallpaper),
  via a matchMedia listener so rotation/resize re-applies live.
- Page must remain fully functional with sync unconfigured (local-only mode).
  That local-only mode IS the free tier: the Settings → Sync hint links
  favoritespage.us (Favorites Pro, $3/yr) as the only place a token comes
  from now. Keep it a one-line hint — this instance is noindex and not a
  storefront; the marketing host is.
- Multiple pages: `?p=homelab` filters the grid to that page's shortcuts; no
  param = main page. Filtering is display-only — pages live inside the one
  synced document, and page names are normalized to lowercase.
- Device-local storage holds exactly three things, none of them synced: the
  sync token, sync's own record of what the server held (see the conflict
  model), and the default page (which page
  a bare URL opens; explicit `?p=` always wins, and the Home chip links to `?p=`
  as the escape hatch). Keep it that way.
- Sort is per page: alphabetical by default, `"manual"` via the header
  toggle. Manual mode = long-press lifts a tile, drag reorders, release
  without movement opens the edit dialog. Drag listeners go on `document`
  while lifted — moving the tile in the DOM releases pointer capture, so
  capture cannot be used.
- Settings → Data: Export downloads the state JSON; Import merges (never
  replaces) a favorites JSON or a Netscape bookmarks HTML (folders become
  pages); http(s) and file:// addresses kept, every other one skipped, since a
  `javascript:` tile would run here and could read the key; deduped on
  (url, page), and aborts if the merged doc would exceed the 100 KB cap.
- `file://` favorites are first-class: `normalizeUrl` converts pasted local
  paths (`C:\…`, `\\server\share`, `/home/…`) to file URLs, file tiles show a
  folder glyph on the avatar color, and clicking one copies the URL with an
  explanatory toast — browsers refuse file:// navigation from https, so the
  copy IS the feature (the href stays real for right-click and local-links
  extensions). The click handler calls `stopPropagation()` so no
  document-level click listener ever sees local paths — keep it that way.
- Tile labels clamp at two lines (`-webkit-line-clamp: 2` +
  `overflow-wrap: anywhere`), full name in the label's `title`.
- Long-press = edit/delete. Pointer Events, 500 ms threshold, 10 px move
  tolerance. Native `confirm()` is banned (breaks in sandboxed iframes);
  destructive actions use two-tap confirm. The `contextmenu` handler must
  never cancel the long-press timer for touch — Android fires contextmenu
  at ~500 ms and would race it.
- Wallpaper URL is escaped via `cssUrl()` before hitting `background-image`.
  Any new user-supplied string that touches CSS or HTML gets the same
  treatment.
- Search box: Enter opens `settings.searchUrl` in a new `noopener` tab, then
  reloads the page. `%s` in the value is the encoded query (appended when
  there is no `%s`); blank means the default, `https://degoog.org/search?q=%s`.
  The value is synced, so it can arrive from sync or old local storage
  holding anything: `fillSearchUrl()` re-checks at use that the result is an
  http(s) URL and falls back to the default otherwise. Keep that check — the
  Settings dialog refusing a bad value on save is not enough. Never hardcode
  a private or LAN-only search host; this app is public.
- The search box takes focus on load on desktop only (fine pointer with
  hover, nothing else focused, no dialog open). On a touch device the
  keyboard would cover the grid on every load, and the page reloads after
  every search. `/` focuses it everywhere.

## Guardrails

- **No CORS headers.** Same-origin by design. If a request needs CORS, the
  architecture is wrong — stop and flag it.
- Never commit or echo a sync token. Plaintext tokens exist only in users'
  password managers and devices; the server stores only SHA-256 hashes.
- Don't touch zones/DNS outside `favoritespage.us` (`app.favoritespage.us`
  is inside it).
  Never operate in the GEA or ThompsonBlack accounts.
- Don't add auth complexity (OAuth, accounts, sessions, login UI). Per-user
  bearer tokens are the design, not a placeholder. The one sanctioned
  issuance path besides `issue-token.sh` is the Favorites Pro license mint in
  MichalAFerber/favoritespage, whose license key is the token. Don't add
  account features on top here.
- 100 KB PUT cap (per user) stays. If a user's state outgrows it, that's a
  design conversation with the owner, not a limit bump.
- Ask before: deleting the KV namespace, changing the route/domain, or
  revoking/rotating another user's token.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| 401 for one user | Their token has no KV mapping — revoked, never issued, or pasted with whitespace. Re-issue with `./issue-token.sh <userId>` or re-map with `--existing`. |
| 401 for everyone | Token mappings gone from KV (namespace wiped?). Check `kv key list --remote` for `token:` keys. |
| Domain not resolving | Route missing — check `wrangler deploy` output created the custom domain; zone must be favoritespage.us in the TGWAB account. |
| "Push failed" in UI, tail shows 413 | That user's state > 100 KB. Find what bloated it (`kv key get "state:<userId>" --remote \| wc -c`) — likely a data-URL pasted as wallpaper or icon. |
| Edits from one device are missing on the others | Two devices of the *same user* wrote within about a minute, and the later write replaced the earlier one (see the conflict model). Open the page on the device that made the edits: it puts them back. Different users can never affect each other's documents. |
| Icons blank | DuckDuckGo icon service hiccup or new TLD — fallback avatar should show; if not, check `img.onerror` wiring. Or the shortcut's `iconUrl` override points at a dead image. |
