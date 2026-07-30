/**
 * bak.mjs — pure parsing/planning over the `.kb/bak/` timestamped-backup
 * layout (sync-loop T10.3, "状态一眼懂 + 后悔药" — status at a glance + an
 * undo button). Zero IO, like plan.mjs: bundled straight into the Obsidian
 * plugin (main.js) alongside the rest of the shared engine, and imported
 * directly by the Node CLI's test suite. The actual vault-adapter walk and
 * the actual read/write of a restore live in the platform layer
 * (platform.ts's `listBakFiles`/`restoreBak`) — this module only ever turns
 * a list of path STRINGS into structured entries, and one entry into a
 * `{readFrom, writeTo, overwrite}` plan. No existence checks, no dedup
 * against what's actually on disk — that's the caller's job (see
 * `planRestore`'s docstring).
 *
 * Layout — materialize.mjs's `stash()` (cli/lib/materialize.mjs) and
 * platform.ts's `stash()` (the Obsidian adapter's byte-identical mirror)
 * both build a stash path as:
 *
 *     join(bakDir, ...rel.split("/"), `${stamp}.md`)
 *
 * where `rel` is the ORIGINAL vault-relative path being backed up (e.g.
 * "sources/ai agents/X.md"). Read that literally: every segment of `rel` —
 * INCLUDING its own trailing ".md" — becomes a DIRECTORY level under
 * `.kb/bak/`, and the leaf file is `<stamp>.md`. So a stash of
 * "sources/ai agents/X.md" at stamp "2026-07-10-153000Z" lands at:
 *
 *     .kb/bak/sources/ai agents/X.md/2026-07-10-153000Z.md
 *
 * `parseBakListing` reverses this: drop the `.kb/bak/` prefix, split on
 * "/", the LAST segment (minus its ".md") is the stamp, and every segment
 * BEFORE it — rejoined with "/" — IS the original path (already carrying
 * its own extension; nothing to re-append).
 *
 * Stamp format (materialize.mjs / platform.ts's `stampNow()`, identical in
 * both): `new Date().toISOString()` with ":" and "." stripped, "T"→"-",
 * truncated to whole seconds — `YYYY-MM-DD-HHMMSSZ`. This is both
 * lexicographically sortable (newest-first is a plain string sort) AND
 * directly re-parseable into an ISO instant — `when` below.
 */

const BAK_PREFIX = ".kb/bak/";
const STAMP_RE = /^(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})Z$/;

/** `<stamp>.md` leaf → `{stamp, when}`, or `null` if it doesn't match the
 *  exact format materialize.mjs/platform.ts produce. Junk (a stray file
 *  someone dropped in `.kb/bak/` by hand, a half-written stash left by a
 *  crashed run, anything at all) is tolerated by the CALLER skipping it —
 *  this function only ever recognizes the real shape, never guesses. */
function parseStampLeaf(leaf) {
  if (!leaf.endsWith(".md")) return null;
  const stamp = leaf.slice(0, -3);
  const m = STAMP_RE.exec(stamp);
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss] = m;
  return { stamp, when: `${y}-${mo}-${d}T${hh}:${mm}:${ss}Z` };
}

/**
 * @param {string[]} paths — raw vault/root-relative FILE paths found under
 *   `.kb/bak/` (the caller walks folders — e.g. activity.ts's recursive
 *   `vault.adapter.list`, or platform.ts's `listBakFiles` on the CLI side —
 *   and hands every leaf FILE it finds here; folders are never passed in).
 * @returns {{bakPath:string, originalPath:string, stamp:string, when:string}[]}
 *   newest-first (stamp sorts lexicographically = chronologically, by
 *   construction). Anything that doesn't fit the `.kb/bak/<orig>/<stamp>.md`
 *   shape — no `.kb/bak/` prefix, fewer than 2 segments after it, a leaf
 *   that isn't a real stamp, an empty reconstructed original path — is
 *   silently skipped. Never throws: a directory listing is exactly the kind
 *   of "whatever's actually on disk" input a restore UI must survive junk
 *   in without falling over.
 */
export function parseBakListing(paths) {
  const out = [];
  for (const raw of paths ?? []) {
    if (typeof raw !== "string" || !raw.startsWith(BAK_PREFIX)) continue;
    const segs = raw.slice(BAK_PREFIX.length).split("/").filter(Boolean);
    if (segs.length < 2) continue; // need at least <origfile.md>/<stamp>.md
    const parsed = parseStampLeaf(segs[segs.length - 1]);
    if (!parsed) continue;
    const originalPath = segs.slice(0, -1).join("/");
    if (!originalPath) continue;
    out.push({ bakPath: raw, originalPath, stamp: parsed.stamp, when: parsed.when });
  }
  out.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0));
  return out;
}

/**
 * Where a restore reads from / writes to, and whether it's allowed to
 * clobber — pure string logic only; no existence checks, no IO. The caller
 * (platform.ts's `restoreBak`) does the actual read/write and, for "copy"
 * mode, any "does the target already exist" dedup (append `-2`, `-3`, … —
 * this function has no way to know what's on disk, and isn't meant to).
 *
 *   mode "copy" ("Keep both") → next to the original, suffixed with the
 *     FULL stash stamp before the extension — never touches the current
 *     file. `overwrite: false`.
 *   mode "over" ("Keep mine") → exactly the original path — the caller is
 *     choosing to replace the current (cloud-won) copy with the backed-up
 *     one. `overwrite: true`.
 *
 * The suffix embeds the stamp VERBATIM, not an abbreviation: two restores
 * of two DIFFERENT stash timestamps of the SAME page must never produce the
 * same "copy" filename — only the full stamp is guaranteed unique by
 * construction (a rounded/truncated one could collide between two stashes
 * taken, say, seconds apart).
 *
 * @param {{originalPath:string, bakPath:string, stamp:string}} entry — one
 *   element of `parseBakListing`'s output.
 * @param {{mode:"copy"|"over"}} opts
 * @returns {{readFrom:string, writeTo:string, overwrite:boolean}}
 */
export function planRestore(entry, { mode } = {}) {
  if (mode === "over") {
    return { readFrom: entry.bakPath, writeTo: entry.originalPath, overwrite: true };
  }
  const slash = entry.originalPath.lastIndexOf("/");
  const dot = entry.originalPath.lastIndexOf(".");
  const hasExt = dot > slash; // a "." in a DIRECTORY segment doesn't count as the extension
  const base = hasExt ? entry.originalPath.slice(0, dot) : entry.originalPath;
  const ext = hasExt ? entry.originalPath.slice(dot) : "";
  return { readFrom: entry.bakPath, writeTo: `${base} (restored ${entry.stamp})${ext}`, overwrite: false };
}
