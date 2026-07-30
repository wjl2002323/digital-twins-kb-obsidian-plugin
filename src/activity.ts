/**
 * ActivityModal — sync-loop T10.3 "状态一眼懂 + 后悔药" (status at a glance +
 * an undo button). One place that answers "what did the last sync do, and
 * did anything need my attention" plus a browsable `.kb/bak/` backup list
 * with one-click restore. Deliberately read-mostly glue: all parseable /
 * plannable logic (the `.kb/bak/` layout, restore-path construction) lives
 * in bak.mjs (unit-tested, cli/test/bak.test.mjs) and is only ever CALLED
 * from here — this file does IO (via ObsidianPlatform, never the vault
 * adapter directly — same discipline as every other IO surface in this
 * plugin) and rendering.
 *
 * This module intentionally does NOT import from "./main" (even type-only)
 * — main.ts imports `ActivityModal` FROM here, and importing back would be
 * a needless cycle. `ActivityHost` below is the narrow structural contract
 * this file actually needs from the plugin shell; `TwinsKbSyncPlugin`
 * satisfies it by having the right shape, no explicit link required.
 *
 * A1: the "History (cloud)" section reads the server's KB commit timeline
 * (owner-gated git-style history) via `platform.history()` — a live fetch on
 * every open, alongside the existing `.kb/bak/` listing; a failure there is
 * as best-effort as the bak listing and never blocks the rest of the modal.
 */
import { App, Modal, Notice, Setting } from "obsidian";
import { parseBakListing } from "../engine/bak.mjs";
import { summarizePlacementHolds } from "../engine/push-plan.mjs";
import type { ObsidianPlatform } from "./platform";

/** One placement hold/fallback, in `summarizePlacementHolds`'s native shape
 *  (push-plan.mjs) — pull's `placementFallbacks` are adapted into this same
 *  shape at record-build time in main.ts (see its T10.3 section) so this
 *  modal only ever has to render ONE kind of thing here. */
export interface HoldLike { path: string; reason: string; candidates?: string[]; trackedPath?: string }

/** Snapshot of the last completed sync operation (main.ts populates this in
 *  reportPull/reportPush/reportDoctor — see that file's T10.3 section for
 *  exactly what feeds each field). Not persisted — session-only, like the
 *  status bar it drives. */
export interface LastSync {
  when: number;
  kind: "pull" | "push" | "sync" | "doctor";
  /** The exact same wording the operation's own Notice used — literally
   *  reused, not re-derived, so this panel can never say something
   *  different from what the toast already told the user. */
  summary: string;
  counts: Record<string, number>;
  /** Vault-relative paths (disk location — `localPath` when shelved, never
   *  the bare server identity path) that were a pull-side `-conflict`: the
   *  cloud version already landed on disk, the local edit is already
   *  backed up to `.kb/bak/`. Only ever populated from PULL (and a fixed
   *  DOCTOR run) — a PUSH conflict is a different shape (nothing has been
   *  backed up; "pull first" is the fix, not a restore) and never lands
   *  here, see main.ts. */
  conflicts: string[];
  holds: HoldLike[];
  placementConflicts: { path: string }[];
  zoneSkips: { path: string; zone: string }[];
  /** v0.6 (SYNC-CONTRACT DECIDE-4) — push-side skips for content .md files
   *  whose frontmatter lacks a `visibility:` key (push-core.mjs's
   *  `skippedVisibility`, same `{path, reason}` reporting shape as
   *  zoneSkips). Optional: pull/doctor records simply omit it. */
  visibilitySkips?: { path: string; reason: string }[];
  stashedCount: number;
}

/** Everything the modal needs from the plugin shell. */
export interface ActivityHost {
  platform(): ObsidianPlatform;
  lastSync: LastSync | null;
  /** A4 — "what changed in the cloud since the last completed pull", built by
   *  main.ts's `digestCloudActivity` from the same server timeline this
   *  modal's History section reads. `null` before any pull has run this
   *  session (or the digest found nothing new); never persisted. */
  recentCloudActivity: string[] | null;
}

/** One entry from POST /api/pages/history (api/pages/history.ts's response
 *  shape) — only the fields this file (and main.ts's A4 digest, via the
 *  exported `entryLabel` below) actually read. */
export interface HistoryEntryLike {
  action: string;
  message?: string;
  meta?: { client?: string; [k: string]: unknown };
  created_at?: string;
  undone?: boolean;
  ops?: { created?: number; updated?: number; deleted?: number };
  /** Display-only: set when this is a synthesized "run" of N collapsed
   *  consecutive same-client `sync` entries (see `collapseSyncRuns`).
   *  Absent/1 on a real, uncollapsed entry. */
  count?: number;
}

const BAK_SHOWN = 20;
const HISTORY_SHOWN = 15;

export class ActivityModal extends Modal {
  constructor(app: App, private host: ActivityHost) { super(app); }

  async onOpen(): Promise<void> {
    this.setTitle("Twins KB — Activity");
    await this.render();
  }
  onClose() { this.contentEl.empty(); }

  private async render(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("p", { text: "Loading…", cls: "setting-item-description" });

    let bakPaths: string[] = [];
    try { bakPaths = await this.host.platform().listBakFiles(); } catch { /* best-effort — an unreadable .kb/bak/ just means an empty list */ }
    const entries = parseBakListing(bakPaths);

    // A1: fetched alongside the bak listing (the modal already renders async
    // behind the Loading placeholder above) — a network failure here must
    // NEVER break the rest of the modal, only degrade this one section.
    let historyEntries: HistoryEntryLike[] = [];
    let historyErr = false;
    try {
      const h = await this.host.platform().history({ limit: 20 });
      historyEntries = Array.isArray(h?.entries) ? h.entries : [];
    } catch { historyErr = true; }

    contentEl.empty();
    this.renderLastSync(contentEl);
    this.renderCloudDigest(contentEl);
    this.renderAttention(contentEl, entries);
    this.renderHistory(contentEl, historyErr, historyEntries);
    this.renderBackups(contentEl, entries);
  }

  // ---------- "Last sync" ----------
  private renderLastSync(container: HTMLElement): void {
    new Setting(container).setName("Last sync").setHeading();
    const s = this.host.lastSync;
    if (!s) {
      container.createEl("p", { text: "Nothing synced yet in this session.", cls: "setting-item-description" });
      return;
    }
    const when = new Date(s.when).toLocaleString();
    container.createEl("p", { text: `${when} — ${kindLabel(s.kind)}: ${s.summary}` });
  }

  // ---------- "What changed in the cloud" (A4 digest) ----------
  private renderCloudDigest(container: HTMLElement): void {
    const lines = this.host.recentCloudActivity;
    if (!lines?.length) return; // nothing new since the last pull — say nothing, same as an empty Last-sync
    new Setting(container).setName("What changed in the cloud").setHeading();
    for (const line of lines) container.createEl("p", { text: line, cls: "setting-item-description" });
  }

  // ---------- "Needs attention" ----------
  private renderAttention(container: HTMLElement, entries: BakEntry[]): void {
    const s = this.host.lastSync;
    if (!s) return;
    const holdLines = summarizePlacementHolds(s.holds ?? []);
    const hasAnything = s.conflicts.length > 0 || holdLines.length > 0 || (s.placementConflicts?.length ?? 0) > 0 || (s.zoneSkips?.length ?? 0) > 0 || (s.visibilitySkips?.length ?? 0) > 0;
    if (!hasAnything) return;

    new Setting(container).setName("Needs attention").setHeading();

    // Conflicts: "use cloud" needs no button (it's already the state on
    // disk); "Keep both"/"Keep mine" restore from the newest matching bak —
    // if none is found (shouldn't happen for a real conflict, but a listing
    // can always be stale/partial), the explanation still renders, just
    // without action buttons.
    for (const path of s.conflicts) {
      const newest = entries.find((e) => e.originalPath === path); // already newest-first
      const row = new Setting(container)
        .setName(path)
        .setDesc("changed on both sides — the cloud version is in your vault; your version was backed up.");
      if (newest) {
        row.addButton((b) => b.setButtonText("Keep both").onClick(() => this.restore(newest, "copy")));
        row.addButton((b) => b.setButtonText("Keep mine").setWarning().onClick(() => this.restore(newest, "over")));
      }
    }

    if (s.placementConflicts?.length) {
      const n = s.placementConflicts.length;
      container.createEl("p", { text: `${n} local move${n === 1 ? "" : "s"} overridden by a newer cloud regrouping.` });
    }

    for (const line of holdLines) container.createEl("p", { text: line });

    if (s.zoneSkips?.length) {
      container.createEl("p", { text: `${s.zoneSkips.length} system file(s) skipped — system files are server-managed, Pull refreshes them.` });
    }

    // v0.6 DECIDE-4: per-file, unlike zoneSkips' bare count — each path is
    // itself the actionable information (which file to add the key to).
    if (s.visibilitySkips?.length) {
      container.createEl("p", { text: `${s.visibilitySkips.length} file(s) not pushed — missing \`visibility:\` frontmatter. Add \`visibility: owner|guest\` and push again (or allow them in Advanced settings — they'd become public).` });
      for (const v of s.visibilitySkips.slice(0, 5)) {
        container.createEl("p", { text: v.path, cls: "setting-item-description" });
      }
      if (s.visibilitySkips.length > 5) {
        container.createEl("p", { text: `…and ${s.visibilitySkips.length - 5} more`, cls: "setting-item-description" });
      }
    }
  }

  private async restore(entry: BakEntry, mode: "copy" | "over"): Promise<void> {
    try {
      const target = await this.host.platform().restoreBak(entry, mode);
      new Notice(
        mode === "copy"
          ? `Twins KB: restored a copy at ${target}.`
          : `Twins KB: restored ${target} — will upload on your next push/sync.`,
      );
      await this.render();
    } catch (e: any) {
      new Notice(`Twins KB: restore failed — ${e?.message ?? e}`);
    }
  }

  // ---------- "History (cloud)" (A1) ----------
  private renderHistory(container: HTMLElement, historyErr: boolean, rawEntries: HistoryEntryLike[]): void {
    new Setting(container).setName("History (cloud)").setHeading();
    if (historyErr) {
      container.createEl("p", { text: "History unavailable (offline?)", cls: "setting-item-description" });
      return;
    }
    if (rawEntries.length === 0) {
      container.createEl("p", { text: "No cloud activity yet.", cls: "setting-item-description" });
      return;
    }
    const display = collapseSyncRuns(rawEntries);
    for (const e of display.slice(0, HISTORY_SHOWN)) {
      const when = e.created_at ? new Date(e.created_at).toLocaleString() : "?";
      const ops = opsSuffix(e.ops);
      container.createEl("p", {}, (p) => {
        p.createSpan({ text: `${when} — ${entryLabel(e)}` });
        if (ops) p.createSpan({ text: ` ${ops}`, cls: "setting-item-description" });
      });
    }
  }

  // ---------- "Backups (.kb/bak/)" ----------
  private renderBackups(container: HTMLElement, entries: BakEntry[]): void {
    new Setting(container).setName("Backups (.kb/bak/)").setHeading();
    if (entries.length === 0) {
      container.createEl("p", { text: "No backups — nothing has ever been overwritten.", cls: "setting-item-description" });
      return;
    }
    for (const entry of entries.slice(0, BAK_SHOWN)) {
      new Setting(container)
        .setName(entry.originalPath)
        .setDesc(new Date(entry.when).toLocaleString())
        .addButton((b) => b.setButtonText("Restore as copy").onClick(() => this.restore(entry, "copy")));
    }
  }
}

interface BakEntry { bakPath: string; originalPath: string; stamp: string; when: string }

function kindLabel(kind: LastSync["kind"]): string {
  switch (kind) {
    case "pull": return "Pull";
    case "push": return "Push";
    case "sync": return "Sync";
    case "doctor": return "Check integrity";
  }
}

/** Collapse CONSECUTIVE `action === "sync"` entries sharing the same
 *  `meta?.client` into one synthesized run entry (`count` set, `ops`
 *  summed) — display-only, same tradeoff (and threshold: 2+) the web admin
 *  took (public/admin.html's `isSyncEntry`/`histRunEl`): the plugin itself
 *  pushes roughly every 45s, so without this its own commits would drown
 *  out everything else in the timeline. `rawEntries`/pagination are never
 *  touched — this only reshapes what gets rendered. */
function collapseSyncRuns(rawEntries: HistoryEntryLike[]): HistoryEntryLike[] {
  const out: HistoryEntryLike[] = [];
  let i = 0;
  while (i < rawEntries.length) {
    const e = rawEntries[i];
    if (e.action === "sync") {
      let j = i + 1;
      while (j < rawEntries.length && rawEntries[j].action === "sync" && rawEntries[j].meta?.client === e.meta?.client) j++;
      const run = rawEntries.slice(i, j);
      if (run.length >= 2) {
        const ops = run.reduce(
          (acc, r) => ({
            created: acc.created + (r.ops?.created ?? 0),
            updated: acc.updated + (r.ops?.updated ?? 0),
            deleted: acc.deleted + (r.ops?.deleted ?? 0),
          }),
          { created: 0, updated: 0, deleted: 0 },
        );
        out.push({ ...e, ops, count: run.length });
        i = j;
        continue;
      }
    }
    out.push(e);
    i++;
  }
  return out;
}

/** `{created,updated,deleted}` → `"+a ~u −d"`, omitting zero parts — the same
 *  shorthand the web admin's history view uses. `""` when there is nothing
 *  to show (caller skips rendering it). */
function opsSuffix(ops?: { created?: number; updated?: number; deleted?: number }): string {
  if (!ops) return "";
  const bits: string[] = [];
  if (ops.created) bits.push(`+${ops.created}`);
  if (ops.updated) bits.push(`~${ops.updated}`);
  if (ops.deleted) bits.push(`−${ops.deleted}`);
  return bits.join(" ");
}

/** One history entry (or a `collapseSyncRuns` run, via `count`) → its display
 *  label — no timestamp, no ops summary (those are composed by the caller;
 *  see `renderHistory` above). Exported so main.ts's A4 pull digest can reuse
 *  the exact same rule table instead of duplicating it — main.ts is free to
 *  import FROM this file (the reverse is what's forbidden, see this file's
 *  module doc comment). */
export function entryLabel(e: HistoryEntryLike): string {
  let label: string;
  switch (e.action) {
    case "sync": {
      const client = e.meta?.client ?? "sync";
      label = e.count && e.count > 1 ? `Sync ×${e.count} (${client})` : `Sync (${client})`;
      break;
    }
    case "ingest":
      label = `Librarian filed: ${(e.message ?? "").replace(/^ingest: /, "")}`;
      break;
    case "upload":
      label = "Web upload";
      break;
    case "delete":
      label = "Deleted pages";
      break;
    case "set_visibility":
      label = "Visibility change";
      break;
    case "rename":
      label = e.message ?? "Rename";
      break;
    case "revert":
      label = "Revert";
      break;
    default:
      label = e.action;
  }
  return e.undone ? `${label} (reverted)` : label;
}
