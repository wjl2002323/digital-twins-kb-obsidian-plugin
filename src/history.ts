/**
 * FileHistoryModal — per-file server-side history with expandable line diffs
 * and per-commit revert (sync-loop A2/A3). Complements ActivityModal's
 * whole-KB timeline (activity.ts) with ONE page's own trail: POST
 * /api/pages/history `{path}` (platform.ts's `history()`) lists the commits
 * that touched this page; each entry lazily expands (on "Diff") into a line
 * diff via the same endpoint's `{commit}` form, and reverts (on "Revert")
 * through /api/pages/undo-ingest (`revertCommit()`) — the exact same
 * CAS-guarded, skip-what-changed-since engine the web admin's history panel
 * uses.
 *
 * Same module discipline as activity.ts: this file never imports from
 * "./main" (even type-only) — main.ts imports `FileHistoryModal` FROM here,
 * and importing back would be a needless cycle. `FileHistoryHost` below is
 * the narrow structural contract this file actually needs from the plugin
 * shell; `TwinsKbSyncPlugin` satisfies it by shape, no explicit link
 * required.
 *
 * The line-diff algorithm (`lineDiffOps`) is a straight TypeScript port of
 * public/admin.html's own history-view diff (trim common prefix/suffix, LCS
 * the trimmed middle when it's bounded, collapse long unchanged runs to a
 * gap) — the owner should see the identical diff shape here and in the web
 * admin for the same commit.
 */
import { App, Modal, Notice, Setting } from "obsidian";
import { entryLabel, type HistoryEntryLike } from "./activity";
import type { ObsidianPlatform } from "./platform";

/** Everything this modal needs from the plugin shell. */
export interface FileHistoryHost {
  platform(): ObsidianPlatform;
  /** Called after a successful revert so the vault catches up (main.ts wires
   *  this to a pull). */
  afterRevert(): void;
}

/** One row of `commit` as it comes back nested inside a per-file trail entry
 *  (api/pages/history.ts's `{path}` response) — only the fields this file
 *  actually reads. `null` when the round predates kb_commits (pre-V1
 *  history) or the caller died before stamping one — same "untracked round"
 *  case the server itself synthesizes (with `author_kind: "librarian"`) for
 *  the single-commit `{commit}` lookup; the trail endpoint just passes the
 *  gap through as `null` and leaves the synthesis to the caller, done below. */
interface HistoryCommitInfo {
  author_kind?: string;
  action: string;
  message?: string;
}

/** One entry of api/pages/history.ts's `{path}` response `entries[]`. */
interface HistoryTrailEntry {
  commit_id: string;
  op: string;
  undone_at: string | null;
  created_at: string;
  commit: HistoryCommitInfo | null;
}

/** One entry of api/pages/history.ts's `{commit}` response `changes[]` — only
 *  the fields this file's diff rendering actually reads. */
interface HistoryChange {
  path: string;
  op: string;
  prev_body: string | null;
  after_body: string | null;
  after_unknown: boolean;
  prev_truncated: boolean;
  after_truncated: boolean;
  visibility_only: boolean;
  prev_visibility: string | null;
  new_visibility: string | null;
  undone_at: string | null;
  revertable: boolean;
}

type DiffKind = "ctx" | "del" | "add" | "gap";

const MAX_DIFF_LINES = 400;

export class FileHistoryModal extends Modal {
  constructor(
    app: App,
    private host: FileHistoryHost,
    private serverPath: string,
    private displayName: string,
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    this.setTitle(`History — ${this.displayName}`);
    await this.render();
  }
  onClose() { this.contentEl.empty(); }

  private async render(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("p", { text: "Loading…", cls: "setting-item-description" });

    let entries: HistoryTrailEntry[] = [];
    let err = false;
    try {
      const h = await this.host.platform().history({ path: this.serverPath });
      entries = Array.isArray(h?.entries) ? h.entries : [];
    } catch {
      err = true;
    }

    contentEl.empty();
    if (err) {
      contentEl.createEl("p", { text: "History unavailable (offline?)", cls: "setting-item-description" });
      return;
    }
    if (entries.length === 0) {
      contentEl.createEl("p", { text: "No recorded history for this page yet — history starts with its next change.", cls: "setting-item-description" });
      return;
    }
    for (const entry of entries) this.renderEntry(contentEl, entry);
  }

  private renderEntry(container: HTMLElement, entry: HistoryTrailEntry): void {
    // A commit-less round (pre-V1 history, or a caller that died before
    // stamping) mirrors the server's own synthesized fallback for the
    // single-commit lookup (api/pages/history.ts: `commit ?? {action:
    // "ingest", message: "(untracked round)", author_kind: "librarian", …}")
    // — entryLabel only reads action/message, so that's all this needs.
    const entryLike: HistoryEntryLike = entry.commit
      ? { action: entry.commit.action, message: entry.commit.message }
      : { action: "ingest", message: "(untracked round)" };

    const when = entry.created_at ? new Date(entry.created_at).toLocaleString() : "?";
    const desc = `${when} · ${entry.op}${entry.undone_at ? " · reverted" : ""}`;

    const row = new Setting(container).setName(entryLabel(entryLike)).setDesc(desc);

    const diffHost = container.createDiv();
    diffHost.style.display = "none";
    diffHost.style.marginBottom = "0.75em";

    row.addButton((b) => b.setButtonText("Diff").onClick(() => this.toggleDiff(diffHost, entry)));

    if (!entry.undone_at) {
      row.addButton((b) => b.setButtonText("Revert").setWarning().onClick(() => this.revert(entry)));
    }
  }

  // ---------- diff (lazy, toggle-on-repeat-click — same dataset.loaded
  // pattern as public/admin.html's histExpand) ----------
  private async toggleDiff(host: HTMLElement, entry: HistoryTrailEntry): Promise<void> {
    if (host.dataset.loaded) {
      host.style.display = host.style.display === "none" ? "" : "none";
      return;
    }
    host.dataset.loaded = "1";
    host.style.display = "";
    host.empty();
    host.createEl("span", { text: "Loading diff…", cls: "setting-item-description" });
    try {
      const h = await this.host.platform().history({ commit: entry.commit_id });
      const changes: HistoryChange[] = Array.isArray(h?.changes) ? h.changes : [];
      const change = changes.find((c) => c.path === this.serverPath);
      host.empty();
      if (!change) {
        host.createEl("p", { text: "No diff recorded for this file in this commit.", cls: "setting-item-description" });
        return;
      }
      this.renderDiff(host, change);
    } catch (e: any) {
      host.empty();
      host.createEl("p", { text: `Diff unavailable — ${e?.message ?? e}`, cls: "setting-item-description" });
      delete host.dataset.loaded; // allow a retry on the next click
    }
  }

  private renderDiff(host: HTMLElement, change: HistoryChange): void {
    if (change.visibility_only) {
      host.createEl("p", { text: `visibility: ${change.prev_visibility ?? "?"} → ${change.new_visibility ?? "?"}` });
      return;
    }
    if (change.after_unknown) {
      host.createEl("p", {
        text: "(this page changed again outside history — showing only what this commit replaced)",
        cls: "setting-item-description",
      });
    }
    if (change.prev_truncated || change.after_truncated) {
      host.createEl("p", { text: "(long page — diff truncated)", cls: "setting-item-description" });
    }
    // Mirrors admin.html's histDiffHtml: an after_unknown commit diffs prev
    // against itself (all context — there is nothing else known to show).
    const after = change.after_unknown ? (change.prev_body ?? "") : (change.after_body ?? "");
    const ops = lineDiffOps(change.prev_body ?? "", after);
    let shown = 0;
    for (const [kind, text] of ops) {
      if (shown++ >= MAX_DIFF_LINES) {
        host.createDiv({ text: "⋯", cls: "setting-item-description" });
        break;
      }
      const div = host.createDiv();
      div.style.whiteSpace = "pre-wrap";
      div.style.fontFamily = "var(--font-monospace)";
      div.style.fontSize = "0.85em";
      if (kind === "gap") {
        div.addClass("setting-item-description");
        div.style.textAlign = "center";
        div.setText(text);
      } else if (kind === "add") {
        div.style.background = "rgba(var(--color-green-rgb), 0.14)";
        div.setText(text === "" ? " " : text);
      } else if (kind === "del") {
        div.style.background = "rgba(var(--color-red-rgb), 0.12)";
        div.style.textDecoration = "line-through";
        div.setText(text === "" ? " " : text);
      } else {
        div.setText(text === "" ? " " : text);
      }
    }
  }

  // ---------- revert ----------
  private async revert(entry: HistoryTrailEntry): Promise<void> {
    const ok = await new Promise<boolean>((resolve) => {
      new ConfirmModal(
        this.app,
        "Revert this commit? Pages you've changed since are skipped automatically, never overwritten.",
        resolve,
      ).open();
    });
    if (!ok) return;
    try {
      const r = await this.host.platform().revertCommit(entry.commit_id);
      const restored = r?.undone?.restored ?? 0;
      const tombstoned = r?.undone?.tombstoned ?? 0;
      const skipped = Array.isArray(r?.skipped) ? r.skipped.length : 0;
      new Notice(`Reverted: ${restored} restored, ${tombstoned} removed, ${skipped} skipped`);
      this.host.afterRevert();
      await this.render();
    } catch (e: any) {
      new Notice(`Twins KB: revert failed — ${e?.message ?? e}`);
    }
  }
}

/** A minimal yes/no modal (Obsidian ships none) — the exact same shape as
 *  main.ts's own private ConfirmModal (resolve-once semantics: Cancel, Esc,
 *  and clicking outside all resolve false exactly once), kept as its own
 *  tiny local copy rather than imported — this file never imports from
 *  "./main" (see the module doc comment above). */
class ConfirmModal extends Modal {
  private answered = false;
  constructor(app: App, private body: string, private resolve: (ok: boolean) => void) {
    super(app);
  }
  onOpen() {
    this.setTitle("Revert this commit?");
    this.contentEl.createEl("p", { text: this.body });
    const row = this.contentEl.createDiv({ cls: "modal-button-container" });
    row.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.answer(false));
    row.createEl("button", { text: "Revert", cls: "mod-warning" }).addEventListener("click", () => this.answer(true));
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

/** Minimal line diff: strip the common prefix/suffix, LCS the middle when
 *  it's bounded (wiki pages are small), else fall back to one replaced
 *  block. Long unchanged runs collapse to a ⋯ gap so a one-line edit reads
 *  as one line. Verbatim TypeScript port of public/admin.html's
 *  `lineDiffOps` — see this file's module doc comment for why they must
 *  stay in lockstep. */
export function lineDiffOps(aText: string, bText: string): Array<[kind: DiffKind, text: string]> {
  const A = String(aText ?? "").split("\n");
  const B = String(bText ?? "").split("\n");
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a = A.slice(pre, A.length - suf);
  const b = B.slice(pre, B.length - suf);
  const mid: Array<[kind: "ctx" | "del" | "add", text: string]> = [];
  if (a.length * b.length <= 250000) {
    // LCS table over the trimmed middle (≤ ~500×500 — fine at wiki-page scale).
    const dp: Uint16Array[] = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { mid.push(["ctx", a[i]]); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { mid.push(["del", a[i]]); i++; }
      else { mid.push(["add", b[j]]); j++; }
    }
    while (i < a.length) mid.push(["del", a[i++]]);
    while (j < b.length) mid.push(["add", b[j++]]);
  } else {
    for (const l of a) mid.push(["del", l]);
    for (const l of b) mid.push(["add", l]);
  }
  // 2 lines of surrounding context; longer unchanged runs collapse to a gap.
  const ops: Array<[kind: DiffKind, text: string]> = [];
  for (const l of A.slice(Math.max(0, pre - 2), pre)) ops.push(["ctx", l]);
  let ctxRun: string[] = [];
  const flushCtx = () => {
    if (ctxRun.length <= 4) {
      for (const l of ctxRun) ops.push(["ctx", l]);
    } else {
      for (const l of ctxRun.slice(0, 2)) ops.push(["ctx", l]);
      ops.push(["gap", `⋯ ${ctxRun.length - 4}`]);
      for (const l of ctxRun.slice(-2)) ops.push(["ctx", l]);
    }
    ctxRun = [];
  };
  for (const op of mid) {
    if (op[0] === "ctx") ctxRun.push(op[1]);
    else { flushCtx(); ops.push(op); }
  }
  flushCtx();
  for (const l of A.slice(A.length - suf, A.length - suf + 2)) ops.push(["ctx", l]);
  return ops;
}
