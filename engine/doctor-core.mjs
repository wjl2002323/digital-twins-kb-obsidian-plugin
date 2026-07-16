/**
 * doctor — the "Dreaming MVP" correction layer (sync-loop T6, I-A layer ③:
 * PREVENT / ENFORCE / CORRECT — this is the third leg). Deterministic, ZERO
 * LLM: detects local drift in system-zone files (paths classifying as
 * `derived` or `append_only` in the manifest's `zones` — server-owned per
 * I-B) and, with --fix, restores the server's copy. Platform-agnostic: same
 * Platform contract as core.mjs's reconcile() (see its docstring) — no new
 * methods, so this exact module can drive both the Node CLI (kb.mjs) and,
 * per PLAN.md T5, the Obsidian plugin's "Check integrity" command.
 *
 * "Drift" is reused, not reinvented: plan.mjs's THREE-SOURCE decision table
 * (live row × journal base × local fingerprint) — the exact same one the
 * pull direction already uses — is run in FULL mode over the whole local
 * folder, then the resulting entries are filtered down to system-zone
 * paths that are ALSO already tracked in the journal ("journal ∩ local" —
 * PLAN.md T6's own framing: doctor only ever reports on files it has
 * previously synced and that still exist locally, never on a brand-new
 * untracked file that happens to sit at a system path).
 *
 * Only `-conflict` actions count as drift (overwrite-conflict /
 * delete-conflict): those are plan.mjs's signal for "the LOCAL file diverged
 * from the last-synced journal base" — i.e. someone (or some tool) actually
 * touched it. A plain "overwrite" (local content still equals the journal
 * base, but the server has moved on to something newer — e.g. `_index.md`
 * was regenerated) is NOT drift in doctor's sense: nobody touched the local
 * copy, it is simply stale, and a normal `kb pull` already handles staleness
 * for every zone, system or not. Flagging plain staleness here would falsely
 * tell an untouched user "you modified this file."
 *
 * force:true on the underlying buildPlan call: doctor computes ONE plan over
 * the ENTIRE local↔remote diff (plan.mjs has no zone-scoped entry point),
 * then filters the result down to system-zone entries — it never applies a
 * single one of the other (content-zone) entries buildPlan happens to
 * compute along the way. The max-delete circuit breaker exists to stop an
 * accidental mass-delete PULL; bypassing it here to COMPUTE the full plan is
 * safe by construction, because doctor's own writes are scoped+small
 * (system files only) regardless of how large the rest of the diff is.
 *
 * T9.1 (sync-loop 2026-07-10, flip-safety companion): doctor deliberately
 * does NOT pass `placement: true` to buildPlan — that would run I-P5's
 * path-safety gate over EVERY row (including content-zone ones), so a
 * hostile/corrupt shelf string on some unrelated uploaded source could take
 * down `kb doctor`'s ability to check CLAUDE.md/`_index.md` drift, which is
 * exactly the opposite of what a system-zone integrity checker should risk.
 * Instead this module reuses push-plan.mjs's reverse-mapping CONCEPT (same
 * "a page's bytes may not be at its identity path anymore" fix, applied in
 * the direction doctor actually needs): `shaOfReverseMapped` tries the row's
 * physical path first (unaffected for system files, which are never
 * shelvable — `shelfOf` only fires under `sources/`), and only on a miss
 * falls back to the journal's own recorded `localPath` for that path. This
 * can only ever change the outcome for a CONTENT row (a shelved source that
 * physically moved off its server path) — isSystemZone filters those out of
 * `drifted`/`clean` either way, so drift logic for system files is
 * byte-for-byte unchanged; the fallback exists so a shelved source is never
 * misclassified as "missing" in the full plan doctor computes internally.
 *
 * T9.3 (sync-loop 2026-07-10, UX polish — placement audit): a SECOND,
 * independent report section, `buildPlacementAudit` below — report-only,
 * NEVER fed into `--fix`'s applyPlan (unlike the drift section above, which
 * IS `--fix`'s input). It answers a different question than drift: not
 * "did someone edit a server-owned file," but "does every TRACKED page's
 * bytes actually sit where the journal says they do" — orthogonal to zones
 * (it runs over every journal key, system or content) and orthogonal to
 * server content (it never even looks at `rows` — pure journal↔disk). Two
 * findings, both plain facts with no move-detection cleverness (that
 * sophistication already lives in push-plan.mjs's `detectPlacementMoves` —
 * this is a cheaper, honest "here's what I see" companion, not a
 * replacement):
 *   - misplaced: a tracked entry's journal `localPath` (defaults to its
 *     `path` when absent — same lean-journal convention as everywhere else
 *     in T9) has no file there at all.
 *   - stray: a tracked entry IS shelved (`localPath !== path`) AND a file
 *     ALSO sits at its untouched physical `path` — almost always a resync
 *     orphan (LOG.md tick10 CONCERN#1: `kb resync` collapses the localPath
 *     lookup to the physical path and can leave a stale copy behind at an
 *     earlier landing spot) or a leftover from an interrupted move.
 */
import { buildPlan } from "./plan.mjs";
import { zoneOfPatterns } from "./push-plan.mjs";

/** derived or append_only ONLY — never `policy` (owner-editable BY DESIGN,
 *  TK-D14 "馆规即数据" — `_library/guide.md` edits are never drift) and
 *  never `content` (an owner/librarian page is the user's own business,
 *  that's what `kb push` is for). Reuses push-plan.mjs's zoneOfPatterns —
 *  the SAME manifest-driven glob matcher `kb push`'s client-side precheck
 *  already uses — rather than a third lockstep copy of zones.ts's shapes. */
export function isSystemZone(path, zones) {
  const zone = zoneOfPatterns(path, zones);
  return zone === "derived" || zone === "append_only";
}

/**
 * @param {Object} params
 * @param {Array}  params.rows        full server listing (live + tombstones), e.g. from pullSince(0)
 * @param {Object} params.journal     state.pages: relPath → {sha, seq, size, mtime}
 * @param {Map}    params.localStats  scanned local files (relPath → stat)
 * @param {Function} params.shaOf     content sha per local file (plan.mjs contract)
 * @param {Object} [params.zones]     manifest's raw {derived,append_only,policy} pattern lists
 * @returns {{ drifted: Array<{path,action,row?,seq?}>, clean: string[] }}
 *   drifted = system-zone entries whose local content actually diverged from
 *   the journal base (ready to feed straight into materialize.mjs's
 *   applyPlan via `{ entries: drifted }` — same entry shape plan.mjs already
 *   produces, so the restore path is the SAME code pull already exercises);
 *   clean = system-zone, journal-tracked paths confirmed unchanged.
 */
export function buildDoctorPlan({ rows, journal, localStats, shaOf, zones }) {
  // T9.1: physical-path lookup first (unaffected for system files); on a
  // miss, fall back to the journal's own recorded localPath — see the
  // module docstring's T9.1 section for why this is safer than turning on
  // plan.mjs's placement branch here.
  const shaOfReverseMapped = (p) => {
    const direct = shaOf(p);
    if (direct !== null) return direct;
    const lp = journal[p]?.localPath;
    return lp && lp !== p ? shaOf(lp) : null;
  };
  const plan = buildPlan({ mode: "full", rows, journal, localStats, shaOf: shaOfReverseMapped, force: true });
  const inJournal = new Set(Object.keys(journal));
  const scoped = plan.entries.filter((e) => inJournal.has(e.path) && isSystemZone(e.path, zones));
  const drifted = scoped.filter((e) => e.action === "overwrite-conflict" || e.action === "delete-conflict");
  const clean = scoped.filter((e) => e.action === "none").map((e) => e.path);
  return { drifted, clean };
}

/**
 * T9.3: report-only placement audit — see the module docstring's T9.3
 * section for the two findings. Pure: journal + localStats in, two arrays
 * out, no server rows needed at all (unlike `buildDoctorPlan` above).
 *
 * @param {Object} params
 * @param {Object} params.journal     state.pages: relPath → {sha, seq, size, mtime, localPath?}
 * @param {Map}    params.localStats  scanned local files (relPath → stat)
 * @returns {{ misplaced: Array<{path,localPath}>, stray: Array<{path,localPath}> }}
 */
export function buildPlacementAudit({ journal, localStats }) {
  const misplaced = [];
  const stray = [];
  for (const path of Object.keys(journal)) {
    const localPath = journal[path]?.localPath ?? path;
    if (!localStats.has(localPath)) misplaced.push({ path, localPath });
    if (localPath !== path && localStats.has(path)) stray.push({ path, localPath });
  }
  return { misplaced, stray };
}

/**
 * @returns {Promise<{
 *   manifest, drifted, clean, counts: {stashed:number, restored:number},
 *   fixed: boolean, neverSynced: boolean,
 *   placementAudit: {misplaced: Array, stray: Array},
 * }>}
 */
export async function doctor(platform, { fix = false } = {}) {
  return platform.withLock(async () => {
    await platform.getToken(); // fail fast & clearly if signed out
    const manifest = await platform.manifest();

    const state = await platform.loadState();
    if (!state) {
      // Never synced (no `kb pull` yet) — there is no journal base to drift
      // FROM, so there is nothing for doctor to check.
      return {
        manifest, drifted: [], clean: [], counts: { stashed: 0, restored: 0 }, fixed: false, neverSynced: true,
        placementAudit: { misplaced: [], stray: [] },
      };
    }
    const journal = state.pages ?? {};

    // ALWAYS full, regardless of the journal cursor: doctor is a
    // point-in-time integrity check (drift), not an incremental sync
    // (staleness) — it must compare against the server's CURRENT complete
    // listing every time, exactly like `kb resync` does for the pull side.
    const { rows } = await platform.pullSince(0);

    const isIgnored = await platform.ignoreMatcher();
    const localStats = await platform.scan(isIgnored);
    const shaMap = await platform.fingerprint(localStats, journal);
    const shaOf = (rel) => (shaMap.has(rel) ? shaMap.get(rel) : null);

    const { drifted, clean } = buildDoctorPlan({ rows, journal, localStats, shaOf, zones: manifest.zones });
    // T9.3: independent of drift above — never touched by --fix (see the
    // module docstring's T9.3 section).
    const placementAudit = buildPlacementAudit({ journal, localStats });

    let counts = { stashed: 0, restored: 0 };
    let fixed = false;
    if (fix && drifted.length) {
      // Reuses materialize.mjs's applyPlan verbatim via the Platform's own
      // apply() — the SAME stash-then-atomic-write machinery every `kb pull`
      // already uses, just handed a plan pre-filtered to system-zone drift.
      // Bak-first is applyPlan's own invariant (a local edit is never
      // destroyed, even when the server unconditionally wins).
      const applied = await platform.apply({ entries: drifted }, state);
      counts = { stashed: applied.stashed, restored: applied.updated + applied.deleted };
      await platform.saveState(state);
      fixed = true;
    }

    return { manifest, drifted, clean, counts, fixed, neverSynced: false, placementAudit };
  });
}
