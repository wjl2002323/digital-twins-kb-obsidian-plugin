/**
 * Platform-agnostic push (sync-loop T4). The local→cloud counterpart to
 * core.mjs's reconcile() — same shape, same discipline (zero IO of its own,
 * everything delegated to an injected `platform`), so the exact same module
 * can drive the Node CLI (node-platform.mjs) AND the Obsidian plugin's
 * ObsidianPlatform (T5) once it grows the two methods below.
 *
 * Platform contract — the pull-side contract (core.mjs's docstring) PLUS:
 *   readFile(relPath): Promise<string> | string
 *     local file body, read as text — the exact bytes a push sends.
 *   pushBatch(files, {dryRun}): Promise<{written, report, summary}>
 *     one POST /api/sync/push call. `files` is already batch-sized
 *     (push-plan.mjs's batchFiles); the platform just makes the request.
 *   setShelf(path, shelf): Promise<void>  (T9.2)
 *     one POST /api/pages/shelf call — owner-only; throw on any non-2xx (no
 *     per-file report shape here, unlike pushBatch — one page per call).
 * (getToken/manifest/loadState/saveState/ignoreMatcher/scan/fingerprint/
 * withLock are shared verbatim with the pull direction — see core.mjs.)
 *
 * Plan: push-plan.mjs's buildPushPlan (local scan × journal base). NEW and
 * MODIFIED files are sent; UNCHANGED files never leave the machine; ignored
 * and zones.derived/append_only paths are skipped client-side as a courtesy
 * (I-B — the server is still the single source of truth and re-checks every
 * push regardless; api/sync/push.ts would refuse these the same way).
 *
 * I-C: push never deletes cloud pages — no tombstone entries are ever built
 * here, and `--prune` is out of scope for this tick (PLAN.md T4 row).
 *
 * Conflicts: a server `conflict` verdict leaves BOTH the local file and the
 * journal untouched (no half-applied state) — the caller (kb.mjs) surfaces
 * it with a `kb pull` hint. --conflict=markers is deferred (see PLAN.md T4
 * decision log): the journal only retains a sha, not the base BODY, so a
 * true 3-way merge would need an extra full-listing fetch just to get the
 * server's current body — `kb pull` already does exactly that work (stash
 * the local edit to .kb/bak/, land the server version) with machinery that
 * is tested and proven, so this tick reuses it via the report+hint instead
 * of building a second one-off fetch path.
 *
 * T9.1 (sync-loop 2026-07-10): a `toPush` entry's `path` is ALWAYS the
 * server identity path (push-plan.mjs's reverse-mapping) — that's what gets
 * sent to the server and what journal write-back is keyed by. `localPath`,
 * when present, is where the BYTES actually live on disk (a shelved page) —
 * `readFile` must read from there, and the journal write-back must record
 * it, or a shelved page's edits would try to read/stat the wrong file.
 *
 * T9.2 (sync-loop 2026-07-10, local move → reverse shelf): `buildPushPlan`'s
 * `placementOps` (push-plan.mjs's PURE detection — "this journal key's bytes
 * are now sitting at a different sources/ path") are executed HERE, in
 * order, BEFORE any content batch — the only place in this module that
 * calls `platform.setShelf` or mutates the journal for a placement op:
 *   - non-owner tier: every op is skipped with a "view-only" warning in
 *     `placementReport` — the server would 403 the POST anyway (only owners
 *     may write shelf), so this never even attempts the call.
 *   - dryRun: reported as "would-place", no POST, no journal mutation.
 *   - otherwise: POST; on success (I-P4) `journal[op.path].localPath` is set
 *     to `op.to` (or the field is dropped if `op.to === op.path` — lean
 *     journal); on failure the journal entry is left completely untouched
 *     and the op is reported "failed" — the NEXT push re-detects the exact
 *     same missing-file/candidate pair (push-plan.mjs's detection is a pure
 *     function of current journal+disk state) and retries. Idempotent by
 *     construction, no special retry bookkeeping needed.
 * A single `saveState` call at the very end (same as before T9.2) persists
 * both the placement journal mutations above AND the ordinary content
 * write-back below — I-P4 only requires success-gating, not a second save.
 *
 * T9.2.1 (sync-loop 2026-07-10, pendingShelf): `placementOps` may now also
 * come from push-plan.mjs's second detection source — a journal entry
 * whose file is NOT missing but carries an open `pendingShelf` debt (a
 * pull-side tier-4 landing that hasn't been confirmed server-side yet).
 * These are executed by the SAME loop above, with no special-casing: on
 * success `pendingShelf` is deleted from the journal entry (the debt is
 * paid) alongside the existing `localPath` handling; on failure the entry
 * is left untouched (the debt survives for the next push, same as
 * `localPath` failure semantics). The one extra spot that needed care is
 * the content write-back below: it always builds a FRESH journal entry
 * object, so it must explicitly carry an unresolved `pendingShelf` forward
 * (unless THIS round's placement op for that path just succeeded) — see
 * the inline comment there.
 */
import { buildPushPlan, batchFiles, screenMissingVisibility } from "./push-plan.mjs";

/**
 * DECIDE-4 (SYNC-CONTRACT §4/§9, 2026-07-16): after bodies are read and
 * BEFORE anything is batched, `screenMissingVisibility` (push-plan.mjs)
 * drops every content-zone .md whose frontmatter lacks a `visibility:` key —
 * the server write doors default those to guest (= public), fail-open, so
 * the shared engine refuses to send them by default. `allowMissingVisibility`
 * is the explicit opt-out (`kb push --allow-missing-visibility` / the
 * plugin's Advanced toggle); skipped files are returned per-file in
 * `skippedVisibility` (`{path, reason}` — skippedZone's reporting shape).
 * Non-.md (code) files and non-content zones are exempt — they carry no
 * frontmatter by design; see screenMissingVisibility's own docstring.
 *
 * @returns {Promise<{manifest, report, placementReport, counts, skippedIgnored, skippedZone, skippedVisibility, placementHolds, applied}>}
 */
export async function push(platform, { dryRun = false, allowMissingVisibility = false } = {}) {
  return platform.withLock(async () => {
    await platform.getToken(); // fail fast & clearly if signed out
    const manifest = await platform.manifest();

    const config = platform.config();
    const state = (await platform.loadState()) ?? { pages: {} };

    // Journal↔twin binding (mirror of core.mjs's pull-side guard): a journal
    // written for a different twin holds foreign base shas — CAS decisions
    // built on them are meaningless, and every tracked-but-foreign path would
    // look "new" or "modified". Pull rebinds automatically; push must refuse.
    if (state.slug && state.slug !== config.slug) {
      throw new Error(
        `sync journal belongs to twin "${state.slug}" but this folder is configured for "${config.slug}" — ` +
          `run a Pull first (it rebuilds the journal for the configured twin), then push.`,
      );
    }

    const journal = state.pages ?? {};

    const isIgnored = await platform.ignoreMatcher();
    const localStats = await platform.scan(isIgnored); // already ignore-filtered by the scanner
    const shaMap = await platform.fingerprint(localStats, journal);
    const shaOf = (rel) => (shaMap.has(rel) ? shaMap.get(rel) : null);

    const { toPush, skippedIgnored, skippedZone, unchanged, placementOps, placementHolds } = buildPushPlan({
      localStats,
      isIgnored,
      shaOf,
      journal,
      zones: manifest.zones,
    });

    // ---- T9.2: placement ops execute FIRST, before any content batch ----
    const notOwner = manifest.tier !== "owner";
    const placementReport = [];
    const placedPaths = new Set(); // paths whose setShelf succeeded THIS round — I-P4 gate for the write-back below
    const pendingPlacementPaths = new Set(placementOps.map((op) => op.path)); // every path a move/move+edit op touched, success or not
    let placed = 0;
    for (const op of placementOps) {
      if (notOwner) {
        placementReport.push({
          path: op.path, to: op.to, shelf: op.shelf, status: "skipped",
          reason: "placement is view-only for guests — the file will snap back to its server location on the next pull",
        });
        continue;
      }
      if (dryRun) {
        placementReport.push({ path: op.path, to: op.to, shelf: op.shelf, status: "would-place" });
        continue;
      }
      try {
        await platform.setShelf(op.path, op.shelf);
        // I-P4: journal only advances after the 200 above.
        const entry = { ...(journal[op.path] ?? {}) };
        if (op.to === op.path) delete entry.localPath;
        else entry.localPath = op.to;
        // T9.2.1: the debt (if any — this op may have come from either
        // detection source, see push-plan.mjs's docstring) is now PAID.
        delete entry.pendingShelf;
        journal[op.path] = entry;
        placedPaths.add(op.path);
        placementReport.push({ path: op.path, to: op.to, shelf: op.shelf, status: "placed" });
        placed++;
      } catch (e) {
        placementReport.push({ path: op.path, to: op.to, shelf: op.shelf, status: "failed", reason: e?.message ?? String(e) });
      }
    }

    let withBody = [];
    let report = [];
    let skippedVisibility = [];
    if (toPush.length > 0) {
      for (const f of toPush) {
        const body = await platform.readFile(f.localPath ?? f.path); // bytes live at localPath when shelved
        withBody.push({ ...f, body, bytes: new TextEncoder().encode(body).length });
      }
      // DECIDE-4: the missing-visibility screen — see the module docstring.
      // Runs on the body-loaded set (the check needs the bytes) and BEFORE
      // batching, so a skipped file never reaches the wire, never lands in
      // the report, and never gets a journal entry from the write-back below.
      const screened = screenMissingVisibility(withBody, { zones: manifest.zones, allowMissingVisibility });
      withBody = screened.kept;
      skippedVisibility = screened.skipped;
      const batches = batchFiles(withBody);
      for (const batch of batches) {
        const res = await platform.pushBatch(
          batch.map((f) => ({ path: f.path, body: f.body, ...(f.baseSha ? { base_sha: f.baseSha } : {}) })),
          { dryRun },
        );
        report.push(...(res.report ?? []));
      }
    }

    const wroteContent = report.some((r) => r.status === "written");
    if (!dryRun && (wroteContent || placed > 0)) {
      // Journal truth-up (docstring invariant): only rows the server actually
      // wrote get a journal entry, so a follow-up pull sees them as
      // already-current (sha-equal → no-op) instead of re-downloading what we
      // just sent. Conflicts/refusals touch nothing. The placement mutations
      // above already live in `journal` (=== state.pages) — this single call
      // persists both.
      const byPath = new Map(withBody.map((f) => [f.path, f]));
      for (const r of report) {
        if (r.status !== "written") continue;
        const local = byPath.get(r.path);
        // I-P4, move+edit case: `local.localPath` (= the placement op's `to`)
        // must NOT be trusted blindly here — it's only a CONFIRMED disk
        // location once the matching setShelf call succeeded THIS round
        // (`placedPaths`). If it failed (or was skipped for a non-owner /
        // dry-run — though dryRun never reaches this block), keep whatever
        // localPath the journal already had (untouched by the failed op
        // above) so the NEXT push re-detects the file as "missing" at that
        // stale location and retries the whole thing — idempotent by
        // construction. Ordinary (non-placement) shelved-edit-in-place
        // pushes were never part of `pendingPlacementPaths` and are
        // unaffected — `local.localPath` there just IS the confirmed
        // existing disk location, same as pre-T9.2.
        const localPathForEntry = pendingPlacementPaths.has(r.path) && !placedPaths.has(r.path)
          ? journal[r.path]?.localPath
          : local?.localPath;
        const diskPath = localPathForEntry ?? r.path; // where the stat/bytes actually are
        const st = localStats.get(diskPath);
        const entry = {
          sha: local?.sha,
          seq: r.seq,
          size: st?.size ?? local?.bytes ?? 0,
          mtime: st?.mtimeMs ?? 0,
        };
        if (localPathForEntry && localPathForEntry !== r.path) entry.localPath = localPathForEntry;
        // T9.2.1: carry forward a still-open pendingShelf debt unless THIS
        // round's placement op for this path just succeeded (the setShelf
        // loop above already cleared it there — `placedPaths`). This fresh
        // entry object would otherwise silently wipe an unrelated/still-
        // failed debt the same way the tick11 bug wiped it in the first
        // place — e.g. a plain content edit landing on a path whose shelf
        // POST hasn't confirmed yet (plan.mjs's "still-stale" pinned state).
        if (!placedPaths.has(r.path)) {
          const priorPendingShelf = journal[r.path]?.pendingShelf;
          if (priorPendingShelf !== undefined) entry.pendingShelf = priorPendingShelf;
        }
        state.pages[r.path] = entry;
      }
      await platform.saveState(state);
    }

    const byPath = new Map(withBody.map((f) => [f.path, f]));
    let created = 0, updated = 0;
    for (const r of report) {
      if (r.status !== "written") continue;
      if (byPath.get(r.path)?.isNew) created++;
      else updated++;
    }
    const counts = {
      created,
      updated,
      unchanged: report.filter((r) => r.status === "unchanged").length + unchanged.length,
      conflict: report.filter((r) => r.status === "conflict").length,
      refused: report.filter((r) => r.status.startsWith("refused_")).length,
      placed,
      held: placementHolds.length,
    };

    return {
      manifest, report, placementReport, counts, skippedIgnored, skippedZone, skippedVisibility, placementHolds,
      applied: !dryRun && (wroteContent || placed > 0),
    };
  });
}
