/**
 * Platform-agnostic sync core (v0.4 v2). The reconciliation brain — mode
 * choice, cursor math, the decision table, drift detection — with ZERO IO of
 * its own. Every side effect is delegated to an injected `platform`, so the
 * exact same logic drives the Node CLI and the Obsidian plugin (the
 * LiveSync-commonlib pattern from the OSS survey).
 *
 * Imports only plan.mjs (also pure). No node:* anywhere on this path, so the
 * plugin can bundle it for desktop AND mobile.
 *
 * Platform contract:
 *   getToken(): Promise<string>                 // ensure a usable session (throws if signed out)
 *   manifest(): Promise<{protocol_version,tier,page_count,max_seq}>
 *   pullSince(since): Promise<{rows, cursor}>
 *   loadState(): state | null | Promise<...>     // async-friendly: plugin reads .kb/ over the vault adapter
 *   saveState(state): void | Promise<void>
 *   ignoreMatcher(): ((relPath)=>boolean) | Promise<...>
 *   scan(isIgnored): Map<relPath,{size,mtime}> | Promise<...>
 *   fingerprint(localStats, journal): Promise<Map<relPath, sha>>  // content sha per local file
 *   apply(plan, state): {created,updated,deleted,unchanged,stashed} | Promise<...>  // mutates state.pages
 *   withLock(fn): Promise<T>                     // one sync at a time per FOLDER
 *     Cross-process, not per-process: it must take the real `.kb/lock` file, or
 *     two hosts on one folder interleave their whole-journal saves and the
 *     loser's write drops the winner's entries. The decision half is shared —
 *     `lock-core.mjs`; see `lock.mjs` (node fs) and the plugin's
 *     `platform.ts` (Vault adapter) for the two IO halves.
 */
import { buildPlan } from "./plan.mjs";

export function defaultState(server, slug) {
  return { server, slug, protocol_version: 1, tier: null, cursor: 0, page_count: 0, pages: {} };
}

/**
 * @returns {Promise<{manifest, plan, counts, mode, applied, cursor, drift, rebound, hadLocalPathBefore}>}
 */
export async function reconcile(platform, { dryRun = false, force = false, resync = false } = {}) {
  return platform.withLock(async () => {
    await platform.getToken(); // fail fast & clearly if signed out
    const manifest = await platform.manifest();

    const config = platform.config();
    let state = (await platform.loadState()) ?? defaultState(config.server, config.slug);

    // Journal↔twin binding (dogfood find, 2026-07-10): a journal written for a
    // different twin (or server) must never drive this one. Its cursor is a
    // seq from the OTHER tenant's history — the sequence is global, so a stale
    // cursor can sit past this twin's max_seq and an incremental pull then
    // reports "already up to date" forever — and its rows are foreign paths
    // that poison drift counts and the full-mode delete sweep. Rebuild from
    // scratch instead: cursor 0 + empty journal is exactly resync semantics
    // (local files are never deleted, diffs stash to bak), and the state
    // written back is bound to the configured twin.
    const trimSlash = (s) => String(s ?? "").replace(/\/+$/, "");
    const rebound =
      state.slug && state.slug !== config.slug
        ? { from: state.slug, to: config.slug }
        : state.server && trimSlash(state.server) !== trimSlash(config.server)
          ? { from: trimSlash(state.server), to: trimSlash(config.server) }
          : null;
    if (rebound) state = defaultState(config.server, config.slug);

    // T9.3: did the journal (BEFORE this pull) carry ANY `localPath` field at
    // all? Every pre-T9 journal has zero by construction (T9's own lean-
    // journal discipline — `localPath` is written only when placement moves
    // a page away from its identity path), so this flips false→true exactly
    // once in a folder's lifetime, on the pull that FIRST materializes a
    // shelf. The CLI/plugin use it to print a one-time "sources/ is now
    // organized by topic" note. Snapshotted here — BEFORE `resync` forces an
    // empty `journal` below for planning purposes — so a resync on an
    // ALREADY placement-aware folder doesn't misreport as "first" (an empty
    // planning journal trivially has zero localPath fields).
    const hadLocalPathBefore = Object.values(state.pages ?? {}).some((p) => p?.localPath !== undefined);

    // Full reconcile when: first sync, the journal is being rebuilt (resync
    // or a foreign journal was just discarded), or our access tier changed
    // (a downgrade re-scopes which pages exist).
    const tierChanged = state.tier && state.tier !== manifest.tier;
    const full = resync || state.cursor === 0 || tierChanged;
    const since = full ? 0 : state.cursor;

    const { rows, cursor } = await platform.pullSince(since);

    const isIgnored = await platform.ignoreMatcher();
    const localStats = await platform.scan(isIgnored);
    // resync distrusts the journal entirely (empty base → no deletions, diffs
    // become stashed conflicts); pull trusts it.
    const journal = resync ? {} : state.pages;
    const shaMap = await platform.fingerprint(localStats, journal);
    const shaOf = (rel) => (shaMap.has(rel) ? shaMap.get(rel) : null);

    // T9.1 (sync-loop 2026-07-10): the placement gate is now ALWAYS on —
    // every pull materializes a shelved source at its virtual (shelf)
    // folder rather than its physical server path (ADR-K02, Vincent's
    // 2026-07-10 call). `plan.placementFallbacks` (I-P6 collisions) rides
    // along on the returned `plan` unchanged — no separate surfacing needed.
    const plan = buildPlan({
      mode: full ? "full" : "incremental",
      rows,
      journal,
      localStats,
      shaOf,
      force,
      placement: true,
    });

    let counts = { created: 0, updated: 0, deleted: 0, unchanged: 0, stashed: 0 };
    let applied = false;
    if (!dryRun) {
      const working = resync
        ? { ...state, pages: {}, tier: manifest.tier }
        : { ...state, tier: manifest.tier };
      counts = await platform.apply(plan, working);
      working.cursor = Math.max(cursor, since);
      working.protocol_version = manifest.protocol_version;
      working.page_count = manifest.page_count;
      await platform.saveState(working);
      state = working;
      applied = true;
    }

    const liveHeld = Object.keys(state.pages ?? {}).length;
    const drift = applied && liveHeld !== manifest.page_count
      ? { held: liveHeld, server: manifest.page_count }
      : null;

    return { manifest, plan, counts, mode: full ? "full" : "incremental", applied, cursor: state.cursor, drift, rebound, hadLocalPathBefore };
  });
}
