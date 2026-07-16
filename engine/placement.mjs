/**
 * Virtual-shelf → local-disk placement (sync-loop T9, pull-side PLANNING
 * layer only). PURE, ZERO IO — same discipline as plan.mjs: no node:*, no
 * fs, no network. Consumed verbatim by both the Node CLI and the Obsidian
 * plugin bundle (LiveSync-commonlib pattern, same as plan.mjs/core.mjs).
 *
 * ADR-K02 / T9 (2026-07-10, Vincent's call): the web KB keeps sources/
 * VIRTUALLY grouped — a source's canonical `path` never moves; only its
 * `frontmatter.shelf` (jsonb) says which folder it *displays* under
 * (api/_lib/shelf.ts normalizeShelf, api/pages/shelf.ts sets it, and
 * public/browse.html's `vpathOf` renders it in the web KB tree). Obsidian/
 * CLI now MATERIALIZE that same virtual grouping on local disk: a page whose
 * server path is `sources/AI News/X.md` but whose shelf is "ai agents"
 * should live locally at `sources/ai agents/X.md` — same folder the owner
 * sees in the web tree.
 *
 * I-P1 (PLAN.md): identity is ALWAYS the server physical path — this module
 * only computes WHERE to put the bytes, never what the bytes' identity is.
 * I-P2: shelf never touches file bytes — this is a filesystem-PATH
 * transform only; body content is untouched by anything in this file.
 *
 * This tick (T9) is the PURE PLANNING LAYER only — no adapter reads these
 * functions' output yet (that's T9.1: node-platform.mjs rename + Obsidian
 * `vault.adapter.rename` + materialize.mjs applying `move`/`move-conflict`).
 */

const SOURCES_PREFIX = "sources/";
const MAX_DEPTH = 6;
const MAX_SEG = 60;
const MAX_TOTAL = 300;

/**
 * Lockstep copy of api/_lib/shelf.ts's `normalizeShelf` — same pattern as
 * cli/lib/auth.mjs's `classifyRefreshFailure` ↔ obsidian-plugin/src/
 * platform.ts's copy: this module is zero-dep plain node/mjs and cannot
 * `import` a .ts server module, so the canonicalization rule is duplicated
 * here BYTE-FOR-BYTE instead. A drift here would silently split "which
 * folder the server says a source is filed under" from "which folder the
 * CLI/plugin materializes it into" — the user would see it as "my shelved
 * file didn't move." api/_lib/shelf.ts is the read-only source of truth
 * this mirrors (api/ is out of scope for this tick — see EXECUTOR report;
 * a future tick should add the matching lockstep pointer comment there).
 * `cli/test/placement.test.mjs` is the shared unit gate — copy any change
 * to normalizeShelf into both files and re-run it.
 *
 * IMPORTANT: this function alone is NOT a disk-safety boundary. It only
 * replicates normalizeShelf's discipline — traversal-segment stripping
 * (`.`/`..`), depth/length caps — because that is ALL normalizeShelf does
 * (its own docstring: "carries no path semantics on disk," it is a display
 * label). It does NOT strip control characters, Windows-reserved names
 * (CON, PRN, ...), or trailing dot/space segments — a hostile or corrupt
 * `frontmatter.shelf` can still smuggle those straight through. That is why
 * plan.mjs re-runs `pathProblems()` on every COMPUTED localPath before it
 * is allowed into a plan entry (I-P5) — THAT is the real disk-safety gate.
 */
function normalizeShelf(raw) {
  if (typeof raw !== "string") return "";
  const segs = raw
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s && s !== "." && s !== "..");
  if (segs[0]?.toLowerCase() === "sources") segs.shift();
  const capped = segs.slice(0, MAX_DEPTH).map((s) => s.slice(0, MAX_SEG));
  return capped.join("/").slice(0, MAX_TOTAL);
}

/**
 * Extract a normalized shelf string from one pull row (api/sync/pages.ts
 * already selects `frontmatter` on every row — no protocol change needed).
 * Mirrors public/browse.html's `vpathOf` gate — only `sources/` pages are
 * shelvable, everything else (wiki/, _subjects/, etc.) is system-organized
 * and never re-homed — but additionally runs the raw value through
 * `normalizeShelf` rather than trusting it verbatim: browse.html can trust
 * the DB because the ONLY write path is the owner-only `/api/pages/shelf`
 * endpoint (which itself calls normalizeShelf before storing); this module
 * cannot make that assumption — a fixture, an older un-migrated row, or a
 * future write path could hand it something raw. A corrupt/hostile
 * `frontmatter.shelf` degrades to "" or a sanitized value here rather than
 * propagating unchecked into a local path.
 *
 * Tolerates: `frontmatter` absent / null / non-object (rows that predate
 * shelving, or fixtures that never set it), and `shelf` being non-string
 * (number, array, object, etc. all fold to "").
 */
export function shelfOf(row) {
  const path = String(row?.path ?? "");
  if (!path.startsWith(SOURCES_PREFIX)) return "";
  const fm = row?.frontmatter;
  const raw = fm && typeof fm === "object" ? fm.shelf : undefined;
  return normalizeShelf(raw);
}

/**
 * Where a page with server `path` and an already-normalized `shelf` (i.e.
 * the output of `shelfOf`, or "" to mean none) should live on local disk.
 *
 * Non-empty shelf under sources/ → re-homed at `sources/<shelf>/<basename>`.
 * Everything else (no shelf, or a path outside sources/ — shelf is always ""
 * there per `shelfOf`) → the physical path, unchanged.
 *
 * Mirrors public/browse.html's `vpathOf` exactly (same shape:
 * `sources/${shelf}/${basename}`), so the local folder tree the owner sees
 * in Obsidian/the CLI matches the virtual tree they see in the web KB.
 */
export function localPathOf(path, shelf) {
  const p = String(path ?? "");
  if (shelf && p.startsWith(SOURCES_PREFIX)) {
    const basename = p.split("/").pop();
    return `${SOURCES_PREFIX}${shelf}/${basename}`;
  }
  return p;
}

/** Convenience composition — the one call plan.mjs makes per live row. */
export function desiredLocalPathOf(row) {
  return localPathOf(row?.path, shelfOf(row));
}
