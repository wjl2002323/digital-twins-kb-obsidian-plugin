/**
 * Twins KB Sync — bidirectional sync between this vault and a Digital Twins
 * KB (v0.4 v1.5). The plugin is a thin shell: settings + commands + a status
 * line. All the sync logic lives in the shared engine (../engine/*.mjs),
 * the same code the `kb` CLI runs, driven here through ObsidianPlatform.
 *
 * Pull: cloud is the source of truth — local edits to a page the cloud also
 * changed are stashed to .kb/bak/ before the cloud version wins. Push (T5)
 * sends local-new and local-modified files up; it never deletes cloud pages,
 * and a page changed on BOTH sides is a conflict — your local file and the
 * journal are left untouched, run Pull first, then push again. Doctor
 * (T6, "Check integrity") detects local edits to server-owned files (the
 * ones push already refuses to send) and, with --fix, restores them from the
 * cloud. The refresh token lives in the OS keychain (app.secretStorage),
 * never in the vault.
 *
 * Freshness (T7): the interval auto-sync pull is a fallback, not the whole
 * story — when auto-sync is on, a window-focus event also triggers a cheap
 * manifest() check (debounced ≥60s, see freshness.ts), so coming back to
 * Obsidian after editing the twin on the web surfaces the change in about a
 * second instead of waiting out the interval. No websocket/supabase-js here;
 * the server-side realtime nudge (api/_lib/realtime.ts's `kb:<tenant_id>`
 * topic) is groundwork for a future push-based listener, not consumed yet.
 *
 * Topic folders (T9 series): `sources/` is materialized locally into folders
 * that mirror the web KB's own grouping (`frontmatter.shelf`) — moving a
 * file into another folder under `sources/` and syncing regroups it on the
 * web too. `reportPull`/`reportPush`/`reportDoctor` below surface the
 * placement layer's own vocabulary (moved / fallback / conflict / hold) as
 * Notices — see push-plan.mjs's `summarizePlacementHolds` for the shared,
 * platform-neutral wording both this file and kb.mjs render.
 *
 * Status + undo (T10.3): `reportPull`/`reportPush`/`reportDoctor` each build
 * a `LastSync` record (activity.ts) from data they already have in hand —
 * NOT a re-fetch — and hand it to `recordLastSync`, which the status bar's
 * glyph (`setStatus`'s `✓`/`↻`/`⚠` prefix) and the click-to-open
 * `ActivityModal` both read. `syncNow` runs pull then push and, having both
 * records, does one more `recordLastSync` merging them under `kind: "sync"`
 * — otherwise push's own record (kind "push") would silently overwrite and
 * lose the pull half's conflicts from the panel. A pull-side `-conflict`
 * entry that lands on a manifest-declared system zone gets ONE extra,
 * separate, zero-extra-network Notice pointing at Check integrity — see the
 * end of `reportPull` — because pull's ordinary server-wins handling already
 * silently fixed it by the time anyone reads the Notice, and that's worth
 * knowing even though nothing more needs doing.
 *
 * Ambient sync (T10.2): new installs (and, after a one-time migration, every
 * EXISTING install) default to autoSyncMinutes=5 and autoPushEnabled=true —
 * "sync just happens" is the product default now, not an opt-in. Auto-PUSH
 * is a SEPARATE mechanism from the auto-sync PULL interval above: instead of
 * a fixed clock, `src/ambient.ts`'s `QuietDebouncer` watches vault
 * modify/create/rename events and fires ~45s after they go quiet (see
 * `setupAmbientPush()` below) — "push once you've stopped typing", which is
 * a different question than "has N minutes elapsed" and needs a different
 * mechanism to answer. An ambient push always runs `silent: true`: it never
 * pops a Notice for its own routine outcome (success, conflict, hold, zone
 * skip, …) — those land in the `LastSync` record same as any other push, so
 * the status bar glyph and Activity panel still surface them; only a
 * signed-out error stays loud (see `handleSyncError`), because that's the
 * one outcome silence would actively hide something the user must act on.
 *
 * Subfolder mode (T10.4): `settings.baseFolder` (default "" = vault root,
 * byte-identical to every prior version) lets a user sync into a folder
 * INSIDE an existing vault — e.g. "Twins KB/" — instead of taking over the
 * whole vault. `platform()` below re-normalizes it (`subfolder.ts`'s
 * `normalizeBaseFolder`) on every call; `ObsidianPlatform` is the only thing
 * that ever sees the raw prefix — this file, the shared engine, and the
 * journal all stay exactly as prefix-unaware as before. Changing the folder
 * AFTER a journal already exists is allowed (never destructive — no file is
 * ever moved on a setting change alone) but starts the NEXT sync fresh in
 * the new folder; the settings tab shows a one-time Notice explaining that.
 *
 * v0.6 — two small trust seams:
 * (a) Twin picker view-only UX: the settings dropdown labels non-owner
 *     memberships "— view-only" (GET /api/sync/twins's `tier`), the picked
 *     tier is persisted (`settings.twinTier`, back-filled from any pull's
 *     manifest for free-text slugs), and pulling a non-owner twin into the
 *     vault ROOT (empty baseFolder) asks ONE explicit confirm first
 *     (`confirmWholeVaultViewOnly` — remembered per slug; background pulls
 *     never prompt and never proceed unconfirmed). Push was already
 *     view-only-guarded (server 403 + push-core's placement skip) — no
 *     change there.
 * (b) SYNC-CONTRACT DECIDE-4: the shared engine (push-plan.mjs's
 *     `screenMissingVisibility`, default ON) skips any content .md whose
 *     frontmatter lacks a `visibility:` key the server would honor — the
 *     server write doors fail open to guest (= public) on a missing key.
 *     `settings.allowMissingVisibility` (Advanced, default OFF) is the
 *     explicit opt-out; skips land in the push Notice, the ⚠ status glyph
 *     (`hasTrouble`), and the Activity panel (`visibilitySkips`).
 */
import { App, Modal, Plugin, PluginSettingTab, Setting, Notice, TFile, requestUrl, requireApiVersion } from "obsidian";
import { reconcile } from "../engine/core.mjs";
import { push as runPush } from "../engine/push-core.mjs";
import { doctor as runDoctor } from "../engine/doctor-core.mjs";
import { summarizePlacementHolds, zoneOfPatterns } from "../engine/push-plan.mjs";
import { ObsidianPlatform, type TwinListing } from "./platform";
import { shouldCheckNow, hasFreshData } from "./freshness";
import { DEFAULT_QUIET_MS, QuietDebouncer, shouldAutoPush } from "./ambient";
import { normalizeBaseFolder } from "./subfolder";
import { ActivityModal, entryLabel, type ActivityHost, type LastSync } from "./activity";
import { FileHistoryModal, type FileHistoryHost } from "./history";

interface Settings {
  server: string;
  slug: string;
  autoSyncMinutes: number; // 0 = off
  autoPushEnabled: boolean; // T10.2 — quiet-period auto-push, default ON
  email: string; // NON-secret: remembered so re-sign-in only needs the password
  placementHintShown: boolean; // one-time 0.3.x upgrade hint (run Resync once to organize sources/)
  ambientDefaultsApplied: boolean; // T10.2 — one-time migration flag, see onload()
  /** T10.4 — folder INSIDE this vault to sync into, already normalized
   *  on every write (see subfolder.ts's `normalizeBaseFolder`). "" (default)
   *  = vault root, today's behavior, byte-identical, no migration needed for
   *  any existing install. */
  baseFolder: string;
  /** v0.6 (twin-picker view-only UX) — the selected twin's membership tier
   *  as last seen from GET /api/sync/twins (dropdown pick / picker refresh)
   *  or a completed pull's manifest. "" = unknown (free-text slug entry, or
   *  never fetched) — the whole-vault confirm below only fires on a KNOWN
   *  non-owner tier, so unknown degrades to today's behavior. NOT a security
   *  boundary: the server enforces tier on every write regardless. */
  twinTier: string;
  /** v0.6 — slug the user has explicitly confirmed whole-vault (empty Sync
   *  folder) pulling for despite being a non-owner there. Compared against
   *  the CURRENT slug, so switching twins re-arms the confirm on its own. */
  wholeVaultConfirmedSlug: string;
  /** v0.6 (SYNC-CONTRACT DECIDE-4) — opt OUT of the missing-visibility push
   *  guard: OFF (default) skips any content .md whose frontmatter lacks a
   *  `visibility:` key (the server would default it to guest = public); ON
   *  pushes such files as-is. See push-plan.mjs screenMissingVisibility. */
  allowMissingVisibility: boolean;
}
// T10.2: autoSyncMinutes's default flips 0 → 5 here. This DEFAULTS object only
// governs FRESH installs (nothing in loadData() yet) — existing installs with
// a saved settings blob get their own value back from the merge below and are
// handled by the one-time migration in onload(), not by this constant.
const DEFAULTS: Settings = {
  server: "https://digital-twins-kb.vercel.app",
  slug: "",
  autoSyncMinutes: 5,
  autoPushEnabled: true,
  email: "",
  placementHintShown: false,
  ambientDefaultsApplied: false,
  baseFolder: "",
  twinTier: "",
  wholeVaultConfirmedSlug: "",
  allowMissingVisibility: false,
};
// T10.2 — how long the vault must go quiet (no modify/create/rename) before
// an ambient auto-push fires. See cli/lib/ambient.mjs's QuietDebouncer.
// The NUMBER is shared with the desktop shell (desktop ticket 12), which runs
// the same ambient push while the computer is on: two hosts pushing the same
// vault on two different quiet periods would be a difference no UI explains.
const QUIET_MS = DEFAULT_QUIET_MS;

export default class TwinsKbSyncPlugin extends Plugin implements ActivityHost, FileHistoryHost {
  settings: Settings = { ...DEFAULTS };
  private status!: HTMLElement;
  private busy = false;
  /** T10.3 — the last completed pull/push/sync/doctor, or null before any
   *  real (non-dry-run) operation has finished this session. Drives the
   *  status bar glyph and the ActivityModal; never persisted to disk. */
  lastSync: LastSync | null = null;
  /** A4 — what changed in the CLOUD (server KB history) since the last
   *  completed pull, as ready-to-render lines (ActivityModal's "What changed
   *  in the cloud" section). Session-only, like `lastSync`; `null` before
   *  `digestCloudActivity` has ever populated it. */
  recentCloudActivity: string[] | null = null;
  /** A4 — cutoff for the NEXT digest: entries strictly newer than this are
   *  "new since last time". Seeded at plugin load (rather than left unset)
   *  so the very first digest-eligible pull doesn't dump this session's
   *  entire visible history — only genuinely new activity going forward. */
  private lastPullDigestTs: number = Date.now();

  async onload() {
    this.settings = { ...DEFAULTS, ...(await this.loadData()) };
    // T10.2 one-time ambient-defaults migration. `autoSyncMinutes: 0` in an
    // EXISTING user's saved settings is the OLD default (pre-0.4.2 DEFAULTS
    // had 0) — nobody who installed before today ever made an affirmative
    // choice of "off", because "off" was simply what a fresh install always
    // started at. There was no product reason to choose 0 back then, so it
    // isn't a preference worth preserving; bump it to the new default (5)
    // exactly once. `ambientDefaultsApplied` makes this genuinely one-time:
    // a user who later sets autoSyncMinutes back to 0 on purpose (a REAL
    // choice, made after this migration already ran) keeps it forever — the
    // flag prevents any future load from re-flipping it. autoPushEnabled
    // needs no equivalent migration: it's a brand-new field, so the ordinary
    // `{...DEFAULTS, ...loadData()}` merge above already hands every
    // existing install DEFAULTS.autoPushEnabled (true) for free, same as any
    // fresh install — there's no OLD value it could clobber.
    if (!this.settings.ambientDefaultsApplied) {
      if (this.settings.autoSyncMinutes === 0) this.settings.autoSyncMinutes = 5;
      this.settings.ambientDefaultsApplied = true;
      await this.saveData(this.settings);
    }

    this.status = this.addStatusBarItem();
    this.status.style.cursor = "pointer";
    this.status.setAttribute("aria-label", "Twins KB — click for details");
    this.status.onClickEvent(() => new ActivityModal(this.app, this).open());
    this.setStatus("Twins KB: idle");

    // Bidirectional now (T5) — the ribbon does a full sync (pull then push),
    // not just pull; the standalone Pull command still exists below.
    this.addRibbonIcon("refresh-cw", "Sync Twins KB (pull + push)", () => this.syncNow());
    this.addCommand({ id: "pull", name: "Pull now", callback: () => this.pull() });
    this.addCommand({ id: "push", name: "Push local edits", callback: () => this.push() });
    this.addCommand({ id: "sync-now", name: "Sync now (pull + push)", callback: () => this.syncNow() });
    this.addCommand({ id: "status", name: "Status (dry run)", callback: () => this.pull({ dryRun: true }) });
    this.addCommand({ id: "resync", name: "Resync (rebuild baseline)", callback: () => this.pull({ resync: true }) });
    this.addCommand({ id: "check-integrity", name: "Check integrity", callback: () => this.checkIntegrity() });
    this.addCommand({ id: "check-integrity-fix", name: "Check integrity (fix)", callback: () => this.checkIntegrity({ fix: true }) });
    // A2: per-file server-side history — resolves the active file the same
    // way the file-menu item below does; outside the sync scope just says so.
    this.addCommand({
      id: "file-history",
      name: "View history for current file",
      callback: () => {
        const file = this.app.workspace.getActiveFile();
        if (!file) { new Notice("Twins KB: no active file."); return; }
        const rel = this.platform().relOf(file.path);
        if (rel == null) { new Notice("This file isn't inside the Twins KB sync scope."); return; }
        void this.openFileHistory(rel, file.path);
      },
    });
    this.addSettingTab(new TwinsKbSettingTab(this));

    this.applyAutoSync();
    // T7 freshness: registered unconditionally (registerDomEvent auto-unwinds
    // on unload) — shouldCheckNow() gates on the CURRENT autoSyncMinutes on
    // every call, so flipping the setting at runtime takes effect immediately
    // without needing to re-register the listener.
    this.registerDomEvent(window, "focus", () => { void this.onWindowFocus(); });
    // T10.2 ambient auto-push — see setupAmbientPush()'s own docstring.
    this.setupAmbientPush();

    // A2: per-file server-side history — only for files inside the sync scope.
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (!(file instanceof TFile) || file.extension !== "md") return;
      const rel = this.platform().relOf(file.path);
      if (rel == null) return;
      menu.addItem((item) => item.setTitle("Twins KB: View history").setIcon("history").onClick(() => this.openFileHistory(rel, file.path)));
    }));

    // T9.3 follow-up (Vincent dogfood, 2026-07-10): a journal built before the
    // placement layer never re-homes existing files on its own — incremental
    // pulls only place rows that ARRIVE, and an up-to-date journal receives
    // none. The one-time bridge is a Resync; without this hint nobody learns
    // that. Fire-and-forget: never blocks onload, never throws.
    void this.maybeShowPlacementUpgradeHint();
  }

  onunload() {}

  /** One-time, best-effort: an existing pre-0.3 journal (has synced pages,
   *  zero localPath fields anywhere, sources/ present) gets a single Notice
   *  pointing at Resync. A FULL pull marks the hint moot instead (see pull()),
   *  so fresh installs and already-resynced vaults never see it. */
  private async maybeShowPlacementUpgradeHint(): Promise<void> {
    try {
      if (this.settings.placementHintShown || !this.settings.slug) return;
      const state: any = await this.platform().loadState();
      const pages = state?.pages ?? {};
      const keys = Object.keys(pages);
      if (!(Number(state?.cursor) > 0) || keys.length === 0) return; // never synced — first pull is full, auto-places
      const anyPlaced = keys.some((k) => pages[k]?.localPath);
      const anySources = keys.some((k) => k.startsWith("sources/"));
      if (anyPlaced || !anySources) return;
      new Notice("Twins KB 0.3: sources/ can now mirror the web KB's topic folders — run “Resync (rebuild baseline)” once to organize your existing files (nothing is deleted).", 15_000);
      this.settings.placementHintShown = true;
      await this.saveData(this.settings);
    } catch { /* best-effort — a broken/absent journal is pull's problem, not the hint's */ }
  }

  platform(): ObsidianPlatform {
    return new ObsidianPlatform(
      { app: this.app, requestUrl, requireApiVersion },
      {
        server: this.settings.server.replace(/\/+$/, ""),
        slug: this.settings.slug.trim().toLowerCase(),
        // T10.4: re-normalized on every call (cheap, pure) rather than
        // trusted from disk — a hand-edited or pre-T10.4 data.json is never
        // a source of an unsafe baseFolder reaching the adapter.
        baseFolder: normalizeBaseFolder(this.settings.baseFolder).value,
      },
    );
  }

  /** A2: opens FileHistoryModal for `rel` (sync-root-relative, from the
   *  file-menu item / command above). `rel` is the DISK-relative path — but
   *  the journal's key (what the server's history endpoint wants as `path`)
   *  is the page's IDENTITY path, and placement (T9.1) can shelve a page at
   *  a different disk location than its server identity (see the journal's
   *  `localPath` field). So this resolves identity-from-disk-path first:
   *  if `rel` isn't itself a journal key, look for the entry whose
   *  `localPath` matches it instead. Falls back to `rel` itself when the
   *  state can't be read or no match is found (best-effort, same as every
   *  other journal read in this file). */
  private async openFileHistory(rel: string, diskPath: string): Promise<void> {
    let identity = rel;
    try {
      const state: any = await this.platform().loadState();
      if (state?.pages && !state.pages[rel]) {
        const hit = Object.entries(state.pages).find(([, e]) => (e as any)?.localPath === rel);
        if (hit) identity = hit[0];
      }
    } catch { /* best-effort — an unreadable journal just means "assume disk path is identity" */ }
    new FileHistoryModal(this.app, this, identity, diskPath.split("/").pop() ?? identity).open();
  }

  /** FileHistoryHost — a revert happened in the CLOUD (undo-ingest), so a
   *  pull materializes it locally, same "silent like ambient" treatment as
   *  every other background-triggered pull in this file (applyAutoSync's
   *  interval, onWindowFocus's freshness check). */
  afterRevert(): void {
    void this.pull({ silent: true });
  }

  /** T10.3: prefixes the existing status text with a state glyph — ↻ while
   *  a sync is running, ⚠ when the last completed one left something worth
   *  a look (conflicts / placement holds / placement overrides / doctor
   *  drift), ✓ otherwise. No glyph at all before anything has ever
   *  completed (fresh install, signed-out, mid-error-before-first-sync) —
   *  there's no "state" yet to report on. */
  private setStatus(text: string) {
    const glyph = this.busy ? "↻" : this.lastSync ? (this.hasTrouble(this.lastSync) ? "⚠" : "✓") : "";
    this.status.setText(glyph ? `${glyph} ${text}` : text);
  }

  private hasTrouble(s: LastSync): boolean {
    return (
      s.conflicts.length > 0 ||
      s.holds.length > 0 ||
      (s.placementConflicts?.length ?? 0) > 0 ||
      // v0.6 DECIDE-4: a visibility-skipped file stays unsynced until the
      // user acts (add the key, or flip the Advanced opt-out) — and ambient
      // pushes are silent, so the ⚠ glyph is how they find out at all.
      (s.visibilitySkips?.length ?? 0) > 0 ||
      (s.kind === "doctor" && (s.counts?.drifted ?? 0) > 0)
    );
  }

  /** T10.3: the single place that writes `this.lastSync` — called from
   *  reportPull/reportPush/reportDoctor (each already has everything below
   *  in hand from the operation it just ran) and from syncNow's post-merge
   *  step. Always stamps `when` fresh; callers never do. */
  private recordLastSync(partial: Omit<LastSync, "when">) {
    this.lastSync = { when: Date.now(), ...partial };
  }

  private autoSyncId: number | null = null;
  applyAutoSync() {
    if (this.autoSyncId !== null) { window.clearInterval(this.autoSyncId); this.autoSyncId = null; }
    const m = Number(this.settings.autoSyncMinutes) || 0;
    if (m > 0) {
      // This interval stays pull-only — it's the freshness baseline (T7), a
      // periodic "did the cloud move?" check on a fixed clock. Auto-PUSH
      // (T10.2) is a SEPARATE mechanism — see setupAmbientPush()/ambient.ts
      // below — because "have I stopped typing" and "has N minutes elapsed"
      // are different questions that need different triggers to answer.
      this.autoSyncId = window.setInterval(() => this.pull({ silent: true }), m * 60_000);
      this.registerInterval(this.autoSyncId);
    }
  }

  // ---------- ambient auto-push: quiet-period debounce (sync-loop T10.2) -----
  private ambientDebouncer = new QuietDebouncer(QUIET_MS);
  /** Registers the vault-event listeners that feed the debouncer, plus a
   *  cheap 5s poll that fires an actual silent push once the quiet period has
   *  elapsed AND `shouldAutoPush`'s gate passes. Both the vault listeners and
   *  the poll interval are registered UNCONDITIONALLY (same pattern as T7's
   *  focus listener) — the gate re-reads `this.settings.autoPushEnabled` on
   *  every poll, so toggling the setting at runtime takes effect immediately
   *  with no re-registration needed. */
  private setupAmbientPush() {
    /**
     * `file.path` is VAULT-relative, so the machinery folder to skip is
     * `<baseFolder>/.kb/` — not the bare `.kb/` this used to test. In subfolder
     * mode the two are different strings, and since desktop ticket 16 the
     * engine writes `.kb/lock` on EVERY push, so the miss is now a
     * push-writes-a-file-that-re-arms-the-timer shape.
     *
     * It is defence in depth rather than a fix for a live loop — verified both
     * ways: the shared ignore matcher already refuses `.kb/lock`
     * (`buildMatcher([])(".kb/lock") === true`, and `.kb/` is an un-negatable
     * DEFAULT_IGNORE), and the desktop watcher filters the same path at any
     * depth. So nothing was actually looping; this just stops the plugin's own
     * gate from being the one layer that was wrong. Re-normalized on every call
     * for the same reason `platform()` does it: the setting can change at
     * runtime and an unnormalized value must never reach a path comparison.
     */
    const isAmbientPath = (path: string) => {
      const base = normalizeBaseFolder(this.settings.baseFolder).value;
      const prefix = base ? `${base}/` : "";
      return !path.startsWith(`${prefix}.kb/`) && !path.startsWith(".obsidian/");
    };
    const onVaultEvent = (file: { path: string }) => {
      if (!isAmbientPath(file.path)) return;
      this.ambientDebouncer.noteEvent(Date.now());
    };
    // modify/create/rename only — NOT "delete": push never deletes cloud
    // pages, so a delete-only burst (e.g. cleaning up notes) has nothing an
    // auto-push would even send; waking the debouncer for it would just be a
    // pointless push attempt 45s later.
    this.registerEvent(this.app.vault.on("modify", onVaultEvent));
    this.registerEvent(this.app.vault.on("create", onVaultEvent));
    this.registerEvent(this.app.vault.on("rename", onVaultEvent));

    const pollId = window.setInterval(() => {
      if (!this.ambientDebouncer.due(Date.now())) return;
      const gate = shouldAutoPush({
        enabled: this.settings.autoPushEnabled,
        signedIn: this.platform().hasCredentials(),
        slugSet: Boolean(this.settings.slug),
        busy: this.busy,
      });
      if (gate) { void this.push({ silent: true }); return; }
      // due() already consumed this window's one-time fire (by design — see
      // QuietDebouncer's own docstring). If the ONLY reason we didn't push
      // was transient (a manual sync is mid-flight, or the token refresh
      // hasn't resolved yet) rather than a real "off" setting, re-arm so the
      // next quiet period tries again in another QUIET_MS instead of staying
      // silent forever until some unrelated vault edit happens to occur.
      if (this.settings.autoPushEnabled && Boolean(this.settings.slug)) this.ambientDebouncer.noteEvent(Date.now());
    }, 5_000);
    this.registerInterval(pollId);
  }

  // ---------- freshness: focus-triggered adaptive poll (sync-loop T7) ----------
  private lastFocusCheck: number | null = null;
  /** Window regained focus. A cheap manifest() check (1 RTT, no page bodies)
   *  short-circuits straight to a silent pull() when the cloud has moved past
   *  our journal cursor — entirely best-effort: any failure (signed out,
   *  offline, slug not set) is swallowed, the interval poll is still there. */
  private async onWindowFocus(): Promise<void> {
    const autoSyncMinutes = Number(this.settings.autoSyncMinutes) || 0;
    if (!shouldCheckNow(this.lastFocusCheck, Date.now(), autoSyncMinutes)) return;
    this.lastFocusCheck = Date.now();
    if (this.busy || !this.settings.slug) return; // a real sync is running, or nothing configured yet
    const platform = this.platform();
    if (!platform.hasCredentials()) return; // signed out — never surface a Notice from a background check
    try {
      await platform.getToken();
      const [manifest, state] = await Promise.all([platform.manifest(), platform.loadState()]);
      if (hasFreshData(manifest.max_seq, state?.cursor)) await this.pull({ silent: true });
    } catch {
      /* best-effort — the interval pull is the fallback, never surface this */
    }
  }

  /** Guards shared by pull/push/syncNow/checkIntegrity: single-flight +
   *  slug-configured + signed-in. Returns the platform to use, or null if the
   *  caller already reported why it can't proceed (Notice shown, status set). */
  private async guard(opts: { silent?: boolean } = {}): Promise<ObsidianPlatform | null> {
    if (this.busy) { if (!opts.silent) new Notice("Twins KB: a sync is already running"); return null; }
    if (!this.settings.slug) { new Notice("Twins KB: set your twin slug in settings first"); return null; }
    const platform = this.platform();
    if (!platform.hasCredentials()) { new Notice("Twins KB: sign in from settings first"); this.setStatus("Twins KB: signed out"); return null; }
    return platform;
  }

  /** v0.6 — keep `settings.twinTier` fresh from any manifest already in
   *  hand (every completed pull/sync has one): the settings tab's dropdown
   *  is the PRIMARY tier source, but a free-text-entered slug never goes
   *  through it — this back-fill makes the whole-vault confirm below work
   *  for those users too, from their second pull onward. Fire-and-forget
   *  persistence, never blocks the sync that produced the manifest. */
  private noteTier(manifest: any): void {
    const tier = String(manifest?.tier ?? "");
    if (!tier || tier === this.settings.twinTier) return;
    this.settings.twinTier = tier;
    void this.saveData(this.settings);
  }

  /** v0.6 (twin-picker view-only UX): pulling a twin you DON'T own into the
   *  vault ROOT (no Sync folder set) mixes someone else's whole KB into your
   *  own notes — worth one explicit confirm before the first write. Returns
   *  true when the operation may proceed. Rules:
   *    - dry-run previews write nothing → always proceed;
   *    - owner tier, unknown tier, or a Sync folder set → proceed (unknown
   *      degrades to pre-v0.6 behavior — the tier is back-filled by
   *      `noteTier` after the first pull, so the confirm catches up);
   *    - already confirmed for THIS slug → proceed (switching twins re-arms
   *      automatically — the stored slug no longer matches);
   *    - background (silent) operations NEVER prompt and never proceed
   *      unconfirmed — auto-sync starts working right after the user's first
   *      confirmed manual Pull/Sync;
   *    - otherwise: modal confirm; a yes is remembered per-slug. */
  private async confirmWholeVaultViewOnly(opts: { silent?: boolean; dryRun?: boolean } = {}): Promise<boolean> {
    if (opts.dryRun) return true;
    const tier = this.settings.twinTier;
    if (!tier || tier === "owner") return true;
    if (normalizeBaseFolder(this.settings.baseFolder).value !== "") return true;
    if (this.settings.wholeVaultConfirmedSlug === this.settings.slug) return true;
    if (opts.silent) return false;
    const twin = this.settings.slug;
    const ok = await new Promise<boolean>((resolve) => {
      new ConfirmModal(this.app, {
        title: "Pull a view-only twin into your vault root?",
        body: `You're a guest on "${twin}" and no Sync folder is set — this will write ${twin}'s pages into your vault root, mixed in with your own notes. Set a Sync folder in the plugin settings first (recommended), or continue anyway.`,
        cta: "Pull into vault root",
      }, resolve).open();
    });
    if (ok) {
      this.settings.wholeVaultConfirmedSlug = this.settings.slug;
      await this.saveData(this.settings);
    } else {
      this.setStatus("Twins KB: idle");
    }
    return ok;
  }

  /** T10.2: `opts.silent` (an ambient auto-push, or any other silent-mode
   *  caller) suppresses every Notice EXCEPT signedOut — a dead/revoked
   *  session needs the user's action (re-auth), so silently eating that one
   *  would leave sync quietly broken with no way for the user to find out
   *  short of noticing the status bar never says ✓ again. Every other error
   *  (breaker, collision, paths, offline, transient auth-busy, …) is exactly
   *  the kind of thing an unattended background push should absorb and
   *  retry later, not interrupt the user's typing over. */
  private handleSyncError(e: any, opts: { silent?: boolean } = {}) {
    const msg = e?.message ?? String(e);
    if (e?.signedOut) {
      // getToken already cleared the dead token — the settings will now show
      // the sign-in form (email pre-filled). Tell the user plainly, silent
      // mode or not.
      new Notice(`Twins KB: ${msg}`, 10_000);
      this.setStatus("Twins KB: signed out — sign in again");
      return;
    }
    // Desktop ticket 16: `.kb/lock` contention is now a REACHABLE outcome for
    // this plugin (its withLock takes the real file lock, so the `kb` CLI or
    // the desktop shell can genuinely be holding the folder). Matched on
    // `kind`, never on the message text.
    //
    // SILENT AND ATTENDED ARE NOT THE SAME CASE HERE, and an earlier version of
    // this branch treated them as one. A background auto-push that loses the
    // lock really does retry on the next quiet period, so a status line is
    // enough. A user who just CLICKED Push gets nothing back from a status line
    // they may not be looking at — and "it retries by itself" is false for them
    // whenever auto-push is off, which is exactly the configuration in which
    // someone clicks Push. So the attended path says so out loud; the message
    // carries the lock's path, which on a stuck folder is the only recourse.
    if (e?.kind === "lock") {
      if (!opts.silent) new Notice(`Twins KB: ${msg}`, 8_000);
      this.setStatus("Twins KB: another sync holds this folder — will retry");
      return;
    }
    if (opts.silent) { this.setStatus("Twins KB: error"); return; }
    if (e?.kind === "breaker") {
      new Notice(`Twins KB: ${msg}\n\nRun "Resync" or re-pull with force only if this is intended.`, 12_000);
    } else if (e?.kind === "collision" || e?.kind === "paths") {
      new Notice(`Twins KB: ${msg}`, 12_000);
    } else {
      new Notice(`Twins KB: ${msg}`, 8_000);
    }
    this.setStatus("Twins KB: error");
  }

  // ---------- pull ----------
  async pull(opts: { dryRun?: boolean; resync?: boolean; force?: boolean; silent?: boolean } = {}) {
    const platform = await this.guard(opts);
    if (!platform) return;
    if (!(await this.confirmWholeVaultViewOnly(opts))) return; // v0.6 view-only whole-vault gate
    this.busy = true;
    this.setStatus("Twins KB: pulling…");
    try {
      const r: any = await reconcile(platform, { dryRun: opts.dryRun, resync: opts.resync, force: opts.force });
      this.noteTier(r?.manifest);
      const pullRecord = this.reportPull(r, opts);
      // A FULL reconcile just placed everything the shelf says — the one-time
      // Resync upgrade hint (maybeShowPlacementUpgradeHint) is moot forever.
      if (!opts.dryRun && r.mode === "full" && !this.settings.placementHintShown) {
        this.settings.placementHintShown = true;
        void this.saveData(this.settings);
      }
      // A4: pull digest — best-effort, fire-and-forget, panel-only (never a
      // Notice, ambient pulls stay silent). `pullRecord` is already undefined
      // for a dry-run (reportPull's own rule); resync is excluded too — its
      // counts are a one-time local re-materialization against the existing
      // baseline, not new cloud history, so it's never worth the extra
      // network round-trip. A no-op pull (nothing applied) skips it for the
      // same reason. Read `lastPullDigestTs` BEFORE overwriting it — the
      // digest looks for entries newer than the cutoff from the PREVIOUS
      // digest-eligible pull, not this one.
      if (pullRecord && !opts.resync && hasAppliedChange(pullRecord.counts)) {
        void this.digestCloudActivity(this.lastPullDigestTs);
        this.lastPullDigestTs = Date.now();
      }
    } catch (e: any) {
      this.handleSyncError(e, opts);
    } finally {
      this.busy = false;
    }
  }

  /** @returns the T10.3 LastSync record this pull built, or `undefined` for
   *  a dry-run (a preview isn't a completed sync — see `recordLastSync`'s
   *  docstring). `syncNow` uses the return value to merge this with push's
   *  own record; `pull()` itself ignores it (the recording already happened
   *  as a side effect below). */
  private reportPull(r: any, opts: { dryRun?: boolean; resync?: boolean; silent?: boolean }): Omit<LastSync, "when"> | undefined {
    const p = r.plan;
    const created = p.entries.filter((e: any) => e.action === "create").length;
    const updated = p.entries.filter((e: any) => e.action === "overwrite" || e.action === "overwrite-conflict").length;
    const moved = p.entries.filter((e: any) => e.action === "move").length;
    const deleted = p.deletions;
    if (opts.dryRun) {
      const parts = [created && `${created} new`, updated && `${updated} updated`, moved && `${moved} to move`, deleted && `${deleted} to delete`, p.conflicts.length && `${p.conflicts.length} conflicts`].filter(Boolean);
      new Notice(parts.length ? `Twins KB would pull: ${parts.join(", ")}` : "Twins KB: in sync");
      this.setStatus("Twins KB: " + (parts.length ? "changes pending" : "in sync"));
      this.reportPlacementPullNotices(p, false); // dry-run is never "silent" — it's an explicit status check
      return undefined;
    }
    const n = r.counts;
    const parts = [n.created && `${n.created} new`, n.updated && `${n.updated} updated`, n.moved && `${n.moved} moved into topic folders`, n.deleted && `${n.deleted} removed`].filter(Boolean);
    const summary = parts.length ? parts.join(", ") : "already up to date";
    if (!opts.silent || parts.length) new Notice(`Twins KB pulled: ${summary}${n.stashed ? ` · ${n.stashed} backed up to .kb/bak/` : ""}`);

    // T10.3: record BEFORE setStatus() below, so the status glyph reflects
    // THIS pull's outcome, not whatever the previous one left behind.
    // `conflictPaths` uses `localPath ?? path` (the actual DISK location,
    // possibly a shelved sources/ folder) — that's what materialize.mjs/
    // platform.ts's own `stash()` used as the bak key, so it's what the
    // Activity panel needs to find a matching bak entry by, and it's the
    // path the user actually sees in their file tree.
    const conflictEntries = p.entries.filter((e: any) => e.action === "overwrite-conflict" || e.action === "delete-conflict");
    const conflictPaths: string[] = conflictEntries.map((e: any) => e.localPath ?? e.path);
    const record: Omit<LastSync, "when"> = {
      kind: "pull",
      summary,
      counts: n,
      conflicts: conflictPaths,
      // I-P6 fallbacks (plan.mjs's placementFallbacks) don't carry a `reason`
      // string the way push's placementHolds do — adapt into the same shape
      // so the panel renders both through summarizePlacementHolds's ONE
      // wording function (they'll bucket as "other", which is honest: this
      // isn't one of push-plan.mjs's four named hold reasons).
      holds: (p.placementFallbacks ?? []).map((f: any) => ({ path: f.path, reason: `relocation target "${f.fallbackTo}" collides with an existing file — kept at its original path` })),
      placementConflicts: p.placementConflicts ?? [],
      zoneSkips: [],
      stashedCount: n.stashed ?? 0,
    };
    this.recordLastSync(record);

    this.setStatus(`Twins KB: ${parts.length ? summary : "in sync"} · ${stampShort()}`);
    if (r.rebound) new Notice(`Twins KB: sync journal was for "${r.rebound.from}" — rebuilt for "${r.rebound.to}" (nothing local was deleted).`, 10_000);
    if (r.drift) new Notice(`Twins KB: holding ${r.drift.held} pages, server has ${r.drift.server} — run Resync.`, 10_000);
    // T9.3: silent-mode semantics — a background auto-sync pull that found
    // nothing else worth a toast (parts.length === 0) also stays quiet about
    // the lower-severity placement notices below (fallbacks/pending moves);
    // placementConflicts is high-severity enough to always surface (same
    // precedent as rebound/drift above, which are unconditional).
    this.reportPlacementPullNotices(p, Boolean(opts.silent) && !parts.length);
    if (!opts.dryRun && n.moved > 0 && r.hadLocalPathBefore === false) {
      new Notice("Twins KB: sources/ is now organized by topic to match the web KB — files were renamed locally, nothing was lost.", 10_000);
    }

    // T10.3 (D): a gentle, ZERO-extra-network nudge — derived entirely from
    // this pull's own plan + the manifest already in hand (r.manifest.zones),
    // never a fresh doctor-core run (that re-fetches the full listing; per-
    // sync cost is unacceptable). A system-zone `-conflict` entry means a
    // protected file WAS locally modified — pull's ordinary server-wins
    // handling already restored it (bak'd first, same as any other
    // conflict) by the time this Notice shows, which is exactly why it
    // points at Check integrity rather than offering to fix anything itself.
    const zones = r.manifest?.zones;
    if (zones && conflictEntries.length) {
      const zoneHit = conflictEntries.filter((e: any) => {
        const zone = zoneOfPatterns(e.path, zones);
        return zone === "derived" || zone === "append_only";
      });
      if (zoneHit.length) {
        new Notice(`Twins KB: ${zoneHit.length} system file(s) look locally modified — open "Check integrity (fix)" to restore them.`, 10_000);
      }
    }
    return record;
  }

  /** A4 — "what changed in the cloud since the last completed pull". Reads
   *  the same server KB history timeline activity.ts's History section
   *  reads (`platform.history()`), filters it down to what's newer than
   *  `sinceMs`, and stores up to 8 ready-to-render lines in
   *  `recentCloudActivity` for the ActivityModal. Best-effort end to end:
   *  any failure (offline, signed out, older server without the endpoint)
   *  leaves `recentCloudActivity` exactly as it was — never cleared, never a
   *  Notice, same "ambient pulls stay silent" rule as the rest of pull(). */
  private async digestCloudActivity(sinceMs: number): Promise<void> {
    let history: any;
    try {
      history = await this.platform().history({ limit: 20 });
    } catch {
      return; // best-effort — leave recentCloudActivity untouched
    }
    const raw: any[] = Array.isArray(history?.entries) ? history.entries : [];
    const fresh = raw.filter((e) => {
      const t = Date.parse(e?.created_at);
      return Number.isFinite(t) && t > sinceMs;
    });
    // v1 tradeoff: this plugin's OWN ambient/manual pushes are exactly the
    // noise this digest exists to cut through (see `hasTrouble`'s docstring
    // for the broader "own footprint" theme), so they're excluded by
    // identity here — `meta.client` doesn't carry a per-install id, so a
    // DIFFERENT machine's Obsidian plugin pushing to this same twin is
    // hidden too. Acceptable v1 blind spot, not something to fix this round.
    const others = fresh.filter((e) => !(e?.action === "sync" && e?.meta?.client === "obsidian"));
    this.recentCloudActivity = others.slice(0, 8).map((e) => entryLabel(e));
  }

  /** T9.3: placementConflicts (I-P3 server-wins override of a pending local
   *  move) get their OWN 10s Notice — too important to fold into the
   *  one-line summary above, unconditional on `quiet` (same precedent as the
   *  rebound/drift Notices in reportPull). Fallbacks (I-P6 name collision)
   *  and pending moves (T9.2) are lower severity and share a single toast;
   *  `quiet` suppresses that shared toast only (silent-mode semantics: an
   *  unattended auto-sync pull that found nothing else worth surfacing
   *  shouldn't surface this either). */
  private reportPlacementPullNotices(p: any, quiet: boolean) {
    if (p.placementConflicts?.length) {
      const pc = p.placementConflicts;
      const msg = pc.length === 1
        ? `your local move of ${pc[0].path} was overridden by a newer cloud regrouping`
        : `${pc.length} of your local moves were overridden by a newer cloud regrouping`;
      new Notice(`Twins KB: ${msg}.`, 10_000);
    }
    if (quiet) return;
    const fallback = p.placementFallbacks?.length ?? 0;
    const pendingMoves = p.entries.filter((e: any) => e.action === "pending-move" || e.action === "pending-move-ambiguous").length;
    if (fallback || pendingMoves) {
      const bits = [
        fallback && `${fallback} file(s) kept at their original path (name collision)`,
        pendingMoves && `${pendingMoves} local move(s) detected — will sync on push`,
      ].filter(Boolean);
      new Notice(`Twins KB: ${bits.join(" · ")}`, 8_000);
    }
  }

  // ---------- push (sync-loop T5) ----------
  async push(opts: { dryRun?: boolean; silent?: boolean } = {}) {
    const platform = await this.guard(opts);
    if (!platform) return;
    this.busy = true;
    this.setStatus("Twins KB: pushing…");
    try {
      const r: any = await runPush(platform, { dryRun: opts.dryRun, allowMissingVisibility: this.settings.allowMissingVisibility });
      this.reportPush(r, opts);
    } catch (e: any) {
      this.handleSyncError(e, opts);
    } finally {
      this.busy = false;
    }
  }

  /** Notice-form of kb.mjs's reportPush: counts + conflicts (with the "pull
   *  first" hint) + skipped system files, kept short for a toast.
   *  @returns the T10.3 LastSync record this push built, or `undefined` for
   *  a dry-run (same "a preview isn't a completed sync" rule as reportPull).
   *
   *  T10.2: `opts.silent` (an ambient auto-push) suppresses EVERY Notice
   *  below, including the plain summary — unlike reportPull's silent mode
   *  (which still surfaces a real change as a nudge: incoming cloud edits are
   *  new information), a push's summary is just telling you about your OWN
   *  edits, which you already know you made; the settings copy for Auto-push
   *  ("check the status bar") IS the contract. `recordLastSync` below still
   *  runs unconditionally, so conflicts/holds/zone-skips always reach the
   *  status glyph and the Activity panel even when no toast fires. */
  private reportPush(r: any, opts: { dryRun?: boolean; silent?: boolean }): Omit<LastSync, "when"> | undefined {
    const n = r.counts;
    const parts = [
      n.created && `${n.created} new`,
      n.updated && `${n.updated} updated`,
      n.placed && `${n.placed} move(s) synced to web groups`,
      n.conflict && `${n.conflict} conflict${n.conflict === 1 ? "" : "s"}`,
      n.refused && `${n.refused} refused`,
    ].filter(Boolean);
    const summary = parts.length ? parts.join(", ") : "already up to date";
    const verb = opts.dryRun ? "would push" : "pushed";
    if (!opts.silent) new Notice(`Twins KB ${verb}: ${summary}`);

    // T10.3: recorded BEFORE setStatus() below, same ordering reason as
    // reportPull. Push's own "conflict" count is a DIFFERENT shape than
    // pull's `-conflict` entries — nothing has been backed up yet (the
    // server refused the write outright; "pull first" IS the fix, not a
    // restore) — so it deliberately does NOT populate `conflicts` here; see
    // the LastSync interface's own docstring (activity.ts).
    let record: Omit<LastSync, "when"> | undefined;
    if (!opts.dryRun) {
      record = {
        kind: "push",
        summary,
        counts: n,
        conflicts: [],
        holds: r.placementHolds ?? [],
        placementConflicts: [],
        zoneSkips: r.skippedZone ?? [],
        visibilitySkips: r.skippedVisibility ?? [],
        stashedCount: 0,
      };
      this.recordLastSync(record);
    }

    this.setStatus(`Twins KB: ${parts.length ? summary : "in sync"} · ${stampShort()}`);
    if (opts.silent) return record; // T10.2 — everything past this point is a Notice; ambient push stays quiet, see docstring above

    if (!opts.dryRun && n.created) {
      // Latency honesty: pushed sources auto-file via the server-side patrol
      // (~5 min), not instantly like the web upload's client loop.
      new Notice("Twins KB: new sources queued for the librarian — auto-filed within ~5 min (or file now in Manage → Upload).", 8_000);
    }

    const conflicts = (r.report ?? []).filter((x: any) => x.status === "conflict");
    if (conflicts.length) {
      new Notice(`Twins KB: ${conflicts.length} file(s) changed on the cloud too — your edit was NOT sent. Run Pull first (backs up your edit to .kb/bak/), then push again.`, 12_000);
    }
    const refused = (r.report ?? []).filter((x: any) => String(x.status).startsWith("refused_"));
    if (refused.length) {
      new Notice(`Twins KB: ${refused.length} file(s) refused by the server (${refused[0].reason ?? refused[0].status}).`, 10_000);
    }
    if (r.skippedZone?.length) {
      new Notice(`Twins KB: ${r.skippedZone.length} system file(s) skipped (server-generated) — Pull refreshes your local copy from the server.`, 8_000);
    }
    // v0.6 DECIDE-4: the missing-visibility guard — mirror of the zone-skip
    // Notice above; the Activity panel lists the individual paths.
    if (r.skippedVisibility?.length) {
      new Notice(`Twins KB: ${r.skippedVisibility.length} file(s) NOT pushed — missing \`visibility:\` frontmatter (the server would make them public). Add \`visibility: owner|guest\` to each file, or turn on the Advanced setting to push them as-is.`, 12_000);
    }

    // T9.3: placement — non-owner skip, failed moves, and grouped/soft holds.
    // One Notice each, max, per the design ask (never one Notice per hold).
    const placementReport = r.placementReport ?? [];
    const nonOwnerSkips = placementReport.filter((x: any) => x.status === "skipped");
    if (nonOwnerSkips.length) {
      new Notice(`Twins KB: ${nonOwnerSkips.length} local move(s) not sent — you're a guest here; moves are view-only and will snap back on the next pull.`, 10_000);
    }
    const failedPlacements = placementReport.filter((x: any) => x.status === "failed");
    if (failedPlacements.length) {
      new Notice(`Twins KB: ${failedPlacements.length} move(s) failed to reach the cloud — will retry automatically on the next push.`, 8_000);
    }
    if (r.placementHolds?.length) {
      const lines = summarizePlacementHolds(r.placementHolds);
      if (lines.length) new Notice(`Twins KB: ${lines.join(" · ")}`, 10_000);
    }
    return record;
  }

  // ---------- sync = pull, then push (sync-loop T5) ----------
  async syncNow(opts: { dryRun?: boolean; force?: boolean; silent?: boolean } = {}) {
    const platform = await this.guard(opts);
    if (!platform) return;
    if (!(await this.confirmWholeVaultViewOnly(opts))) return; // v0.6 view-only whole-vault gate (the pull half writes)
    this.busy = true;
    this.setStatus("Twins KB: syncing…");
    try {
      // Push AFTER pull (mirrors `kb sync`): freshly-pulled base shas
      // minimize conflicts — a page the cloud already had lands locally
      // first, so pushing on top of it is a clean CAS write.
      const pr: any = await reconcile(platform, { dryRun: opts.dryRun, force: opts.force });
      this.noteTier(pr?.manifest);
      const pullRecord = this.reportPull(pr, opts);
      const pushR: any = await runPush(platform, { dryRun: opts.dryRun, allowMissingVisibility: this.settings.allowMissingVisibility });
      const pushRecord = this.reportPush(pushR, opts);
      // T10.3: reportPush's own recordLastSync call above already
      // overwrote `this.lastSync` with kind "push", which would silently
      // drop the pull half's conflicts/holds from the Activity panel —
      // fold both records into one final "sync" record instead. Skipped
      // for a dry-run (both records are undefined then).
      if (pullRecord && pushRecord) {
        this.recordLastSync({
          kind: "sync",
          summary: `${pullRecord.summary} · ${pushRecord.summary}`,
          counts: { ...pullRecord.counts, ...pushRecord.counts },
          conflicts: [...pullRecord.conflicts, ...pushRecord.conflicts],
          holds: [...pullRecord.holds, ...pushRecord.holds],
          placementConflicts: [...pullRecord.placementConflicts, ...pushRecord.placementConflicts],
          zoneSkips: [...pullRecord.zoneSkips, ...pushRecord.zoneSkips],
          visibilitySkips: [...(pullRecord.visibilitySkips ?? []), ...(pushRecord.visibilitySkips ?? [])],
          stashedCount: pullRecord.stashedCount + pushRecord.stashedCount,
        });
        this.setStatus(`Twins KB: synced · ${stampShort()}`);
      }
    } catch (e: any) {
      this.handleSyncError(e, opts);
    } finally {
      this.busy = false;
    }
  }

  // ---------- doctor = "Check integrity" (sync-loop T6) ----------
  async checkIntegrity(opts: { fix?: boolean } = {}) {
    const platform = await this.guard();
    if (!platform) return;
    this.busy = true;
    this.setStatus(opts.fix ? "Twins KB: fixing…" : "Twins KB: checking integrity…");
    try {
      const r: any = await runDoctor(platform, { fix: opts.fix });
      this.reportDoctor(r, opts);
    } catch (e: any) {
      this.handleSyncError(e);
    } finally {
      this.busy = false;
    }
  }

  private reportDoctor(r: any, opts: { fix?: boolean }) {
    if (r.neverSynced) {
      new Notice("Twins KB: no local sync journal yet — run Pull first, there's nothing to check drift against.");
      this.setStatus("Twins KB: idle");
      return;
    }
    // T10.3: `counts.drifted` (not part of doctor-core.mjs's own return
    // shape — added here) is what `hasTrouble()` keys off for kind
    // "doctor": drift found but NOT fixed is still worth an ⚠, even though
    // (unlike a pull conflict) nothing has been backed up yet to restore
    // from — so `conflicts` only gets these paths in the `--fix` branch
    // below, where a matching bak entry is actually guaranteed to exist.
    if (r.drifted.length === 0) {
      const summary = opts.fix ? "clean — nothing to fix" : "clean — no local edits to server-owned files";
      new Notice(`Twins KB: ${summary}`);
      this.recordLastSync({ kind: "doctor", summary, counts: { ...r.counts, drifted: 0 }, conflicts: [], holds: [], placementConflicts: [], zoneSkips: [], stashedCount: r.counts?.stashed ?? 0 });
      this.setStatus(`Twins KB: clean · ${stampShort()}`);
    } else if (!opts.fix) {
      const preview = r.drifted.slice(0, 3).map((e: any) => e.path).join(", ");
      const summary = `${r.drifted.length} server-owned file(s) modified locally`;
      new Notice(`Twins KB: ${summary} (${preview}${r.drifted.length > 3 ? ", …" : ""}) — run "Check integrity (fix)" to restore from the cloud.`, 12_000);
      this.recordLastSync({ kind: "doctor", summary, counts: { ...r.counts, drifted: r.drifted.length }, conflicts: [], holds: [], placementConflicts: [], zoneSkips: [], stashedCount: 0 });
      this.setStatus(`Twins KB: ${r.drifted.length} drifted file(s)`);
    } else {
      const summary = `restored ${r.counts.restored} server-owned file(s)`;
      new Notice(`Twins KB: ${summary}${r.counts.stashed ? ` · your local copy was backed up to .kb/bak/` : ""}`);
      const conflicts: string[] = r.drifted.map((e: any) => e.localPath ?? e.path);
      this.recordLastSync({ kind: "doctor", summary, counts: { ...r.counts, drifted: r.drifted.length }, conflicts, holds: [], placementConflicts: [], zoneSkips: [], stashedCount: r.counts?.stashed ?? 0 });
      this.setStatus(`Twins KB: restored ${r.counts.restored} · ${stampShort()}`);
    }

    // T9.3: placement audit — report-only, independent of drift/--fix; one
    // Notice, grouped (never one per finding).
    const audit = r.placementAudit ?? { misplaced: [], stray: [] };
    if (audit.misplaced.length || audit.stray.length) {
      const bits = [
        audit.misplaced.length && `${audit.misplaced.length} tracked file(s) missing locally — Pull will restore them`,
        audit.stray.length && `${audit.stray.length} stray file(s) at old physical paths — likely resync orphans, safe to delete once confirmed`,
      ].filter(Boolean);
      new Notice(`Twins KB: ${bits.join(" · ")}`, 10_000);
    }
  }

  async save() { await this.saveData(this.settings); }
}

function stampShort() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** A4: did this pull's `LastSync.counts` actually change anything on disk?
 *  (created/updated/moved/deleted — `unchanged`/`stashed` don't count as new
 *  cloud content). Gates `digestCloudActivity`'s network round-trip so a
 *  no-op pull (the common case for the interval auto-pull) never bothers. */
function hasAppliedChange(counts: Record<string, number>): boolean {
  return ((counts.created ?? 0) + (counts.updated ?? 0) + (counts.moved ?? 0) + (counts.deleted ?? 0)) > 0;
}

/** v0.6 — a minimal yes/no modal (Obsidian ships none): resolves true only
 *  on the explicit CTA click; Cancel, Esc, and clicking outside all resolve
 *  false exactly once (onClose covers every dismissal path, `answered`
 *  keeps a button click from double-resolving through the close it causes). */
class ConfirmModal extends Modal {
  private answered = false;
  constructor(app: App, private opts: { title: string; body: string; cta: string }, private resolve: (ok: boolean) => void) {
    super(app);
  }
  onOpen() {
    this.titleEl.setText(this.opts.title);
    this.contentEl.createEl("p", { text: this.opts.body });
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    row.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.answer(false));
    row.createEl("button", { text: this.opts.cta, cls: "mod-warning" }).addEventListener("click", () => this.answer(true));
  }
  onClose() {
    if (!this.answered) { this.answered = true; this.resolve(false); }
    this.contentEl.empty();
  }
  private answer(ok: boolean) {
    if (!this.answered) { this.answered = true; this.resolve(ok); }
    this.close();
  }
}

class TwinsKbSettingTab extends PluginSettingTab {
  constructor(private plugin: TwinsKbSyncPlugin) { super(plugin.app, plugin); }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Twins KB Sync" });
    containerEl.createEl("p", {
      text: "Sync your Digital Twins KB with this vault. Pull brings cloud changes down; push sends your new and edited local files up — by default both happen on their own (auto-sync pulls on an interval, auto-push uploads ~45s after you stop typing; both can be turned off below). A page changed on both sides is a conflict — your local file is left alone; run Pull, then push again. Check integrity finds (and can restore) local edits to server-owned files like CLAUDE.md. Your sign-in token is stored in your OS keychain, never in the vault.",
      cls: "setting-item-description",
    });

    // --- sign in / out (T10.1: now rendered ABOVE Twin selection — the
    // dropdown below needs a token to fetch with) ---
    const platform = this.plugin.platform();
    const signedIn = platform.hasCredentials();
    new Setting(containerEl).setName("Account").setHeading();
    if (signedIn) {
      new Setting(containerEl)
        .setName(this.plugin.settings.email ? `Signed in as ${this.plugin.settings.email}` : "Signed in")
        .setDesc("Your token is in the OS keychain (not in the vault). If a sync says your session expired, sign out and back in here.")
        .addButton((b) => b.setButtonText("Sign out").setWarning().onClick(() => { platform.logout(); new Notice("Signed out."); this.display(); }));
    } else {
      let email = this.plugin.settings.email, password = "";
      new Setting(containerEl).setName("Email").addText((t) => t.setPlaceholder("you@company.com").setValue(email).onChange((v) => (email = v)));
      new Setting(containerEl).setName("Password").addText((t) => { t.inputEl.type = "password"; t.onChange((v) => (password = v)); });
      new Setting(containerEl).addButton((b) => b.setButtonText("Sign in").setCta().onClick(async () => {
        if (!this.plugin.settings.server || !email || password.length < 8) { new Notice("Server, email, and an 8+ char password, please."); return; }
        try {
          await platform.login(email.trim(), password);
          this.plugin.settings.email = email.trim();
          await this.plugin.save();
          new Notice("Signed in.");
          this.display(); // re-renders into the signed-in state — the twin dropdown below now has a token to fetch with
        } catch (e: any) { new Notice(`Sign-in failed: ${e?.message ?? e}`); }
      }));
    }

    // --- Twin selection (T10.1 — "log in, then pick" instead of "log in,
    // then type a slug from memory"): a dropdown sourced from GET
    // /api/sync/twins when signed in; the original free-text field otherwise
    // (no token to fetch with yet) or as a graceful fallback if the fetch
    // fails (offline, or an older server predating the endpoint). ---
    if (signedIn) {
      void this.renderTwinPicker(containerEl, platform);
    } else {
      new Setting(containerEl).setName("Twin slug").setDesc("Which twin to sync (the /t/<slug> in its URL).")
        .addText((t) => t.setPlaceholder("jialun").setValue(this.plugin.settings.slug)
          .onChange(async (v) => { this.plugin.settings.slug = v; this.plugin.settings.twinTier = ""; await this.plugin.save(); }));
    }

    new Setting(containerEl).setName("Auto-sync").setDesc("Pull automatically every N minutes (0 = manual only; default 5). Check integrity always stays manual.")
      .addText((t) => t.setPlaceholder("5").setValue(String(this.plugin.settings.autoSyncMinutes))
        .onChange(async (v) => { this.plugin.settings.autoSyncMinutes = Math.max(0, Number(v) || 0); await this.plugin.save(); this.plugin.applyAutoSync(); }));

    // T10.2 — a separate toggle from Auto-sync above: this one drives
    // setupAmbientPush()'s quiet-period debouncer, not a fixed-interval timer.
    new Setting(containerEl).setName("Auto-push local edits").setDesc("Quietly upload your edits ~45s after you stop typing. Conflicts are never overwritten — check the status bar.")
      .addToggle((t) => t.setValue(this.plugin.settings.autoPushEnabled)
        .onChange(async (v) => { this.plugin.settings.autoPushEnabled = v; await this.plugin.save(); }));

    // T10.4 — placed right above the First-sync CTA: this decides WHERE the
    // sync will materialize files, so it needs to be visible (and set)
    // before that button is ever clicked. Never destructive by itself — an
    // edit here alone never moves a single file; see the blur handler below
    // for what actually happens once a journal already exists.
    new Setting(containerEl).setName("Sync folder").setDesc("Folder inside this vault to sync into (empty = whole vault). Set it BEFORE your first sync.")
      .addText((t) => {
        // What's actually in effect right now (pre-edit) — captured once, so
        // the blur handler below can tell "did this edit really change
        // anything" even though the raw stored value is never normalized
        // per keystroke (same as the Server/Twin-slug fields above: save the
        // raw text on every keystroke, normalize only where it's consumed —
        // `platform()`).
        const priorValue = normalizeBaseFolder(this.plugin.settings.baseFolder).value;
        t.setPlaceholder("Twins KB").setValue(this.plugin.settings.baseFolder)
          .onChange(async (v) => { this.plugin.settings.baseFolder = v; await this.plugin.save(); });
        // Validation + the "changed after syncing" Notice fire on BLUR, not
        // per keystroke — typing "Twins KB" letter by letter must not pop a
        // Notice on every letter; blur ("I'm done editing this field") is
        // the right moment to judge the FINAL value.
        t.inputEl.addEventListener("blur", async () => {
          const { value, rejected } = normalizeBaseFolder(this.plugin.settings.baseFolder);
          if (rejected) {
            new Notice("Twins KB: that folder path isn't valid (no \"..\" or absolute paths) — reset to the vault root.", 8_000);
            this.plugin.settings.baseFolder = value;
            await this.plugin.save();
          }
          if (value === priorValue) return; // no real change from what was in effect before this edit
          // `platform` (captured at the top of display()) still reflects the
          // OLD baseFolder — loadState() reads the journal at the location
          // the user is moving AWAY from, exactly the question this Notice
          // needs answered.
          if (await this.hasEverSynced(platform)) {
            new Notice("Twins KB: sync folder changed — previously synced files stay where they are; the next sync starts fresh in the new folder (Resync recommended).", 10_000);
          }
        });
      });

    // --- Sync section: "First sync" CTA (T10.1) goes at the TOP, above the
    // existing Pull/Push/Sync row — the anchor div fixes its DOM position now
    // and is filled in async once loadState() resolves, so it never displaces
    // anything rendered below it. ---
    const firstSyncAnchor = containerEl.createDiv();
    if (signedIn && this.plugin.settings.slug) {
      void this.renderFirstSyncCta(firstSyncAnchor, platform);
    }

    new Setting(containerEl).setName("Sync").setDesc("Pull brings cloud changes down; push sends local new/edited files up; sync does both.")
      .addButton((b) => b.setButtonText("Pull").onClick(() => this.plugin.pull()))
      .addButton((b) => b.setButtonText("Push").onClick(() => this.plugin.push()))
      .addButton((b) => b.setButtonText("Sync").setCta().onClick(() => this.plugin.syncNow()));

    new Setting(containerEl).setName("Check integrity").setDesc("Detect local edits to server-owned files (e.g. CLAUDE.md, _index.md) and optionally restore them from the cloud.")
      .addButton((b) => b.setButtonText("Check").onClick(() => this.plugin.checkIntegrity()))
      .addButton((b) => b.setButtonText("Check & fix").setWarning().onClick(() => this.plugin.checkIntegrity({ fix: true })));

    new Setting(containerEl).setName("Resync").setDesc("Rebuild the sync baseline from the cloud: full re-download, conflicts backed up to .kb/bak/, never deletes local files. Use after changing the twin slug, a lost/corrupt journal, or to (re)organize sources/ into topic folders.")
      .addButton((b) => b.setButtonText("Resync").onClick(() => this.plugin.pull({ resync: true })));

    // --- Advanced (T10.1: Server URL moved to the bottom — the twin dropdown
    // above now covers day-to-day twin picking; the URL is a one-time,
    // rarely-touched setting) ---
    new Setting(containerEl).setName("Advanced").setHeading();
    new Setting(containerEl).setName("Server").setDesc("The Digital Twins KB app URL.")
      .addText((t) => t.setPlaceholder("https://digital-twins-kb.vercel.app").setValue(this.plugin.settings.server)
        .onChange(async (v) => { this.plugin.settings.server = v; await this.plugin.save(); }));
    // v0.6 (SYNC-CONTRACT DECIDE-4) — opt-out of the missing-visibility push
    // guard. Deliberately buried in Advanced: the default (guard ON) is the
    // safe state, and flipping this is an informed "make them public" consent.
    new Setting(containerEl).setName("Push files without visibility frontmatter")
      .setDesc("Off (default): a note whose frontmatter has no `visibility:` key is NOT pushed — the server would default it to guest, i.e. publicly visible. Add `visibility: owner|guest` to the file instead. Turn on only if you want such files pushed as-is (they become public).")
      .addToggle((t) => t.setValue(this.plugin.settings.allowMissingVisibility)
        .onChange(async (v) => { this.plugin.settings.allowMissingVisibility = v; await this.plugin.save(); }));
  }

  /** T10.1: populates `container` with a twin dropdown fetched from GET
   *  /api/sync/twins. Fails soft — a network error, offline, or an older
   *  server that predates the endpoint all land in the same fallback: the
   *  original free-text slug field, plus one dim note (only when it was
   *  actually a FAILURE — a signed-in account with zero memberships gets the
   *  same fallback silently, that's not an error). */
  private async renderTwinPicker(container: HTMLElement, platform: ObsidianPlatform): Promise<void> {
    const holder = container.createDiv();
    new Setting(holder).setName("Twin").setDesc("Loading your twins…");

    let twins: TwinListing[] = [];
    let failed = false;
    try {
      await platform.getToken();
      twins = await platform.listTwins();
    } catch {
      failed = true;
    }

    holder.empty();
    if (failed || twins.length === 0) {
      new Setting(holder).setName("Twin slug").setDesc("Which twin to sync (the /t/<slug> in its URL).")
        .addText((t) => t.setPlaceholder("jialun").setValue(this.plugin.settings.slug)
          .onChange(async (v) => { this.plugin.settings.slug = v; this.plugin.settings.twinTier = ""; await this.plugin.save(); }));
      if (failed) {
        const note = holder.createEl("p", { text: "couldn't load your twins — type the slug manually", cls: "setting-item-description" });
        note.style.opacity = "0.6";
      }
      return;
    }

    // v0.6 (twin-picker view-only UX): a membership tier other than "owner"
    // means Push/moves are view-only there (the server 403s writes; push-core
    // already skips placement ops) — say so IN the option label instead of
    // letting the user find out from a refused push. An older server whose
    // /api/sync/twins predates `tier` just omits the suffix (unknown ≠ guest).
    const tierOf = (t: TwinListing) => String(t.tier ?? "");
    const isViewOnly = (t: TwinListing) => Boolean(tierOf(t)) && tierOf(t) !== "owner";

    // Nothing configured yet (fresh install, or first sign-in): default to
    // the top of the list (owner-first then name — see api/sync/twins.ts's
    // sort) and persist it immediately. This is the "登录→选,不填" payoff for
    // the common single-twin account — sign-in alone leaves it fully
    // configured, no click required; a multi-twin account still gets an
    // explicit, correct default (their own twin) they're free to change below.
    if (!this.plugin.settings.slug) {
      this.plugin.settings.slug = twins[0].slug;
      this.plugin.settings.twinTier = tierOf(twins[0]);
      void this.plugin.save();
    }

    // Keep the persisted tier fresh for whatever twin is CURRENTLY selected —
    // this render just fetched the authoritative list, so a tier that changed
    // server-side (e.g. ownership transferred) or was never recorded
    // (pre-v0.6 install, free-text entry) catches up here for free.
    const current = twins.find((t) => t.slug === this.plugin.settings.slug);
    if (current && tierOf(current) !== this.plugin.settings.twinTier) {
      this.plugin.settings.twinTier = tierOf(current);
      void this.plugin.save();
    }

    new Setting(holder).setName("Twin").setDesc("Which twin to sync. Twins you don't own are view-only — Pull works, Push is refused.")
      .addDropdown((d) => {
        for (const t of twins) d.addOption(t.slug, `${t.name} (${t.slug})${isViewOnly(t) ? " — view-only" : ""}`);
        if (twins.some((t) => t.slug === this.plugin.settings.slug)) d.setValue(this.plugin.settings.slug);
        d.onChange(async (v) => {
          this.plugin.settings.slug = v;
          this.plugin.settings.twinTier = tierOf(twins.find((t) => t.slug === v) ?? ({} as TwinListing));
          await this.plugin.save();
          this.display(); // re-evaluate the First sync CTA now that a twin is chosen
        });
      });
  }

  /** Has THIS platform (server+slug+baseFolder) ever completed a sync?
   *  Shared by the T10.1 "First sync" CTA below and the T10.4 "Sync folder"
   *  changed-after-syncing Notice — both are really the same question ("is
   *  there a real journal here already") asked at two different moments.
   *  Best-effort: a broken/absent journal reads as "never synced". */
  private async hasEverSynced(platform: ObsidianPlatform): Promise<boolean> {
    try {
      const state: any = await platform.loadState();
      return Boolean(state && Number(state.cursor) > 0);
    } catch { return false; }
  }

  /** T10.1: "First sync" — a single, unmissable CTA for the genuinely-first-
   *  run case (no sync journal at all yet), so day one reads "log in, pick a
   *  twin, click Sync now" with nothing to type. Literal spec reading: ANY
   *  existing journal — even for a twin since switched away from — suppresses
   *  this; the rebind machinery (core.mjs) already handles a slug mismatch on
   *  the next ordinary pull, so this CTA only ever answers "have I EVER
   *  synced anything, at all". */
  private async renderFirstSyncCta(container: HTMLElement, platform: ObsidianPlatform): Promise<void> {
    try {
      const neverSynced = !(await this.hasEverSynced(platform));
      if (!neverSynced) return;
      new Setting(container)
        .setName("First sync")
        .setDesc("Bring your knowledge base into this vault now.")
        .addButton((b) => b.setButtonText("Sync now").setCta().onClick(async () => {
          await this.plugin.syncNow();
          this.display(); // a completed sync means a journal now exists — the CTA retires
        }));
    } catch { /* best-effort — a broken/absent journal read just means the CTA doesn't render */ }
  }
}
