/**
 * The pull-only decision table (v0.4 §4 R3 — remotely-save v3 three-source
 * model: remote rows × journal base × local fingerprint).
 *
 *   live row      local missing        → create
 *                 lsha == remote sha   → none      (journal refresh; equal
 *                                                   content is never a conflict)
 *                 lsha == base sha     → overwrite (clean remote update)
 *                 else                 → overwrite-conflict (bak, server wins)
 *   tombstone     local missing        → forget    (drop journal entry)
 *                 lsha == base sha     → delete    (bak first)
 *                 else                 → delete-conflict (bak first)
 *   full-mode sweep: journal path absent from the remote listing → tombstone
 *   local-only files (no journal, no remote) → kept + reported (push is v1.5)
 *
 * Guardrails baked in: portable-path validation and casefold/NFC collision
 * detection abort BEFORE anything touches disk (R9); the max-delete breaker
 * aborts plans deleting more than max(5, 10% of journal) without --force.
 *
 * --- T9 placement layer (sync-loop 2026-07-10, opt-in via `placement: true`) ---
 * Identity (journal key, CAS base_sha, push target) is ALWAYS the server
 * physical `path` (I-P1) — `localPath` is only WHERE the bytes live on disk,
 * computed from `frontmatter.shelf` via placement.mjs (ADR-K02 virtual
 * shelf, materialized locally per Vincent's 2026-07-10 call: web stays
 * virtual, Obsidian/CLI render it as real folders). A journal entry's
 * `localPath` is present ONLY when it differs from its key (lean, and every
 * pre-T9 journal — no `localPath` field anywhere — reads back as "no
 * placement," i.e. today's behavior exactly).
 *
 * `placement: false` (the default) skips every placement code path below —
 * this is the backward-compat gate: existing callers (materialize.mjs via
 * core.mjs, doctor-core.mjs, every pre-T9 test) get byte-identical entries,
 * proven by cli/test/placement.test.mjs's zero-placement-regression checks.
 *
 * `placement: true` adds two actions to the table, decided by comparing
 * `desired` (this row's placement.mjs target) against `foundAt` (the local
 * path — among {journal's current localPath, desired, physical path}, in
 * that priority order — where a matching local file was actually found):
 *
 *   lsha == remote sha, foundAt != desired  → move          (pure rename;
 *                                              `{from:foundAt, to:desired}`)
 *   lsha != base AND != remote,
 *     foundAt != desired                    → move-conflict (bak `from`,
 *                                              write `row.body` at `to`,
 *                                              remove `from` — same
 *                                              server-wins semantics as
 *                                              overwrite-conflict, plus a move)
 *
 * `create`/`overwrite`/`overwrite-conflict`/`none` all target `desired` now;
 * `overwrite` additionally carries `cleanup: foundAt` when the file that
 * held the clean-update content was NOT already sitting at `desired` (the
 * applier writes at `desired`, then removes `cleanup` — one entry, no
 * inter-entry coupling). Tombstones always resolve against the journal's
 * OWN current localPath (no `desired` — there is nothing to place, only
 * something to remove from where it actually is).
 *
 * I-P5 (disk safety, localPath domain): every computed localPath — shelf-
 * derived AND journal-sourced (a corrupted/hand-edited state.json is a more
 * direct attack surface than a hostile shelf string) — is re-run through
 * `pathProblems()` before any entry is built; any problem throws
 * `PlanError("paths")`, same hard-reject posture as the physical-path check
 * above. placement.mjs's shelf sanitizer strips traversal segments but NOT
 * control characters / reserved names / trailing dot-space — this is the
 * real disk-safety gate for those.
 *
 * I-P6 (collision, localPath domain): unlike physical-path collisions
 * (thrown, unconditional, above), a localPath collision is server-data-
 * driven and NOT locally fixable — it NEVER throws. Resolution is a
 * two-phase deterministic claim: every row with no shelf (whose `desired`
 * IS its own physical path) claims its identity slot first — it has no
 * fallback, and the physical-path check already proved that slot is
 * globally unique — then every shelved row attempts its `desired` in given
 * order; on contention (against an unshelled claim, an earlier shelved
 * claim, or another already-placed page's untouched localPath) it falls
 * back to ITS OWN physical path (always free, by the same uniqueness
 * argument) and is reported in the plan's `placementFallbacks`.
 *
 * I-P5 also note: `move`/`move-conflict` are excluded from the max-delete
 * breaker by construction — the breaker only counts `action === "delete" |
 * "delete-conflict"`, and a rename is neither.
 *
 * --- T9.2 addition (sync-loop 2026-07-10, pull-side pending-move tier) ---
 * When a live row's file isn't found at any of the three ordinary candidates
 * (journal's current localPath, desired, physical path) — AND this row WAS
 * previously synced (a journal entry for it exists, i.e. `base` is defined)
 * — a 4th tier runs before falling back to `create`: search `localStats` for
 * an untracked file under `sources/` sharing the row's basename. "Untracked"
 * reuses the exact same `known` set this function already builds for the
 * final `untracked` report (journal keys ∪ every journal entry's localPath ∪
 * every live row's post-fallback placement target ∪ every live row's
 * physical path) — just computed BEFORE the per-row loop now, so this tier
 * can consult it. A row with NO prior journal entry is never a pending-move
 * candidate — there is nothing it could have "moved FROM", and guessing a
 * relationship between two independently brand-new things (a new server row,
 * an unrelated same-named local file) is exactly the kind of guess I-P6
 * forbids.
 *
 *   exactly one candidate, remote unchanged
 *     (row.file_sha === journal[path].sha)  → `pending-move`: NO disk
 *       mutation, journal untouched THIS pull — carries `{path, foundAt}`.
 *       `kb push`/Sync's push half (push-plan.mjs) interprets it right after.
 *   exactly one candidate, remote changed,
 *     local sha (at the candidate) === base  → `overwrite` targeting
 *       **foundAt**, not `desired` — content follows the file to where the
 *       user already put it; the placement (shelf) itself stays pending for
 *       push to resolve. `entry.localPath = foundAt`.
 *   exactly one candidate, remote changed,
 *     local sha !== base                     → `overwrite-conflict`
 *       targeting foundAt (bak the moved-and-edited copy, server content
 *       wins in place at foundAt); same as above, placement stays pending.
 *   zero candidates                          → today's behavior: `create` at
 *       `desired` (the file is genuinely gone locally, nothing to follow).
 *   multiple candidates                      → I-P6 hold, never guess:
 *       `pending-move-ambiguous`, no disk mutation, carries
 *       `{path, candidates}` for reporting.
 *
 * --- T9.2.1 addition (sync-loop 2026-07-10, pendingShelf bookkeeping) ---
 * The T9.2 tier-4 `overwrite`/`overwrite-conflict` branches above land
 * remote content AT `foundAt` and set `entry.localPath = foundAt` — which
 * makes the journal agree with disk, so push's ORIGINAL (missing-based)
 * placement detection never fires again for this path: the shelf POST
 * obligation silently drops (tick11 CONCERN#1). Fixed by separating "where
 * the bytes landed" (`localPath`, unchanged) from "what we still owe the
 * server" (`pendingShelf`, new): all three tier-4 branches now ALSO carry
 * `entry.pendingPlacement = shelfFromLocalPath(foundAt)` (on `pending-move`
 * too, for shape uniformity only — it stays a total disk+journal no-op,
 * see materialize.mjs); materialize.mjs stamps `pendingPlacement` onto
 * `journal[path].pendingShelf` alongside `localPath` for the two branches
 * that actually write.
 *
 * The OTHER half of the bug (tick11 advisor's re-analysis, worse than the
 * original report): on ANY LATER pull where this row's journal entry still
 * carries `pendingShelf`, the file is usually found again via the ORDINARY
 * tier-1 candidate (`journalLocalPath`) — tier-4 above never re-runs — so
 * without a guard, `desired` (freshly derived from the row's CURRENT server
 * shelf, which pull never touches) would be compared against
 * `journalLocalPath` as if it were an ordinary staleness signal, and a
 * `move`/`overwrite+cleanup` would silently relocate the file BACK toward
 * `desired` — reverting the user's still-unconfirmed local move.
 *
 * Guarded here, right after `desired`/`base` are computed and BEFORE
 * `candidates`. Note `pendingShelf` writes never bump a row's `seq` (the
 * server's 0008 trigger deliberately ignores frontmatter — LOG.md tick10
 * CONCERN#2, still open) — so a row can only reappear in an INCREMENTAL
 * pull via a content/tombstone change (a full-mode sweep re-lists
 * everything regardless). That means `shelfOf(r)` here may be completely
 * unrelated to the local move: a content bump alone does not imply the
 * server's shelf changed too. We do NOT retain what the shelf was before
 * the local move (no such value is stored, and the note below explains why
 * we don't need it) — three mutually exclusive, always-computable states:
 *
 *   1. SETTLED     — `shelfOf(r) === pendingShelf`: an earlier/other POST
 *      already landed exactly what we owe. `desired` is trustworthy again
 *      (it now equals `journalLocalPath`) — proceed with the ordinary table
 *      unmodified; `entry.clearPendingShelf = true` (debt paid).
 *   2. CORROBORATED RE-SHELVE — NOT settled, AND content already sitting at
 *      `desired` matches this row's CURRENT `file_sha`: something (another
 *      device's earlier pull, a resync) already materialized what the new
 *      shelf implies, so the divergence is real, not noise. I-P3: server
 *      wins outright — the ordinary table (unmodified `desired`) plans the
 *      move there; `entry.clearPendingShelf = true` (the local debt is
 *      moot) AND the row is appended to the plan's `placementConflicts`
 *      (`{path, from, to, pendingShelf}`) so a caller can tell the user
 *      their pending move was overridden.
 *   3. UNCORROBORATED (the common case, including the exact bug scenario)
 *      — NOT settled, and nothing (or unrelated content) sits at `desired`.
 *      A bare path mismatch here is indistinguishable from "an unrelated
 *      content bump reappeared while the shelf was never touched" — the
 *      snap-back bug's own reproduction. `desired` is PINNED at
 *      `journalLocalPath` (never the unverified value) so the ordinary
 *      table computes `none`/content-only there — no move, no snap-back.
 *      Debt stays open (no `clearPendingShelf`) for push to settle.
 *
 * Why state 2 doesn't need "what the shelf was before the move": a genuine
 * remote re-shelve and an unrelated stale echo produce the IDENTICAL
 * `desired ≠ journalLocalPath` signal — they cannot be told apart by path
 * comparison alone, with or without a remembered pre-move value (both
 * would show the same mismatch). What DOES distinguish them is physical
 * evidence: a real re-shelve implies something, somewhere, already put
 * matching bytes at the new location; an echo implies nothing did. Erring
 * toward state 3 (pin, no move) whenever that evidence is absent means a
 * false negative costs one extra pull before the debt is confirmed
 * settled — a false positive (auto-discarding a pending user move) costs
 * data-visible surprise. I-P6's own bias (never guess, prefer a hold) picks
 * the same side here.
 */

// T9: pure, zero-IO like this module — safe to import directly (see the
// placement-layer docstring above) rather than threading a callback param.
import { desiredLocalPathOf, shelfOf } from "./placement.mjs";

// T9.2: shared with push-plan.mjs's independent copy (lockstep-by-literal —
// this is a stable constant, not an algorithm, so a plain duplicated string
// carries none of normalizeShelf's drift risk).
const SOURCES_PREFIX = "sources/";

// T9.2.1: lockstep copy of push-plan.mjs's shelfFromLocalPath — same
// "stable constant/algorithm, plain duplication is safest" precedent as
// SOURCES_PREFIX above. `to` = `sources/<segs>/basename` → the shelf string
// (segs joined; "" when `to` sits directly under sources/). Only ever
// called with a `sources/`-rooted path — tier-4's search below is itself
// restricted to `sources/`.
function shelfFromLocalPath(to) {
  const segs = to.slice(SOURCES_PREFIX.length).split("/");
  segs.pop(); // drop the basename
  return segs.join("/");
}

export class PlanError extends Error {
  constructor(message, kind) {
    super(message);
    this.kind = kind; // 'paths' | 'collision' | 'breaker'
  }
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function pathProblems(rel) {
  const problems = [];
  if (rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) problems.push("absolute path");
  if (rel.includes("\\")) problems.push("backslash");
  if (rel.split("/").includes("..") || rel.split("/").includes(".")) problems.push("dot segment");
  if (/[\x00-\x1f<>:"|?*]/.test(rel)) problems.push("unportable character");
  for (const seg of rel.split("/")) {
    if (!seg) problems.push("empty segment");
    else {
      if (WINDOWS_RESERVED.test(seg)) problems.push(`reserved name "${seg}"`);
      if (/[. ]$/.test(seg)) problems.push(`segment "${seg}" ends with dot/space`);
    }
  }
  return problems;
}

const foldKey = (p) => p.normalize("NFC").toLowerCase();

export function buildPlan({ mode, rows, journal, localStats, shaOf, force = false, placement = false }) {
  const live = rows.filter((r) => !r.deleted);
  const tombs = rows.filter((r) => r.deleted);
  // hoisted (not just inside `mode === "full"` below) — the T9 placement
  // pre-pass validates full-mode sweep localPaths too, before entries build.
  const mentioned = mode === "full" ? new Set(rows.map((r) => r.path)) : null;

  // -- portable + safe paths, checked before anything touches disk. ALL rows,
  //    live AND tombstone: a deletion path flows to remove()/stash() just like
  //    a write path, so a hostile server tombstone with `../escape` must be
  //    rejected here too — this guard is the sole path-traversal defense
  //    upstream of every adapter write/remove (security review, 2026-06-15).
  const badPaths = [];
  for (const r of [...live, ...tombs]) {
    const probs = pathProblems(r.path);
    if (probs.length) badPaths.push(`${r.path} — ${probs.join(", ")}`);
  }
  if (badPaths.length) {
    throw new PlanError(`unsafe or unportable page paths (refusing to touch disk):\n  ${badPaths.join("\n  ")}`, "paths");
  }

  // -- casefold/NFC collisions: among incoming live rows, and against
  //    already-tracked paths that are NOT the same page (R9, unconditional —
  //    a vault must stay portable to case-insensitive filesystems)
  const folded = new Map(); // foldKey → path
  for (const p of Object.keys(journal)) folded.set(foldKey(p), p);
  for (const t of tombs) {
    const k = foldKey(t.path);
    if (folded.get(k) === t.path) folded.delete(k);
  }
  const collisions = [];
  for (const r of live) {
    const k = foldKey(r.path);
    const seen = folded.get(k);
    if (seen && seen !== r.path) collisions.push(`${r.path}  ↔  ${seen}`);
    else folded.set(k, r.path);
  }
  if (collisions.length) {
    throw new PlanError(
      `case/unicode collisions — these pairs would land on the same file on macOS/Windows:\n  ${collisions.join("\n  ")}\nRename one of each pair in the cloud KB, then pull again.`,
      "collision",
    );
  }

  const entries = [];
  const conflicts = [];
  // T9.2.1: rows whose pendingShelf debt got voided by a corroborated
  // remote re-shelve (state 2 in the docstring's T9.2.1 section) — I-P3
  // server-wins, surfaced so a caller can tell the user their pending
  // local move was overridden.
  const placementConflicts = [];
  const liveByPath = new Map(live.map((r) => [r.path, r]));

  // journal's current localPath for a tracked path — I-P1/journal semantics:
  // absent `localPath` means "same as the key" (the server path). Used both
  // outside and inside the `placement` branches below (tombstones always
  // consult it; live rows only when placement is on).
  const journalLocalPath = (p) => journal[p]?.localPath ?? p;

  // ---- T9 placement pre-pass (skipped entirely when placement=false — the
  // backward-compat gate: nothing below this block runs, so a caller that
  // never passes `placement: true` gets byte-identical entries to pre-T9
  // plan.mjs, proven in cli/test/placement.test.mjs) ----
  const desiredFor = new Map(); // live row path → final (post-fallback) localPath
  const placementFallbacks = [];
  // T9.2: built early (inside the placement pre-pass, before the per-row
  // loop) when placement is on, so the pending-move tier below can consult
  // it; built the old (late, placement-independent) way otherwise. Either
  // way this is the SAME set the final `untracked` report already used.
  let known = null;
  if (placement) {
    // raw desired (pre-fallback) for every live row
    for (const r of live) desiredFor.set(r.path, desiredLocalPathOf(r));

    // -- I-P5, localPath domain: validate BEFORE any entry is built. Covers
    //    both shelf-derived targets AND journal-sourced localPaths (a
    //    corrupted/hand-edited state.json is a more direct attack surface
    //    than a hostile shelf string) for every path this pull batch
    //    touches — live rows, batch tombstones, and (mode === "full") the
    //    sweep of journal paths the remote listing no longer mentions.
    const candidateLocalPaths = new Set();
    for (const r of live) {
      candidateLocalPaths.add(journalLocalPath(r.path));
      candidateLocalPaths.add(desiredFor.get(r.path));
    }
    for (const t of tombs) candidateLocalPaths.add(journalLocalPath(t.path));
    if (mode === "full") {
      for (const p of Object.keys(journal)) {
        if (!mentioned.has(p)) candidateLocalPaths.add(journalLocalPath(p));
      }
    }
    const badLocalPaths = [];
    for (const lp of candidateLocalPaths) {
      const probs = pathProblems(lp);
      if (probs.length) badLocalPaths.push(`${lp} — ${probs.join(", ")}`);
    }
    if (badLocalPaths.length) {
      throw new PlanError(
        `unsafe or unportable local placement paths (refusing to touch disk):\n  ${badLocalPaths.join("\n  ")}`,
        "paths",
      );
    }

    // -- I-P6, localPath domain: collisions NEVER throw (server-data-driven,
    //    not locally fixable) — fall back to the physical path and report.
    //    Two-phase deterministic claim: unshelled rows (desired === their
    //    own physical path) claim their identity slot first — they have
    //    nowhere else to fall back to, and the unconditional physical-path
    //    check above already proved every physical path is globally
    //    unique — so they can never legitimately lose a collision. Shelved
    //    rows then attempt their target in given array order; on
    //    contention (against an unshelled claim, an earlier shelved claim,
    //    or an untouched page's already-tracked localPath) they fall back
    //    to their OWN physical path, which is always free by the same
    //    uniqueness argument.
    const claimed = new Map(); // foldKey → owning server path
    const touched = new Set([...live.map((r) => r.path), ...tombs.map((t) => t.path)]);
    for (const p of Object.keys(journal)) {
      if (touched.has(p)) continue; // pages this pull doesn't touch keep their placement as-is
      claimed.set(foldKey(journalLocalPath(p)), p);
    }
    const shelvedRows = [];
    for (const r of live) {
      const d = desiredFor.get(r.path);
      if (d === r.path) claimed.set(foldKey(d), r.path);
      else shelvedRows.push(r);
    }
    for (const r of shelvedRows) {
      const d = desiredFor.get(r.path);
      const key = foldKey(d);
      const owner = claimed.get(key);
      if (owner && owner !== r.path) {
        placementFallbacks.push({ path: r.path, desired: d, fallbackTo: r.path, collidesWith: owner });
        desiredFor.set(r.path, r.path);
        claimed.set(foldKey(r.path), r.path); // always free — see invariant above
      } else {
        claimed.set(key, r.path);
      }
    }

    // T9.2: known/untracked, hoisted from the bottom of this function (see
    // the docstring's T9.2 section) — needed now, before the per-row loop,
    // by the pending-move tier.
    known = new Set([...Object.keys(journal), ...live.map((r) => r.path)]);
    for (const p of Object.keys(journal)) known.add(journalLocalPath(p));
    for (const loc of desiredFor.values()) known.add(loc);
  }

  for (const r of live) {
    if (!placement) {
      const lsha = shaOf(r.path);
      const base = journal[r.path]?.sha;
      if (lsha === null) entries.push({ path: r.path, action: "create", row: r });
      else if (lsha === r.file_sha) entries.push({ path: r.path, action: "none", row: r });
      else if (lsha === base) entries.push({ path: r.path, action: "overwrite", row: r });
      else {
        entries.push({ path: r.path, action: "overwrite-conflict", row: r });
        conflicts.push(r.path);
      }
      continue;
    }

    // placement-aware: `desired` is this row's final resolved target; find
    // the local file (if any) among the priority-ordered candidates —
    // journal's current localPath first, then desired, then the physical
    // path — the first candidate `shaOf` finds anything at wins.
    let desired = desiredFor.get(r.path);
    const base = journal[r.path]?.sha;

    // T9.2.1: pendingShelf snap-back guard — see the module docstring's
    // T9.2.1 section for the full writeup of the three states below.
    let placementDebtClear = false;
    let placementConflictEntry = null;
    const pendingShelf = journal[r.path]?.pendingShelf;
    if (pendingShelf !== undefined) {
      const jlp = journalLocalPath(r.path);
      if (shelfOf(r) === pendingShelf) {
        placementDebtClear = true; // 1. settled — an earlier/other POST already landed it
      } else if (desired !== jlp && shaOf(desired) === r.file_sha) {
        placementDebtClear = true; // 2. corroborated genuine re-shelve — I-P3 server wins
        placementConflictEntry = { path: r.path, from: jlp, to: desired, pendingShelf };
      } else {
        desired = jlp; // 3. uncorroborated / still-stale — no snap-back, debt stays open
      }
    }

    const candidates = [...new Set([journalLocalPath(r.path), desired, r.path])];
    let lsha = null;
    let foundAt = null;
    for (const c of candidates) {
      const s = shaOf(c);
      if (s !== null) { lsha = s; foundAt = c; break; }
    }

    // T9.2: tier 4 — nothing at any ordinary candidate, but this row has
    // sync history (a journal entry exists — `base` is defined). Search for
    // an untracked sources/ file sharing the basename before falling back to
    // plain `create`. See the module docstring's T9.2 section for the full
    // decision table and why a journal-less row is excluded.
    if (lsha === null && journal[r.path]) {
      const bn = r.path.split("/").pop();
      const tier4 = [...localStats.keys()].filter(
        (p) => p.startsWith(SOURCES_PREFIX) && p.split("/").pop() === bn && !known.has(p),
      );
      if (tier4.length === 1) {
        const foundAt4 = tier4[0];
        known.add(foundAt4); // accounted for by this entry — never also "untracked"
        // T9.2.1: the shelf this row will OWE the server once its content
        // lands here — carried on all three variants (incl. pending-move,
        // for shape uniformity; materialize.mjs only ever ACTS on it for
        // overwrite/overwrite-conflict, see its own docstring).
        const entry4 = { path: r.path, row: r, foundAt: foundAt4, pendingPlacement: shelfFromLocalPath(foundAt4) };
        if (r.file_sha === base) {
          entry4.action = "pending-move"; // remote unchanged — leave it to push
        } else {
          const local4 = shaOf(foundAt4);
          entry4.localPath = foundAt4; // content follows the file, not `desired`
          if (local4 === base) {
            entry4.action = "overwrite"; // clean remote update, applied in place
          } else {
            entry4.action = "overwrite-conflict"; // moved AND edited AND remote changed
            conflicts.push(r.path);
          }
        }
        entries.push(entry4);
        continue;
      }
      if (tier4.length > 1) {
        for (const c of tier4) known.add(c); // ambiguous, but accounted for — not "untracked"
        entries.push({ path: r.path, row: r, action: "pending-move-ambiguous", candidates: tier4 });
        continue;
      }
      // zero candidates — fall through to the ordinary decision table below
      // (the file is genuinely gone locally; `create` restores it).
    }

    const entry = { path: r.path, row: r };
    if (desired !== r.path) entry.localPath = desired; // lean: only when placed away from identity

    if (lsha === null) {
      entry.action = "create";
    } else if (lsha === r.file_sha) {
      if (foundAt === desired) entry.action = "none";
      else { entry.action = "move"; entry.from = foundAt; entry.to = desired; }
    } else if (lsha === base) {
      entry.action = "overwrite";
      if (foundAt !== desired) entry.cleanup = foundAt;
    } else {
      if (foundAt === desired) entry.action = "overwrite-conflict";
      else { entry.action = "move-conflict"; entry.from = foundAt; entry.to = desired; }
      conflicts.push(r.path);
    }
    if (placementDebtClear) entry.clearPendingShelf = true;
    if (placementConflictEntry) placementConflicts.push(placementConflictEntry);
    entries.push(entry);
  }

  const tombstoneEntry = (path, seq) => {
    if (!placement) {
      const lsha = shaOf(path);
      const base = journal[path]?.sha;
      if (lsha === null) return { path, action: "forget", seq };
      if (lsha === base) return { path, action: "delete", seq };
      conflicts.push(path);
      return { path, action: "delete-conflict", seq };
    }
    // placement-aware: delete at the journal's current localPath — that's
    // where the file actually is, regardless of what the (now-deleted)
    // row's shelf would have computed.
    const jl = journalLocalPath(path);
    const lsha = shaOf(jl);
    const base = journal[path]?.sha;
    const entry = { path, seq };
    if (jl !== path) entry.localPath = jl;
    if (lsha === null) { entry.action = "forget"; return entry; }
    if (lsha === base) { entry.action = "delete"; return entry; }
    conflicts.push(path);
    entry.action = "delete-conflict";
    return entry;
  };
  for (const t of tombs) {
    if (liveByPath.has(t.path)) continue; // superseded within the same batch (delete→re-create)
    entries.push(tombstoneEntry(t.path, t.seq));
  }

  // full reconcile: journal entries the remote listing no longer mentions
  // (hard deletes, tier downgrades) are deletions too
  if (mode === "full") {
    for (const p of Object.keys(journal)) {
      if (!mentioned.has(p)) entries.push(tombstoneEntry(p, journal[p].seq ?? 0));
    }
  }

  // local-only files: kept, reported — push lands in v1.5. Under placement,
  // "known" must include every tracked page's actual (post-fallback)
  // localPath — not just physical paths — or a correctly-shelved file would
  // misreport as untracked. (T9.2: under placement this was already built
  // above, before the per-row loop, for the pending-move tier to consult —
  // reused here verbatim rather than recomputed.)
  if (!placement) known = new Set([...Object.keys(journal), ...live.map((r) => r.path)]);
  const untracked = [...localStats.keys()].filter((p) => !known.has(p));

  // -- max-delete circuit breaker (rclone bisync / remotely-save consensus).
  //    `move`/`move-conflict` never match this filter (I-P5: rename ≠ delete).
  const deletions = entries.filter((e) => e.action === "delete" || e.action === "delete-conflict");
  const threshold = Math.max(5, Math.ceil(0.1 * Math.max(Object.keys(journal).length, 1)));
  if (deletions.length > threshold && !force) {
    throw new PlanError(
      `this pull would delete ${deletions.length} local files (threshold ${threshold}).\n` +
        `If that's truly intended (mass cloud cleanup), rerun with --force.\n` +
        `If it is NOT, your account/twin/journal may be wrong — investigate before forcing.\n` +
        `First few: ${deletions.slice(0, 5).map((d) => d.path).join(", ")}`,
      "breaker",
    );
  }

  return { entries, conflicts, untracked, deletions: deletions.length, placementFallbacks, placementConflicts };
}
