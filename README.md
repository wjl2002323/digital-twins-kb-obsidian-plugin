# Twins KB Sync — Obsidian plugin

Sync a Digital Twins KB with an Obsidian vault and read it as plain notes —
wikilinks, graph, and backlinks all work natively. Same sync engine as the
`kb` CLI (shared verbatim — see **Architecture** below), and **bidirectional** (v1.5): pull brings cloud
changes down, push sends your new and edited local files up. Cloud is still
the source of truth for pull — a local edit to a page the cloud also changed
is a conflict on push (your file and the sync journal are left untouched;
pull first, then push again) or backed up to `.kb/bak/` before the cloud
version wins on pull. `sources/` is also organized locally into topic
folders that mirror the web KB's own grouping — see **Topic folders** below.
As of 0.4.2, syncing is **ambient by default** — pull runs on an interval and
push runs quietly a moment after you stop editing; see **Ambient sync**
below (and its off-switches) if you'd rather drive it by hand. As of
**0.5.0**, you can also sync into a **folder inside the vault** instead of
taking over the whole thing — see **Sync into a folder** below.

## Install

The canonical install home is the **public release mirror**
[`wjl2002323/digital-twins-kb-obsidian-plugin`](https://github.com/wjl2002323/digital-twins-kb-obsidian-plugin) —
every plugin release is version-tagged there (e.g. `0.6.0`) with `main.js` +
`manifest.json` attached as assets. Submission to the Obsidian community
plugin directory is in progress; once published, installing becomes
Settings → Community plugins → Browse → search "Twins KB Sync". Until then,
two ways in:

### Via BRAT (recommended for now)

[BRAT](https://github.com/TfTHacker/obsidian42-brat) ("Obsidian42 - BRAT")
installs and auto-updates plugins straight from a GitHub repo's releases,
without waiting on the community store.

1. Install **"Obsidian42 - BRAT"** from Obsidian's Community plugins store
   (Settings → Community plugins → Browse), and enable it.
2. BRAT settings → **Add beta plugin** → enter:
   `wjl2002323/digital-twins-kb-obsidian-plugin`.
3. BRAT reads the latest version-tagged GitHub Release there and installs
   its `main.js` + `manifest.json` assets (and `styles.css` if the release
   ships one). Future releases update the same way automatically; check
   BRAT's own docs for the exact auto-update cadence and any manual "Check
   for updates" step.
4. Obsidian → Settings → Community plugins → enable **Twins KB Sync**.

### Manual (download from a Release)

1. On GitHub, open the mirror repo's **Releases**, find the latest version
   tag, and download **`main.js`** and **`manifest.json`** (and
   `styles.css`, if present) from its assets.
2. Copy them into your vault at `<vault>/.obsidian/plugins/twins-kb-sync/`.
3. Obsidian → Settings → Community plugins → enable **Twins KB Sync**.

### From source (dev / dogfood)

1. `npm install && npm run build` at the plugin root → produces `main.js`.
   (In the release mirror this builds standalone from the vendored
   `engine/`; in the development monorepo it resolves the shared engine
   from the `kb` CLI's directory.)
2. Copy **`main.js`** + **`manifest.json`** into your vault at
   `<vault>/.obsidian/plugins/twins-kb-sync/`.
3. Obsidian → Settings → Community plugins → enable **Twins KB Sync**.

### After installing, any method

1. Open its settings: set the **server**, your **twin slug**, then **sign in**.
2. Run **Sync** once (ribbon icon, or command palette → "Twins KB: Sync
   now") to bring the KB in for the first time. After that, pull and push
   both keep themselves current on their own — see **Ambient sync** below.

Requires Obsidian **1.11.4+** (for the OS-keychain `secretStorage` API). Works
on desktop and mobile.

## Requirements and disclosures

- **Account required.** The plugin is a sync client for a Digital Twins KB
  (Co Platform) server and does nothing without one: you sign in to the
  server configured in Settings and sync against your own twin's knowledge
  base there. Accounts are created on the server (default:
  <https://digital-twins-kb.vercel.app>), not inside the plugin.
- **Network use.** The plugin talks to exactly one host: the server URL you
  set in Settings (default `https://digital-twins-kb.vercel.app`). Every
  request goes through Obsidian's `requestUrl` API. No other endpoints, no
  CDN fetches, no third-party services.
- **Your notes leave the device — that is the point.** Push uploads the
  files under the plugin's sync scope to your knowledge base on that
  server; pull downloads them back. Nothing outside the sync scope is read
  or sent.
- **No telemetry.** No analytics, crash reporting, or usage tracking of any
  kind. The only network traffic is the sync operations themselves.
- **Credentials** live in Obsidian's OS-keychain-backed `secretStorage`,
  never in the vault or `data.json` (details under **Safety** below).
- **The server side is a hosted service** whose source is not in this repo.
  This repo contains the complete source of the plugin itself, including
  the shared sync engine it bundles, vendored at `engine/`.

## About this repository

This is the plugin's **release mirror**: development happens in a monorepo
(`digital-twins-kb`, where the plugin lives alongside the server and the
`kb` CLI that shares its sync engine), and every plugin release exports a
fresh snapshot here — `manifest.json` at the root, the engine vendored at
`engine/`, and a version-tagged release built by this repo's own CI. The
`main` branch is force-pushed on each release, so don't base long-lived
branches on it. Bug reports and feature requests are welcome in this
repo's Issues.

## Sync into a folder (recommended for existing vaults)

By default the plugin syncs into the **whole vault** — every KB page lands
at the vault root. If this vault already holds other notes, set **Settings
→ Sync folder** (e.g. `Twins KB`) **before your first sync** — every page,
plus the plugin's own `.kb/` state, then lives entirely under that folder
instead.

- **Self-contained, portable**: `<folder>/.kb/state.json`,
  `<folder>/.kb/bak/`, and `<folder>/.kbignore` all live *inside* the sync
  folder — exactly like a directory the `kb` CLI
  initialized with `kb init <dir>`. The CLI has always had this; the plugin
  didn't, until **0.5.0**. A pre-existing note at the vault root (or
  anywhere outside the folder) is invisible to scan/pull/push — it's never
  read, never touched, never counted.
- **Change-after-sync policy**: editing the folder *after* a journal
  already exists is allowed — nothing is ever moved automatically, so it's
  never destructive — but the *next* sync starts a fresh journal in the new
  folder; your previously-synced files stay exactly where they are, now
  untracked. Run **Resync** afterward if you want the new folder to pick
  them back up.
- Leave it empty for the original whole-vault behavior. Every install
  before 0.5.0, and every install that never touches this setting, is
  completely unaffected — this is opt-in, not a migration.

## What it does

- **Commands:**
  - `Pull now` — cloud → local (cloud wins on a conflict; your edit is backed
    up to `.kb/bak/` first).
  - `Push local edits` — local → cloud: sends new and modified local files up.
    Never deletes cloud pages. A page changed on both sides is reported as a
    conflict (your file and the journal are left alone) with a "run Pull
    first" hint; system files (`CLAUDE.md`, `_index.md`, …) are always
    skipped — the server refuses them anyway, a pull refreshes your local
    copy. **v0.6:** a Markdown file whose frontmatter has no `visibility:`
    key is also skipped by default — the server would otherwise default it
    to guest, i.e. **publicly visible**. Add `visibility: owner|guest` to
    the file (the status bar ⚠ / Activity panel lists which files need it),
    or flip the Advanced setting "Push files without visibility frontmatter"
    if you really want them pushed as-is. Non-Markdown (code) files carry no
    frontmatter by design and are unaffected.
  - `Sync now` — pull, then push, in one step (also what the ribbon icon
    does). Freshly-pulled bases minimize conflicts.
  - `Status (dry run)` / `Resync (rebuild baseline)` — unchanged from v1.
  - `Check integrity` / `Check integrity (fix)` — detects local edits to
    server-owned files (the ones push already refuses to send) and, with
    `(fix)`, restores them from the cloud — your local copy is backed up to
    `.kb/bak/` first. Also reports (report-only, never touched by `(fix)`) a
    **placement audit**: tracked files missing from where they should be, and
    stray copies left behind at a page's old physical location (usually a
    Resync orphan — see **Topic folders** below).
- **History (v0.7):** your twin's knowledge base keeps a git-style history
  server-side, and the plugin is a window into it. The Activity panel shows
  the commit timeline — librarian filing rounds, web uploads, deletes,
  reverts, other devices' pushes (your own machine's routine pushes are
  collapsed into one line) — plus a **"What changed in the cloud"** digest
  after any pull that brought something down, so changes arrive *explained*,
  not just detected. Right-click any synced note (or run **"View history for
  current file"**) for that page's own trail: line-by-line diffs per commit,
  and a **Revert** button that undoes a commit through the same
  safety-guarded engine as the web admin — pages you've edited since are
  skipped, never overwritten, and a quiet pull lands the reverted state in
  your vault right away.
- **Settings tab:** Sync (Pull / Push / Sync buttons) and Check integrity
  (Check / Check & fix buttons), alongside sign-in, auto-sync, and auto-push.
  **v0.6:** the Twin dropdown labels twins you don't own as **view-only**
  (Pull works; Push and folder moves are refused by the server there), and
  pulling a view-only twin with **no Sync folder set** asks for one explicit
  confirmation first — it would write that twin's whole KB into your vault
  root, mixed with your own notes. Set a Sync folder to skip the question.
- **Auto-sync:** every N minutes (0 = manual; default **5**) — pull-only. See
  **Freshness** below for what happens between intervals.
- **Auto-push:** on by default — uploads your edits ~45s after you stop
  typing. Check integrity stays a manual, explicit action always. See
  **Ambient sync** below.
- **Local-only notes are always kept** — nothing is ever deleted without an
  explicit action (push itself never deletes cloud pages either).

## Ambient sync

As of 0.4.2, sync is on by default in both directions — you shouldn't need to
click anything after the first `Sync now`:

- **Pull** happens on the **Auto-sync** interval (Settings → Auto-sync,
  default **5** minutes) plus the focus-triggered check described under
  **Freshness** below.
- **Push** happens **quietly** — editing a file (modify, create, or rename)
  under Obsidian's watch arms a debounce; once you've gone **~45 seconds**
  without another such edit, the plugin uploads what changed. A fresh burst
  of edits keeps pushing that moment out, so it fires once you've actually
  stopped, not on a fixed clock. Deleting files alone never arms it — push
  never deletes cloud pages, so there'd be nothing to send.
- **It never interrupts you.** An ambient push runs silently: no toast for a
  routine upload, a conflict, a held file, or a skipped system file — all of
  that lands in the status bar glyph (✓ / ⚠) and the **Activity** panel (click
  the status bar) instead, same as any other sync. The one exception is a
  signed-out session — that needs your attention (re-sign-in), so it still
  shows a Notice. **Conflicts are never overwritten**: the same "cloud wins,
  your edit is backed up to `.kb/bak/`" rule applies whether you pushed by
  hand or the debounce did it for you.
- **Off-switches**, independent of each other:
  - **Settings → Auto-sync → 0** turns off the pull interval (manual `Pull
    now` / `Sync now` only; the focus-triggered check also stops, see
    **Freshness**).
  - **Settings → "Auto-push local edits" toggle** turns off the debounced
    push entirely (manual `Push local edits` / `Sync now` still work).
  - If you had auto-sync set to manual (0) before 0.4.2, upgrading turns it
    on (default 5) exactly once — a value you explicitly set back to 0
    *after* upgrading is a real choice and stays put. Auto-push starts ON
    for everyone (new field, no prior setting to preserve).
- **Single-flight, always** — an ambient push never runs while a manual
  pull/push/sync (or another ambient push) is already in flight; it simply
  waits for the next quiet period.

## Freshness

How quickly do web-side (Co Platform) changes show up in your vault?

- **Auto-sync interval** (Settings → Auto-sync, N minutes, 0 = off) — the
  baseline: a full pull every N minutes, no matter what.
- **Focus-triggered check** — when auto-sync is on, switching back to
  Obsidian (the app window regains focus) also fires one cheap manifest
  check (a single lightweight request, no page bodies) — no more than once
  every 60 seconds. If the cloud has moved past what your vault has synced,
  it immediately runs a silent pull, so a change made on the web shows up in
  about a second after you switch back, not after the full interval elapses.
  This never fires in manual mode (interval = 0) — a manual-only setup stays
  fully manual.
- **Manual** — `Pull now` / `Sync now`, any time, regardless of auto-sync.
- There is no live push/websocket connection: the server does emit a
  best-effort realtime nudge on every committed page write (see
  `api/_lib/realtime.ts`'s `kb:<tenant_id>` topic), but nothing in the plugin
  subscribes to it yet — it's groundwork for a future listener. Every
  freshness path above is poll-based and degrades gracefully if a check
  fails (offline, signed out): the next interval pull still catches up.

**Manual verification:** open the same twin in a web browser (the Co
Platform admin UI) and in Obsidian side by side, with auto-sync on (any N >
0) in the plugin settings. In the browser, edit or delete a page. Switch
focus back to the Obsidian window (click into it, or alt-tab/cmd-tab to it).
Within a second or two you should see the status bar update (bottom right,
"Twins KB: …") and, if anything changed, a Notice toast — without having
waited for the auto-sync interval or clicking any sync button.

## Status bar & activity panel

The status bar item (bottom right, "Twins KB: …") is now glyph-prefixed —
**✓** (last completed sync was clean), **↻** (a sync is running right now),
or **⚠** (the last one left something worth a look: a conflict, a placement
hold, a placement override, or drift in a server-owned file). Click it any
time to open the **Activity** panel:

- **Last sync** — when, and the same plain-language summary the last Notice
  already showed you.
- **Needs attention** (only shown when there's something) — conflicts,
  placement holds/fallbacks, placement overrides, and system-zone skips, in
  plain language. A conflict (a page changed on both sides) gets two
  buttons: **Keep both** restores your backed-up edit as a new file next to
  the current one; **Keep mine** overwrites the current (cloud-won) file
  with your backed-up edit (it'll go out on your next push/sync). "Use
  cloud" needs no button — that's already what's on disk.
- **Backups (`.kb/bak/`)** — the newest 20 timestamped backups, each with a
  **Restore as copy** button, so you can always get an overwritten local
  edit back without digging through `.kb/bak/` by hand. Restoring never
  overwrites your current file unless you explicitly chose "Keep mine" on a
  conflict — a plain restore always lands as a new, separate file.

## Topic folders (virtual shelf)

`sources/` isn't one flat folder — it's organized locally into topic folders
that mirror the same grouping you see in the web KB's browse tree (the
"virtual shelf": the server never moves a page's real path, it just records
which folder it *displays* under). A source filed under "AI News" on the web
lands at `sources/AI News/<file>.md` here; move it to
`sources/ai agents/<file>.md` locally and sync, and the web regroups it too —
the file's identity, history, and every existing link into it are
unaffected. **Moving a file locally is a regroup, not a rename of the
underlying page.**

- **What you'll see**: a pull that places or re-places files reports `N
  moved into topic folders`; `Status (dry run)` previews pending moves before
  they happen, as `moved: from → to`.
- **Local moves → cloud regroup**: rename or drag a file to a different
  folder under `sources/`, then run `Push` or `Sync now`. The plugin detects
  it (the same filename disappeared from one spot and appeared in another)
  and posts the regroup to the cloud — you'll see a "move(s) synced to web
  groups" Notice.
- **Holds**: when a move can't be resolved safely, it is HELD, never guessed
  — e.g. two files ended up sharing a name, a file was dragged outside
  `sources/` entirely (a shelf can't represent that), or a leftover file
  looks like a stale copy of a page that's still correctly tracked
  elsewhere. Nothing is lost — the report/Notice says what to do next
  (usually: rename it, or move it back under `sources/`, then sync again).
- **Conflicts**: if the web regroups a page into a different folder at the
  same time you moved it locally, the web's regrouping wins (same "cloud
  wins" rule as content) and you'll see a Notice naming the file.
- **Pure regroups arrive live**: a *pure* regroup on the web — moving a
  source between folders with no content change — arrives with your next
  ordinary Pull (or the automatic focus-triggered check — see **Freshness**
  above), same as any other change. No Resync needed. (The server's
  change-tracking trigger watches `frontmatter.shelf` alongside content,
  path, deletion, visibility and type — see `sync-loop/PLAN.md`'s T9.4 row.)

**Manual verification**: on the web, move a source into a different topic
folder without editing its content. In Obsidian, run an ordinary `Sync now`
(or just wait for the next auto-sync / focus check) — the file should move
into the new topic folder locally, and the stale copy at the old folder
should be gone. (If `Check integrity`'s placement audit — see **What it
does** above — ever finds a leftover copy at the old location, that's the
"stray" finding it's designed to catch.)

## Safety

- **Your token is in the OS keychain** (`app.secretStorage`), **never in the
  vault** — so obsidian-git / Obsidian Sync never carry it. Only non-secret
  settings (server, slug, interval) live in the plugin's `data.json`.
- **Cloud wins on pull, local edits are never lost** — a conflicting local
  edit is copied to `.kb/bak/<path>/<timestamp>.md` before the cloud version
  lands; `Check integrity (fix)` does the same before restoring a drifted
  server-owned file.
- **Push never deletes cloud pages and never silently drops a conflict** — a
  page changed on both sides leaves your local file and the sync journal
  exactly as they were; the server is still the single source of truth for
  which paths are system-owned (the plugin's zone check is a courtesy
  precheck only, not the enforcement boundary).
- **Mass-deletion circuit breaker, path-collision guard, journal-loss
  recovery** (`Resync`) — all inherited from the shared engine.

## Architecture

The plugin is a thin Obsidian shell. All reconciliation logic lives in the
shared engine — `core.mjs` (pull), `push-core.mjs` (push),
`doctor-core.mjs` (check integrity) — plus `plan.mjs`, `push-plan.mjs`,
`ignore.mjs`, `bak.mjs` (the `.kb/bak/` layout — parsing + restore-path
planning for the Activity panel, sync-loop T10.3): pure, no Node APIs,
bundled in by esbuild. In the release mirror the engine is vendored
verbatim at `engine/` (see `engine/PROVENANCE.md` for the exact source
commit); in the development monorepo the same files live in the `kb` CLI's
`lib/` directory, shared by both frontends. `src/activity.ts`
(`ActivityModal`) is the status-bar click target — read-mostly glue, all its
parseable/plannable logic lives in `bak.mjs`, all its IO goes through
`ObsidianPlatform`'s `listBakFiles()`/`restoreBak()`. The Obsidian-specific IO is `src/platform.ts`
(`ObsidianPlatform`), which implements the same `Platform` contract the
CLI's `node-platform.mjs` does, over:
- **Vault adapter** (`app.vault.adapter`) — the only API that reaches `.kb/`;
- **`requestUrl`** — HTTPS without CORS, works on mobile (pull, push, and the
  integrity check all go through it — `readFile()`/`pushBatch()` are push's
  two additions to the contract; doctor needs none);
- **`crypto.subtle`** — SHA-256, desktop + mobile;
- **`app.secretStorage`** — the refresh token.

`src/freshness.ts` (sync-loop T7) is the plugin's own pure decision layer for
the focus-triggered check above — `shouldCheckNow()` (debounce + manual-mode
gate) and `hasFreshData()` (manifest `max_seq` vs. journal cursor) — kept
Obsidian-free so it's unit-testable without bundling `main.ts`'s UI glue.
`main.ts`'s `onWindowFocus()` wires it to a `registerDomEvent(window,
"focus", …)` listener plus `platform.manifest()` / `platform.loadState()`.

`src/ambient.ts` (sync-loop T10.2) is the same kind of pure, Obsidian-free
layer for auto-push — `QuietDebouncer` (tracks "has it gone quiet yet?",
fires `due()` true exactly once per quiet window) and `shouldAutoPush()`
(the enabled/signed-in/slug-set/not-busy gate), both unit-tested directly via
`test/ambient.test.mjs` with an injected clock, no real timers. `main.ts`'s
`setupAmbientPush()` wires it to `registerEvent(app.vault.on("modify"/
"create"/"rename", …))` (not `"delete"` — push never deletes cloud pages, so
a delete-only burst has nothing to send) plus a `registerInterval` poll that
calls `this.push({ silent: true })` when both the debouncer and the gate say
go.

`src/subfolder.ts` (sync-loop T10.4) is the pure prefix-mapping layer behind
**Sync into a folder** above — `normalizeBaseFolder()` (settings-tab input →
a safe folder path or `""`) and `toDiskPath()`/`fromDiskPath()` (REL ↔
vault-relative disk path). `platform.ts`'s `ObsidianPlatform` is the ONLY
caller: every single `vault.adapter` call in that file runs through
`toDisk`/`fromDisk` first, so the shared engine (`cli/lib/*.mjs`) and the
sync journal never see the folder prefix at all — identical to how they
never see it in the CLI's `node-platform.mjs`, which has its own `root`
directory concept from day one. Unit-tested directly via
`test/subfolder.test.mjs` (normalization matrix, mapping round-trips,
escape attempts), same tsx-import trick as `freshness.ts`/`ambient.ts`.

`test/smoke-plugin.mjs` drives the real `ObsidianPlatform` through the shared
cores against the deployed app with a mock vault (node-fs adapter, in-memory
secretStorage, `requestUrl`→fetch) — covers materialize, hashing,
tombstones, conflicts, resync, push (new/modified/conflict/zone-skip/dry-run),
placement, and doctor (drift detection, restore-with-backup, content-zone
edits never flagged), plus a dedicated subfolder-mode scenario (T10.4): a
SECOND mock vault + platform pointed at `baseFolder: "Twins KB"` proves a
first pull materializes everything under the prefix with `.kb/` state
alongside it, a decoy file at the mock-vault root never enters scan/push, an
edited file pushes to its prefix-free server path (the raw HTTP request body
is inspected directly), a pure shelf regroup still renames correctly under
the prefix, and a bak stash lands under `Twins KB/.kb/bak/`.
`test/freshness.test.mjs` unit-tests `src/freshness.ts`
directly (17 checks, 0-token, no network); `test/ambient.test.mjs` does the
same for `src/ambient.ts` (0-token, no network, no real timers) — the vault
event registration and the 5s poll interval themselves are UI/timer glue
like the rest of `main.ts` and, consistent with that file's existing coverage
policy, are exercised only by `npm run build` + manual verification (see
**Ambient sync** above).
