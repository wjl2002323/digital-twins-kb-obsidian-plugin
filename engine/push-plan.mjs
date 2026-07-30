/**
 * The push-only decision table (sync-loop T4 — local → cloud direction,
 * mirrored from plan.mjs's pull side). Local scan × journal base decide what
 * a push SENDS; the server (api/sync/push.ts) still does the real CAS
 * decision with its own copy of the row — this is planning, not authority.
 *
 *   no journal entry            → new       (base_sha omitted — bare create,
 *                                             or a resurrect if the server
 *                                             holds a tombstone there)
 *   sha === journal base sha    → unchanged (never sent — matches plan.mjs's
 *                                             "equal content is never a
 *                                             conflict"; here it just means
 *                                             "nothing to push")
 *   sha !== journal base sha    → modified  (sent with base_sha = journal's
 *                                             sha as the CAS token)
 *
 * Skipped BEFORE the above, with a notice, never sent over the wire:
 *   .kbignore / DEFAULT_IGNORES  → skippedIgnored
 *   zones.derived / append_only  → skippedZone (the server would refuse these
 *                                   anyway — api/sync/push.ts's refused_zone —
 *                                   this is a client-side courtesy precheck
 *                                   ONLY; zones.ts on the server stays the
 *                                   single source of truth, I-B)
 *
 * Skipped AFTER the above, once bodies are in hand (push-core.mjs calls
 * `screenMissingVisibility` below on the body-loaded toPush set):
 *   content-zone .md missing a `visibility:` frontmatter key
 *                                → skippedVisibility (DECIDE-4 — the server
 *                                   write doors fail OPEN to guest/public on
 *                                   a missing key; hard default, explicit
 *                                   opt-out via allowMissingVisibility)
 *
 * kb push NEVER deletes cloud pages (I-C): a journal entry with no matching
 * local file is simply not visited here — that is a `kb sync --prune`
 * concern, explicitly out of scope for this tick (PLAN.md T4 row).
 *
 * --- T9.1 placement reverse-mapping (sync-loop 2026-07-10, flip-safety
 * companion) ---
 * Identity is ALWAYS the server physical path (I-P1) — but after the T9.1
 * placement flip, a shelved source's BYTES live on disk at a shelf-derived
 * `localPath`, not at that identity path. Without correction, a scan sees
 * the file sitting at its shelved path, finds no journal entry keyed by
 * THAT path, and treats it as brand-new local content — pushing a DUPLICATE
 * page to the server at the virtual/shelved path. `buildLocalPathIndex`
 * builds the reverse map (`localPath ?? key → key`, one entry per tracked
 * page — pre-T9.1 journals, and every never-shelved page, map a path to
 * itself, so this is a no-op there) so `buildPushPlan` can recognize a
 * scanned file as an EXISTING tracked page even when it now lives elsewhere:
 * unchanged content → not pushed at all; changed content → pushed to the
 * SERVER identity path with `base_sha` = the journal's sha (a correct CAS
 * token — the server has never heard of the shelved path). A scanned file
 * that does NOT reverse-map is genuinely untracked and pushes at its own
 * (literal) path — today's pre-placement behavior, unchanged.
 *
 * Zone checks stay in the identity domain (`zoneOfPatterns` below runs
 * against the resolved identity path, never the raw scanned path) — I-B's
 * derived/append_only classification is a property of the server path.
 *
 * --- T9.2 (sync-loop 2026-07-10, local-move detection = reverse shelf) ---
 * A journal entry whose file is MISSING from its recorded localPath is no
 * longer left silently alone (the T9.1-era behavior above) — `buildPushPlan`
 * now ALSO walks `Object.keys(journal)` looking for such entries (restricted
 * to `sources/` keys — only sources/ pages are shelvable at all) and tries
 * to explain the absence:
 *
 *   search `localStats` for scanned paths that do NOT reverse-map to any
 *   journal entry ("untracked", same test buildLocalPathIndex already
 *   supports) sharing the missing entry's basename —
 *
 *     exactly one, under sources/, sha === journal sha   → PURE MOVE: a
 *       `placementOps` entry `{path, from, to, shelf}` (shelf derived from
 *       `to`'s sources/-relative directory — "" when `to` sits directly
 *       under sources/). No content push — bytes never changed.
 *     exactly one, under sources/, sha !== journal sha   → MOVE + EDIT: the
 *       same placementOps entry PLUS a normal `toPush` entry targeting the
 *       SERVER identity path with `baseSha` = the journal's sha and
 *       `localPath: to` (reuses the existing shelved-edit content-push path
 *       verbatim — push-core.mjs already reads `f.localPath ?? f.path`).
 *     exactly one, but NOT under sources/               → hold (`server
 *       path is immovable` — a shelf can only represent a location inside
 *       sources/; found-but-unrepresentable is reported, never guessed at).
 *     zero or multiple                                   → hold (I-P6 —
 *       zero is reported too, distinctly, rather than silently doing
 *       nothing: the entry is genuinely missing and that is itself worth
 *       surfacing, even though it will never trigger a push).
 *
 * Orphan-hold (tick10 CONCERN#1, promoted to spec): independent of the
 * search above, ANY untracked scanned file under sources/ whose basename
 * matches a TRACKED source's basename — even one that isn't missing at all,
 * e.g. a resync orphan sitting at a stale shelf location alongside the
 * page's real, present copy — is excluded from `toPush` and reported in
 * `placementHolds` as "possible duplicate of tracked page." This is what
 * keeps a resync orphan (LOG.md tick10 CONCERN#1: `kb resync` can leave a
 * stale shelved copy on disk as an ordinary untracked file) from ever being
 * pushed up as a brand-new duplicate page.
 *
 * Every `placementOps`/`placementHolds` decision made here is PURE
 * detection — push-core.mjs is the only place that calls `platform.setShelf`
 * or mutates the journal (I-P4: only after a 200).
 *
 * --- T9.2.1 (sync-loop 2026-07-10, pendingShelf-sourced ops) ---
 * The "missing" detection above (A) requires the file to be ABSENT from its
 * recorded `localPath` — but plan.mjs's tier-4 pull-side landing (see its
 * T9.2.1 docstring section) writes the file's bytes EXACTLY at
 * `journal[path].localPath` while ALSO recording a `pendingShelf` debt on
 * that same journal entry: the journal already agrees with disk, so
 * detection (A) never fires for it, and the shelf POST obligation would
 * silently drop (tick11 CONCERN#1) without a second source. `placementOps`
 * therefore now comes from TWO sources, deduped by server path (a single
 * path is never emitted twice — the two preconditions, "missing from
 * localPath" vs "present there with an open debt," are mutually exclusive
 * in the ordinary case, but the dedup guards any future edge case that
 * manages to satisfy both, preferring source (A) since it reflects a
 * FRESHER disk observation):
 *
 *   (a) the existing missing-based search above.
 *   (b) every `sources/`-tracked journal entry with a defined
 *       `pendingShelf` (regardless of source (a) having anything to say
 *       about it) → `{path, from: to, to: journal[path].localPath ?? path,
 *       shelf: pendingShelf}` — `from === to` here (nothing physically
 *       moved; only the debt is unpaid), unlike source (a)'s ops where
 *       `from` is the file's PRIOR recorded location.
 *
 * (b)-ops do NOT require the file to be missing — by construction the file
 * is exactly where the journal says. Its `to` is added to `consumed` (same
 * as part (a)'s) so the per-scanned-path loop below never ALSO classifies
 * it — `buildPushPlan`'s dedicated placementOps loop (which compares each
 * op's `to` content against the journal base) already independently
 * decides whether a content push is ALSO needed, orthogonal to the shelf
 * POST itself.
 *
 * --- T9.3 (sync-loop 2026-07-10, UX polish) ---
 * `detectPlacementMoves`'s orphan-hold entries now also carry a `trackedPath`
 * (the tracked journal key sharing the orphan's basename) so report copy can
 * say WHICH tracked page a hold is a suspected duplicate of, not just that
 * one exists. `classifyPlacementHold`/`summarizePlacementHolds` near the
 * bottom of this file turn a raw `placementHolds` array into grouped,
 * softened report lines — the single place kb.mjs and main.ts both call
 * instead of pattern-matching `reason` strings twice.
 */

// T9.2: shared literal with plan.mjs's independent copy (lockstep-by-literal
// — a stable constant, not an algorithm, so plain duplication carries none
// of normalizeShelf's drift risk).
const SOURCES_PREFIX = "sources/";
const basenameOf = (p) => p.split("/").pop();

// lockstep with api/_lib/zones.ts matchesZone()/zoneOf() — same three
// trivial glob shapes (exact path / "*/name" suffix / "prefix/*" prefix).
// Driven by the RAW pattern lists the manifest hands back (never hardcoded
// here — the server is still the single source of truth and re-checks every
// push server-side regardless of what this precheck decides).
function matchesZonePatterns(path, patterns) {
  for (const pat of patterns ?? []) {
    if (pat.startsWith("*/")) {
      if (path.endsWith(pat.slice(1))) return true;
      continue;
    }
    if (pat.endsWith("/*")) {
      if (path.startsWith(pat.slice(0, -1))) return true;
      continue;
    }
    if (path === pat) return true;
  }
  return false;
}

/** Classify a path against the manifest's raw `{derived,append_only,policy}`
 *  lists. `zones` may be absent (older server / offline plan) — everything
 *  then classifies as "content", i.e. no client-side skip, server decides. */
export function zoneOfPatterns(path, zones) {
  if (!zones) return "content";
  if (matchesZonePatterns(path, zones.derived)) return "derived";
  if (matchesZonePatterns(path, zones.append_only)) return "append_only";
  if (matchesZonePatterns(path, zones.policy)) return "policy";
  return "content";
}

// ── DECIDE-4 (SYNC-CONTRACT §4/§9, approved 2026-07-16): refuse-push on
//    missing `visibility:` frontmatter ────────────────────────────────────
// The server write doors are fail-open on visibility: upload.ts maps a
// missing `visibility:` frontmatter key to guest (= public), and
// api/sync/push.ts's resolveVisibility defaults a NEW page with no key to
// guest too. So a brand-new .md pushed without the key silently becomes
// publicly visible. The client-side screen below is the fail-closed
// counterweight: such files are SKIPPED from the push (hard default) with a
// per-file report line, and only an explicit opt-out
// (`--allow-missing-visibility` / the plugin's Advanced toggle) sends them
// as-is. This is a courtesy screen in the same sense as skippedZone — the
// server stays the single source of truth for what a stored row's
// visibility IS; the screen only refuses to hand it a file that would take
// the fail-open default.

/** The exact per-file report line DECIDE-4 specifies — shared by the CLI
 *  report and the plugin Notice so the wording can't drift. */
export const MISSING_VISIBILITY_REASON = "missing visibility — add `visibility: owner|guest` frontmatter";

/**
 * Would the SERVER *honor* this body's declared visibility? Two lockstep
 * layers, both mirrored from api/sync/push.ts (itself lockstep with
 * upload.ts):
 *   1. parse — same anchored `^---\n…\n---` block regex, same per-line
 *      `key: value` shape, same skip of `[`/`{` values, same quote strip.
 *      A CRLF file's `---\r\n` fence does not match the server's `^---\n`
 *      anchor, so the server sees no frontmatter at all — this function
 *      returns false for it too, fail-closed.
 *   2. honor — resolveVisibility only accepts the literal values
 *      "owner" | "friends" | "guest"; anything else (a typo like
 *      `visibility: Owner`, a whitespace-only value the kv regex still
 *      technically matches) is IGNORED server-side and the page takes the
 *      fail-open default exactly as if the key were absent. Key-presence
 *      alone is therefore not enough — the value must be one the server
 *      honors, or this file is still headed for guest/public.
 */
export function hasVisibilityFrontmatter(body) {
  const m = String(body ?? "").match(/^---\n([\s\S]*?)\n---/);
  if (!m) return false;
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.+?)\s*$/);
    if (!kv || kv[1] !== "visibility" || kv[2].startsWith("[") || kv[2].startsWith("{")) continue;
    const value = kv[2].replace(/^["']|["']$/g, ""); // lockstep quote strip
    if (value === "owner" || value === "friends" || value === "guest") return true;
  }
  return false;
}

/**
 * DECIDE-4 screen: partition body-loaded push candidates into `kept` (sent)
 * and `skipped` (`{path, reason}` rows, mirroring skippedZone's shape).
 * Pure — push-core.mjs calls this after reading bodies, before batching.
 *
 * Exempt (never skipped, regardless of frontmatter):
 *   - non-.md paths — code files carry no frontmatter BY DESIGN (upload.ts's
 *     T5: a code body is raw source, never frontmatter-parsed), so the rule
 *     cannot apply to them;
 *   - any non-"content" zone (derived / append_only / policy) — server-owned
 *     or server-seeded paths whose visibility the server already governs
 *     (derived/append_only never reach a push plan anyway — buildPushPlan
 *     zone-skips them first — but the exemption is stated here structurally
 *     rather than relying on that ordering; policy files are owner-editable
 *     server-seeded pages whose rows already carry their visibility).
 *
 * The zone check runs on `f.path` — always the server identity path
 * (buildPushPlan's contract), the identity domain zones are defined in.
 */
export function screenMissingVisibility(files, { zones, allowMissingVisibility = false } = {}) {
  if (allowMissingVisibility) return { kept: files, skipped: [] };
  const kept = [];
  const skipped = [];
  for (const f of files) {
    const isMd = f.path.toLowerCase().endsWith(".md");
    if (!isMd || zoneOfPatterns(f.path, zones) !== "content" || hasVisibilityFrontmatter(f.body)) {
      kept.push(f);
      continue;
    }
    skipped.push({ path: f.path, reason: MISSING_VISIBILITY_REASON });
  }
  return { kept, skipped };
}

/** Reverse map: journal `localPath` (or the key itself, when a journal entry
 *  predates T9.1 or was never shelved) → the journal's own key (the server
 *  identity path). One entry per tracked page — see the module docstring's
 *  T9.1 section for why `buildPushPlan` needs this. */
export function buildLocalPathIndex(journal) {
  const map = new Map();
  for (const key of Object.keys(journal)) {
    map.set(journal[key]?.localPath ?? key, key);
  }
  return map;
}

/** `to` = `sources/<seg…>/basename` → the shelf string (the middle segments
 *  joined; "" when `to` sits directly under sources/, i.e. a clear-shelf
 *  move) — the exact inverse of placement.mjs's `localPathOf`. Only ever
 *  called once a caller has confirmed `to.startsWith("sources/")`. */
function shelfFromLocalPath(to) {
  const segs = to.slice(SOURCES_PREFIX.length).split("/");
  segs.pop(); // drop the basename
  return segs.join("/");
}

/**
 * T9.2: local-move detection — for every TRACKED `sources/` journal entry
 * whose file is missing from its recorded localPath, find the (at most one)
 * untracked scanned file sharing its basename and decide whether that's a
 * pure relocation, a relocation-plus-edit, or too ambiguous/unrepresentable
 * to act on. Also flags orphan basename collisions independent of any
 * "missing" entry (tick10 CONCERN#1). Pure — no journal/disk mutation; see
 * the module docstring's T9.2 section for the full decision table.
 *
 * @returns {{
 *   placementOps: Array<{path:string, from:string, to:string, shelf:string}>,
 *   placementHolds: Array<{path:string, reason:string, candidates?:string[]}>,
 *   consumed: Set<string>,
 * }}
 *   `consumed` is every scanned disk path this detection pass has an opinion
 *   about (a move's `to`, or an orphan/ambiguous hold) — `buildPushPlan`
 *   excludes these from its own "genuinely new" classification below.
 */
function detectPlacementMoves({ localStats, journal, reverse }) {
  const placementOps = [];
  const placementHolds = [];
  const consumed = new Set();

  const trackedSourceBasenames = new Set();
  // T9.3: first tracked journal key seen for a given basename — good enough
  // for report copy ("a copy of tracked page X") without changing detection
  // semantics; two tracked pages sharing a basename is already an edge case
  // this module doesn't otherwise disambiguate.
  const basenameToTrackedPath = new Map();
  for (const key of Object.keys(journal)) {
    if (!key.startsWith(SOURCES_PREFIX)) continue;
    const bn = basenameOf(key);
    trackedSourceBasenames.add(bn);
    if (!basenameToTrackedPath.has(bn)) basenameToTrackedPath.set(bn, key);
  }

  // untracked scanned files (any location — a file dragged clean out of
  // sources/ must still be found, then correctly held as unrepresentable,
  // not silently missed), grouped by basename.
  const untrackedByBasename = new Map();
  for (const p of localStats.keys()) {
    if (reverse.has(p)) continue; // tracked at its current recorded location
    const bn = basenameOf(p);
    if (!untrackedByBasename.has(bn)) untrackedByBasename.set(bn, []);
    untrackedByBasename.get(bn).push(p);
  }

  for (const key of Object.keys(journal)) {
    if (!key.startsWith(SOURCES_PREFIX)) continue; // only sources/ pages are shelvable
    const entry = journal[key];
    const effectiveLocalPath = entry.localPath ?? key;
    if (localStats.has(effectiveLocalPath)) continue; // present where expected — nothing to detect

    const candidates = (untrackedByBasename.get(basenameOf(key)) ?? []).filter((p) => !consumed.has(p));
    if (candidates.length === 0) {
      placementHolds.push({ path: key, reason: "missing locally — no candidate found to relocate from" });
      continue;
    }
    if (candidates.length > 1) {
      for (const c of candidates) consumed.add(c);
      placementHolds.push({ path: key, reason: "ambiguous local relocation — multiple same-name candidates", candidates: [...candidates] });
      continue;
    }
    const to = candidates[0];
    consumed.add(to);
    if (!to.startsWith(SOURCES_PREFIX)) {
      placementHolds.push({ path: key, reason: `relocation target "${to}" is outside sources/ — a shelf can't represent it, server path is immovable` });
      continue;
    }
    placementOps.push({ path: key, from: effectiveLocalPath, to, shelf: shelfFromLocalPath(to) });
    // move + edit: the sha comparison (and the resulting toPush entry) is
    // the caller's job — it already has `journal`/`shaOf` in scope and this
    // function stays a pure "what moved where" detector.
  }

  // T9.2.1 (b): journal entries with an open pendingShelf debt — the file
  // is present at journal.localPath (never triggered the "missing" search
  // above), but the server has never been told. Deduped by path against
  // (a) above — see the module docstring's T9.2.1 section.
  const opPaths = new Set(placementOps.map((op) => op.path));
  for (const key of Object.keys(journal)) {
    if (!key.startsWith(SOURCES_PREFIX)) continue;
    if (opPaths.has(key)) continue;
    const pendingShelf = journal[key]?.pendingShelf;
    if (pendingShelf === undefined) continue;
    const to = journal[key]?.localPath ?? key;
    placementOps.push({ path: key, from: to, to, shelf: pendingShelf });
    opPaths.add(key);
    consumed.add(to); // content push for this path, if any, is handled by
    // buildPushPlan's dedicated placementOps loop below — same as part (a).
  }

  // orphan-hold (tick10 CONCERN#1): any REMAINING untracked sources/ file
  // whose basename matches a tracked source — present or ambiguous-held
  // above — is never auto-pushed as a new page.
  for (const [bn, paths] of untrackedByBasename) {
    if (!trackedSourceBasenames.has(bn)) continue;
    for (const p of paths) {
      if (consumed.has(p) || !p.startsWith(SOURCES_PREFIX)) continue;
      consumed.add(p);
      placementHolds.push({ path: p, reason: "possible duplicate of tracked page", trackedPath: basenameToTrackedPath.get(bn) });
    }
  }

  return { placementOps, placementHolds, consumed };
}

/**
 * @param {Object} params
 * @param {Map<string,{size:number,mtimeMs:number}>} params.localStats  scanned local files (relPath → stat) —
 *                                                    keyed by where the bytes ACTUALLY are on disk, which for a
 *                                                    shelved page is its localPath, not its server identity path
 * @param {(rel:string)=>boolean} params.isIgnored   .kbignore + DEFAULT_IGNORES matcher (defense-in-depth;
 *                                                    localStats is normally ALREADY filtered by the scanner —
 *                                                    this second check costs nothing and keeps the function
 *                                                    correct even if a caller ever hands it a raw listing);
 *                                                    checked against the scanned (disk) path, a filesystem concept
 * @param {(rel:string)=>(string|null)} params.shaOf  content sha (null = unreadable/vanished mid-scan); called
 *                                                    with the scanned (disk) path — that's where the bytes are
 * @param {Object} params.journal   state.pages: relPath (server identity) → {sha, seq, size, mtime, localPath?}
 * @param {Object} [params.zones]   manifest's raw {derived,append_only,policy} pattern lists
 * @returns {{
 *   toPush: Array<{path:string, localPath?:string, sha:string, baseSha:string|null, isNew:boolean}>,
 *   skippedIgnored: string[],
 *   skippedZone: Array<{path:string, zone:string}>,
 *   unchanged: string[],
 *   placementOps: Array<{path:string, from:string, to:string, shelf:string}>,
 *   placementHolds: Array<{path:string, reason:string, candidates?:string[]}>,
 * }}
 *   `path` on every returned entry is ALWAYS the server identity path — the
 *   correct push target and journal key. `localPath` is present only when it
 *   differs from `path` (lean, T9 discipline) — the caller (push-core.mjs)
 *   reads bytes from `localPath ?? path`, never from `path` alone, once a
 *   page may be shelved. T9.2: `placementOps` are PURE detection — nothing
 *   in this module ever calls `setShelf` or touches the journal; push-core.mjs
 *   does that, in order, before any content batch (I-P4).
 */
export function buildPushPlan({ localStats, isIgnored, shaOf, journal, zones }) {
  const toPush = [];
  const skippedIgnored = [];
  const skippedZone = [];
  const unchanged = [];

  const reverse = buildLocalPathIndex(journal); // scanned (disk) path → server identity path

  // T9.2: local-move detection runs first — its `consumed` set (move targets
  // + orphan/ambiguous holds) is excluded from the ordinary per-scanned-path
  // classification below, so a relocated or held file is never ALSO treated
  // as "genuinely new."
  const { placementOps, placementHolds, consumed } = detectPlacementMoves({ localStats, journal, reverse });
  for (const op of placementOps) {
    const base = journal[op.path]?.sha ?? null;
    const sha = shaOf(op.to);
    if (sha === null) continue; // vanished mid-scan; the next run re-detects
    if (sha !== base) {
      // move + edit: content ALSO changed — push it to the SERVER identity
      // path (bytes read from `to`), base_sha = the journal's sha (the
      // server has never heard of the relocated path). Pure move (sha ===
      // base) needs no content push — the placement op is the whole story.
      toPush.push({ path: op.path, localPath: op.to, sha, baseSha: base, isNew: false });
    }
  }

  for (const scannedPath of localStats.keys()) {
    if (isIgnored(scannedPath)) {
      skippedIgnored.push(scannedPath);
      continue;
    }
    if (consumed.has(scannedPath)) continue; // handled above (move target or orphan/ambiguous hold)
    const serverKey = reverse.get(scannedPath);
    const identityPath = serverKey ?? scannedPath; // untracked → the scanned path IS its own identity
    const zone = zoneOfPatterns(identityPath, zones); // I-B is identity-domain — always the server path
    if (zone === "derived" || zone === "append_only") {
      skippedZone.push({ path: identityPath, zone });
      continue;
    }
    const sha = shaOf(scannedPath); // bytes live at the scanned path, wherever that is
    if (sha === null) continue; // vanished mid-scan; the next run picks it up
    const base = serverKey ? (journal[serverKey]?.sha ?? null) : null;
    if (sha === base) {
      unchanged.push(identityPath);
      continue;
    }
    const entry = { path: identityPath, sha, baseSha: base, isNew: base === null };
    if (scannedPath !== identityPath) entry.localPath = scannedPath;
    toPush.push(entry);
  }

  return { toPush, skippedIgnored, skippedZone, unchanged, placementOps, placementHolds };
}

/**
 * T9.3 (sync-loop 2026-07-10, UX polish): classify a `placementHolds` entry's
 * `reason` string into a stable category — kb.mjs's reportPush and main.ts's
 * reportPush both call `summarizePlacementHolds` below rather than pattern-
 * matching `reason` text themselves, so the two surfaces can't drift on
 * wording. Matches on a stable PREFIX/substring of the literal strings
 * `detectPlacementMoves` builds above — never the other way around (this
 * function reads `reason`, it never writes it).
 */
export function classifyPlacementHold(hold) {
  const reason = hold?.reason ?? "";
  if (reason.startsWith("missing locally")) return "missing";
  if (reason.startsWith("ambiguous local relocation")) return "ambiguous";
  if (reason === "possible duplicate of tracked page") return "duplicate";
  if (reason.includes("outside sources/")) return "unrepresentable";
  return "other";
}

/**
 * T9.3: turn a batch of `placementHolds` into a short list of GROUPED,
 * softened human sentences — one line per category present, never one line
 * per hold (a folder with 30 missing files gets one line, not 30). Pure
 * formatter: no I/O, no platform-specific Notice/stdout calls — kb.mjs and
 * main.ts each render these lines their own way (dim/warn colors vs a single
 * Notice string) but never compute the wording twice.
 *
 * Wording is deliberately soft — a hold is an honest "I didn't guess," not
 * an error the user broke something: "missing locally" reads as "a pull will
 * restore it" (true — the server still has the page), and a duplicate
 * reads as "rename it if it's genuinely new" (the file is NOT lost, just not
 * pushed, and the user's two most likely next actions are named).
 */
export function summarizePlacementHolds(holds) {
  const byCategory = { missing: [], ambiguous: [], duplicate: [], unrepresentable: [], other: [] };
  for (const h of holds ?? []) byCategory[classifyPlacementHold(h)].push(h);

  const lines = [];
  const { missing, duplicate, ambiguous, unrepresentable, other } = byCategory;

  if (missing.length === 1) lines.push("1 file missing locally — a pull will restore it");
  else if (missing.length > 1) lines.push(`${missing.length} files missing locally — a pull will restore them`);

  if (duplicate.length === 1) {
    const of = duplicate[0].trackedPath ? ` (${duplicate[0].trackedPath})` : "";
    lines.push(`1 file looks like a copy of a tracked page${of} — not pushed; rename it if it's genuinely new`);
  } else if (duplicate.length > 1) {
    lines.push(`${duplicate.length} files look like copies of tracked pages — not pushed; rename them if they're genuinely new`);
  }

  if (ambiguous.length === 1) lines.push("1 local move is ambiguous (multiple files share its name) — resolve it by hand, then push again");
  else if (ambiguous.length > 1) lines.push(`${ambiguous.length} local moves are ambiguous (multiple files share their names) — resolve them by hand, then push again`);

  if (unrepresentable.length === 1) lines.push("1 file moved outside sources/ — its cloud location can't follow; move it back, or push again once it's under sources/");
  else if (unrepresentable.length > 1) lines.push(`${unrepresentable.length} files moved outside sources/ — their cloud location can't follow; move them back, or push again once they're under sources/`);

  if (other.length) lines.push(`${other.length} other placement issue(s) — see the full report`);

  return lines;
}

/**
 * Pack files into request-sized batches: ≤maxFiles per batch (api/sync/push.ts's
 * MAX_FILES=200) and a soft maxBytes budget per batch (upload's ~3MB request
 * guidance) so a push of a large folder doesn't send one giant request. Pure,
 * greedy packer — always makes progress (a single file's bytes can exceed
 * maxBytes on their own; the batch still ships with just that one file, the
 * server's own 1MB/file cap is the real backstop).
 */
export function batchFiles(files, { maxFiles = 200, maxBytes = 3_000_000 } = {}) {
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const f of files) {
    const bytes = typeof f.bytes === "number" ? f.bytes : 0;
    if (cur.length && (cur.length >= maxFiles || curBytes + bytes > maxBytes)) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += bytes;
  }
  if (cur.length) batches.push(cur);
  return batches;
}
