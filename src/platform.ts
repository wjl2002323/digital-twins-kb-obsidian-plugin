/**
 * ObsidianPlatform — binds the shared sync core (../engine/core.mjs) to
 * the Obsidian runtime, the exact parallel of the CLI's node-platform. All IO
 * goes through the Vault *adapter* (the only API that reaches dotfolders like
 * .kb/), HTTP through requestUrl (bypasses CORS, works on mobile), the refresh
 * token through app.secretStorage (OS keychain, OUTSIDE the vault — so
 * obsidian-git never commits it). Content hashing uses Web Crypto, available
 * on desktop and mobile alike.
 *
 * The adapter-only rule is load-bearing rather than stylistic, and `withLock`
 * below is where it costs something: taking `.kb/lock` through the adapter
 * cannot be atomic (there is no create-if-absent in that API), while raw `fs`
 * would be atomic and would break every mobile install. See `withLock`'s own
 * docstring for the trade that was made and what it buys back.
 *
 * Obsidian symbols are INJECTED (deps) rather than imported at module scope so
 * the adapter can be exercised end-to-end against a mock vault in plain Node.
 *
 * Subfolder mode (sync-loop T10.4): `cfg.baseFolder` (normalized by the
 * caller — main.ts's settings tab, via subfolder.ts's `normalizeBaseFolder`)
 * lets a user sync into a folder inside an existing vault instead of the
 * vault root. This class is the ONLY thing that knows the difference — the
 * shared engine and every journal/plan value it produces stay prefix-free
 * (I-P1 extension); `toDisk`/`fromDisk` below add/strip the prefix at every
 * single `vault.adapter` call site. `baseFolder: ""` (the default) is the
 * identity mapping — byte-identical to pre-T10.4 behavior.
 */
import type { App, RequestUrlParam, RequestUrlResponse, TFile } from "obsidian";
import { toDiskPath, fromDiskPath } from "./subfolder";

export interface ObsidianDeps {
  app: App;
  requestUrl: (param: RequestUrlParam) => Promise<RequestUrlResponse>;
  requireApiVersion: (version: string) => boolean;
}

export interface TwinConfig {
  server: string;
  slug: string;
  /** sync-loop T10.4 — already-normalized (see subfolder.ts's
   *  `normalizeBaseFolder`) folder INSIDE the vault to sync into, or ""
   *  (default) for the vault root — today's behavior, byte-identical.
   *  ObsidianPlatform is the ONLY thing that knows this; the shared engine
   *  (cli/lib/*.mjs) only ever sees prefix-free rel paths — see `toDisk`/
   *  `fromDisk` below. Optional so callers/fixtures that predate T10.4
   *  default to root mode with no changes required. */
  baseFolder?: string;
}

interface PageRow {
  path: string;
  body: string;
  file_sha: string;
  seq: number;
  deleted: boolean;
  visibility: string;
  updated_at?: string;
}
interface JournalEntry { sha: string; seq: number; size: number; mtime: number; localPath?: string; pendingShelf?: string }
interface SyncState {
  server: string; slug: string; protocol_version: number;
  tier: string | null; cursor: number; page_count: number;
  pages: Record<string, JournalEntry>;
}
interface PlanEntry { path: string; action: string; row?: PageRow; seq?: number; localPath?: string; from?: string; to?: string; cleanup?: string; pendingPlacement?: string; clearPendingShelf?: boolean }
interface Plan { entries: PlanEntry[] }
/** sync-loop I-B — the raw glob lists straight from the server's zones.ts
 *  (api/sync/manifest.ts's `zones` field). Optional: an older server that
 *  predates T2 simply omits it, and push-plan.mjs's zoneOfPatterns() already
 *  treats a missing `zones` as "everything is content" (no client-side skip,
 *  server still decides). */
interface Zones { derived: string[]; append_only: string[]; policy: string[] }
interface Manifest { protocol_version: number; tier: string; page_count: number; max_seq: number; zones?: Zones }
/** sync-loop T10.1 — GET /api/sync/twins's response shape (api/sync/twins.ts). */
export interface TwinListing { slug: string; name: string; tier: string }
interface PushFile { path: string; body: string; base_sha?: string }
interface PushReportRow { path: string; status: string; seq?: number; reason?: string; current_sha?: string; resurrected?: boolean }
interface PushBatchResult { dry_run: boolean; written: number; report: PushReportRow[]; summary?: Record<string, number> }

const KB = ".kb";
const STATE = `${KB}/state.json`;
const BAK = `${KB}/bak`;
const LOCK = `${KB}/lock`;
const IGNORE = ".kbignore";

/** One id per PLUGIN LOAD (see lock-core.mjs's `run` field). Module scope, not
 *  per-instance: two ObsidianPlatform objects built in the same Obsidian
 *  session are the same "run", and must not be able to clear each other's
 *  lock through lock-core's single-instance rule. */
const PLUGIN_RUN = newLockId();

/**
 * Three-way liveness for lock-core, from inside Obsidian.
 *
 * Obsidian DESKTOP is Electron, so `process.kill(pid, 0)` answers properly and
 * a lock left by a crashed run self-clears exactly as it does for the CLI.
 * Obsidian MOBILE has no `process` at all — and that case must return `null`
 * ("I cannot tell"), never `false`: a `false` there would make every lock on
 * the folder read as free, which is precisely how a mutex evaporates on the
 * platform where nobody is watching. lock-core's single-instance rule is what
 * keeps that fail-safe from turning an OS-killed mobile app into a six-hour
 * refusal — see `judgeLock`.
 */
function checkAlive(pid: number | null): true | false | null {
  const proc = (globalThis as unknown as { process?: { kill?: (p: number, s: number) => void } }).process;
  if (typeof pid !== "number" || !proc || typeof proc.kill !== "function") return null;
  try {
    proc.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return null;
  }
}

/** This runtime's own pid, or null where there is none (mobile). */
function currentPid(): number | null {
  const proc = (globalThis as unknown as { process?: { pid?: number } }).process;
  return typeof proc?.pid === "number" ? proc.pid : null;
}

/** Collapse backslashes and duplicate/leading slashes — a local normalizePath.
 *  NOT a security boundary: it does NOT strip `..`/`.` segments. Path safety is
 *  enforced upstream in plan.mjs `pathProblems` (which rejects any `..`,
 *  absolute, or backslash path — for live AND tombstone rows) before apply()
 *  is ever reached. `safeRel` below is the redundant last line of defense. */
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\//, "");

/** Refuse any path that could escape the vault — redundant with plan.mjs's
 *  validation, kept as a hard backstop right at the IO boundary. */
const safeRel = (p: string) => {
  const segs = p.split("/");
  return p !== "" && !p.startsWith("/") && !segs.includes("..") && !segs.includes(".");
};

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Classify a refresh-grant response that came back WITHOUT an access_token
 * (sync-loop T7.1). Only a definitive rejection by the auth server — 400
 * (Supabase's "Invalid Refresh Token"), 401, 403 — means the credential is
 * dead ("revoked": clear it, prompt re-sign-in). EVERYTHING else is
 * "transient": 429 (rate limit — the exact failure that, pre-T7.1, forcibly
 * signed users out under load), 408 (server-side timeout — the request may
 * never have been processed), any 5xx (outage), and any unclassifiable
 * response (proxy HTML page, empty body on a non-auth status). Fail-safe
 * direction: keeping a genuinely-dead token just means one more failed retry
 * that THEN returns 400/401/403 and clears properly; clearing a live token
 * forces a needless re-login — so unknown statuses default to "transient".
 * Lockstep copy in cli/lib/auth.mjs (zero-dep plain-node CLI can't import
 * .ts); the shared unit gate cli/test/auth-classify.test.mjs asserts both
 * copies agree on every boundary.
 */
export function classifyRefreshFailure(status: number): "revoked" | "transient" {
  return status === 400 || status === 401 || status === 403 ? "revoked" : "transient";
}

export class ObsidianPlatform {
  private app: App;
  private requestUrl: ObsidianDeps["requestUrl"];
  private requireApiVersion: ObsidianDeps["requireApiVersion"];
  private cfg: TwinConfig;
  private token: string | null = null;
  private serverCfg: { url: string; anonKey: string } | null = null;

  constructor(deps: ObsidianDeps, cfg: TwinConfig) {
    this.app = deps.app;
    this.requestUrl = deps.requestUrl;
    this.requireApiVersion = deps.requireApiVersion;
    this.cfg = cfg;
  }

  private get adapter() { return this.app.vault.adapter; }

  // ---------- T10.4 subfolder-mode prefix seam ----------
  // The ONE place the base-folder prefix is added/stripped. Every single
  // `this.adapter.*` call in this file goes through `toDisk` (write target)
  // or `fromDisk` (scan results) — see PLAN.md's T10.4 row for the design
  // contract this enforces (I-P1 extension: identity/REL paths never carry
  // the prefix; the engine core never sees it).
  private toDisk(rel: string): string { return toDiskPath(this.cfg.baseFolder ?? "", rel); }
  private fromDisk(diskPath: string): string | null { return fromDiskPath(this.cfg.baseFolder ?? "", diskPath); }

  /** Vault-path → sync-root-relative path (null = outside the sync scope).
   *  Public for the per-file history modal (history.ts) — everything else
   *  stays on the private fromDisk/toDisk pair. */
  relOf(diskPath: string): string | null { return this.fromDisk(diskPath); }

  // ---------- credentials (secretStorage, OS keychain, off-vault) ----------
  private secretId(): string {
    const host = this.cfg.server.replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase().replace(/^-+|-+$/g, "");
    if (!host) throw new Error("invalid server URL — it must include a hostname");
    return `twins-kb-refresh-${host}`;
  }
  private readSecret(): string | null {
    try {
      if (this.requireApiVersion("1.11.4") && this.app.secretStorage) {
        return this.app.secretStorage.getSecret(this.secretId());
      }
    } catch { /* keychain unavailable */ }
    // fallback: off-vault localStorage (≥1.8.7) — never .obsidian/, never git
    try { return (this.app as any).loadLocalStorage?.(this.secretId()) ?? null; } catch { return null; }
  }
  private writeSecret(token: string | null): void {
    try {
      if (this.requireApiVersion("1.11.4") && this.app.secretStorage) {
        this.app.secretStorage.setSecret(this.secretId(), token ?? "");
        return;
      }
    } catch { /* fall through */ }
    try { (this.app as any).saveLocalStorage?.(this.secretId(), token); } catch { /* best effort */ }
  }
  hasCredentials(): boolean { return Boolean(this.readSecret()); }

  private async http(url: string, init: Partial<RequestUrlParam> = {}): Promise<RequestUrlResponse> {
    return this.requestUrl({ url, method: "GET", throw: false, ...init });
  }

  private async serverConfig(): Promise<{ url: string; anonKey: string }> {
    if (this.serverCfg) return this.serverCfg;
    const r = await this.http(`${this.cfg.server}/api/config`);
    if (r.status !== 200 || !r.json?.url || !r.json?.anonKey) {
      throw new Error(`could not read ${this.cfg.server}/api/config (${r.status}) — check the server URL`);
    }
    this.serverCfg = { url: r.json.url, anonKey: r.json.anonKey };
    return this.serverCfg;
  }

  /** Sign in with email+password; persists the rotating refresh token. */
  async login(email: string, password: string): Promise<string> {
    const { url, anonKey } = await this.serverConfig();
    const r = await this.http(`${url}/auth/v1/token?grant_type=password`, {
      method: "POST", contentType: "application/json",
      headers: { apikey: anonKey }, body: JSON.stringify({ email, password }),
    });
    if (!r.json?.access_token || !r.json?.refresh_token) {
      throw new Error(r.json?.error_description ?? r.json?.msg ?? `sign-in failed (${r.status})`);
    }
    this.writeSecret(r.json.refresh_token);
    this.token = r.json.access_token;
    return email;
  }

  logout(): void { this.writeSecret(null); this.token = null; }

  // ---------- Platform contract (consumed by core.reconcile) ----------
  config(): TwinConfig { return this.cfg; }

  async getToken(): Promise<string> {
    const refresh = this.readSecret();
    if (!refresh) throw signedOut("not signed in — open the plugin settings and sign in");
    let r: RequestUrlResponse;
    try {
      const { url, anonKey } = await this.serverConfig();
      r = await this.http(`${url}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST", contentType: "application/json",
        headers: { apikey: anonKey }, body: JSON.stringify({ refresh_token: refresh }),
      });
    } catch {
      // Network/unreachable — the token may be perfectly valid; do NOT discard
      // it and do NOT claim "expired". Just ask the user to retry.
      throw new Error(`couldn't reach ${this.cfg.server} — check your connection and try again`);
    }
    if (!r.json?.access_token) {
      // No token came back — but "no token" is NOT always "dead token"
      // (sync-loop T7.1): a 429 rate-limit or a 5xx outage also lands here,
      // and clearing the credential on those forcibly signs the user out
      // over a transient blip. Only a definitive auth rejection (400/401/403,
      // see classifyRefreshFailure) clears; anything else keeps the token
      // and asks the user to simply retry.
      if (classifyRefreshFailure(r.status) === "transient") {
        throw new Error(`the auth server is busy or unavailable (${r.status}) — your session is fine, try again in a moment`);
      }
      // Server reached and REJECTED the refresh token → it's dead (expired, or
      // rotation reuse revoked the family). Clear it so the UI stops claiming
      // "signed in", and flag it so the shell can prompt re-auth cleanly.
      this.writeSecret(null);
      this.token = null;
      throw signedOut("your session expired — open settings and sign in again");
    }
    if (r.json.refresh_token && r.json.refresh_token !== refresh) this.writeSecret(r.json.refresh_token);
    const access: string = r.json.access_token;
    this.token = access;
    return access;
  }

  private async apiGet(path: string): Promise<any> {
    if (!this.token) throw new Error("not authenticated — getToken() must run first");
    const r = await this.http(`${this.cfg.server}${path}`, { headers: { authorization: `Bearer ${this.token}` } });
    if (r.status >= 400) throw new Error(`${path}: ${r.json?.error ?? `status ${r.status}`}`);
    return r.json;
  }

  async manifest(): Promise<Manifest> {
    const m = await this.apiGet(`/api/sync/manifest?slug=${encodeURIComponent(this.cfg.slug)}`);
    if (m.protocol_version !== 1) throw new Error(`server sync protocol v${m.protocol_version}; this plugin speaks v1 — update it`);
    return m;
  }

  /** sync-loop T10.1 (settings-tab onboarding): every twin the signed-in
   *  caller is a member of, owner-first then alphabetical (server-side sort,
   *  api/sync/twins.ts) — lets the settings tab render a dropdown instead of
   *  asking the user to type a slug from memory. Requires getToken() to have
   *  run first, same contract as every other apiGet-backed method here; an
   *  older server that predates this endpoint 404s and the caller (the
   *  settings tab) is expected to fall back to the free-text field. */
  async listTwins(): Promise<TwinListing[]> {
    const r = await this.apiGet(`/api/sync/twins`);
    return Array.isArray(r?.twins) ? r.twins : [];
  }

  async pullSince(since: number): Promise<{ rows: PageRow[]; cursor: number }> {
    const rows: PageRow[] = [];
    let cursor = since;
    for (let i = 0; i < 500; i++) {
      const page = await this.apiGet(`/api/sync/pages?slug=${encodeURIComponent(this.cfg.slug)}&since_seq=${cursor}&limit=200`);
      rows.push(...page.rows);
      cursor = page.next_since;
      if (!page.has_more) return { rows, cursor };
    }
    throw new Error("pull did not converge after 500 batches — server cursor looks broken");
  }

  async loadState(): Promise<SyncState | null> {
    try {
      const p = this.toDisk(STATE);
      if (!(await this.adapter.exists(p))) return null;
      return JSON.parse(await this.adapter.read(p));
    } catch { return null; }
  }
  async saveState(state: SyncState): Promise<void> {
    await this.mkdirp(KB);
    await this.adapter.write(this.toDisk(STATE), JSON.stringify(state, null, 2) + "\n");
  }

  async ignoreMatcher(): Promise<(rel: string) => boolean> {
    let lines: string[] = [];
    try { const p = this.toDisk(IGNORE); if (await this.adapter.exists(p)) lines = (await this.adapter.read(p)).split("\n"); } catch { /* defaults */ }
    return buildMatcher(lines);
  }

  /** All non-dot vault files (the KB content) minus ignored paths, scoped to
   *  `baseFolder` when set (T10.4): `fromDisk` both filters (a vault-root
   *  file like "Daily Notes/x.md" maps to `null` and is skipped entirely —
   *  it must never enter localStats) and strips the prefix in the same
   *  step, so everything downstream (journal, plan, push) only ever sees
   *  REL paths, exactly as in root mode. Dotfolders like .obsidian/.kb are
   *  hidden by getFiles() — exactly what we want. */
  async scan(isIgnored: (rel: string) => boolean): Promise<Map<string, { size: number; mtime: number }>> {
    const out = new Map<string, { size: number; mtime: number }>();
    for (const f of this.app.vault.getFiles() as TFile[]) {
      const rel = this.fromDisk(norm(f.path));
      if (rel === null) continue; // outside the base folder
      if (isIgnored(rel) || isIgnored(rel + "/")) continue;
      out.set(rel, { size: f.stat.size, mtime: f.stat.mtime });
    }
    return out;
  }

  async fingerprint(
    localStats: Map<string, { size: number; mtime: number }>,
    journal: Record<string, JournalEntry>,
  ): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (const [rel, st] of localStats) {
      const j = journal[rel];
      if (j && j.size === st.size && j.mtime === st.mtime) { map.set(rel, j.sha); continue; }
      map.set(rel, await sha256Hex(await this.adapter.read(this.toDisk(rel))));
    }
    return map;
  }

  /**
   * T9.1 (sync-loop 2026-07-10, placement adapter tick): the exact parallel
   * of materialize.mjs's applyPlan — same two new actions (`move` pure
   * rename, `move-conflict` bak+write+remove), same two applier-only safety
   * rules the tick9 advisor verdict upgraded from CONCERNS to spec (deletes-
   * first ordering; unexpected-occupant bak — see materialize.mjs's
   * docstring, mirrored here verbatim). Journal `localPath` follows the same
   * lean rule (present only when it differs from the entry's server `path`).
   */
  async apply(plan: Plan, state: SyncState): Promise<{ created: number; updated: number; deleted: number; moved: number; unchanged: number; stashed: number }> {
    const stamp = stampNow();
    const counts = { created: 0, updated: 0, deleted: 0, moved: 0, unchanged: 0, stashed: 0 };
    const dirsToPrune = new Set<string>();

    const isDeleteAction = (a: string) => a === "delete" || a === "delete-conflict" || a === "forget";
    const isMoveAction = (a: string) => a === "move" || a === "move-conflict";
    const order = [
      ...plan.entries.filter((e) => isDeleteAction(e.action)),
      ...plan.entries.filter((e) => isMoveAction(e.action)),
      ...plan.entries.filter((e) => !isDeleteAction(e.action) && !isMoveAction(e.action)),
    ];

    for (const e of order) {
      // e.path is already validated by plan.mjs pathProblems (live + tombstone);
      // safeRel is the redundant backstop right at the IO boundary. A
      // computed localPath/from/to gets the same backstop.
      for (const p of [e.path, e.localPath, e.from, e.to, e.cleanup]) {
        if (p !== undefined && !safeRel(p)) throw new Error(`refusing unsafe path from server: ${p}`);
      }
      switch (e.action) {
        case "create": {
          const target = e.localPath ?? e.path;
          await this.guardOccupant(target, null, e.row!.file_sha, stamp, counts);
          await this.mkdirp(parentOf(target));
          await this.adapter.write(this.toDisk(target), e.row!.body);
          const entry = await this.entryFor(target, e.row!);
          if (target !== e.path) entry.localPath = target;
          applyPendingShelf(entry, e, state.pages[e.path]);
          state.pages[e.path] = entry;
          counts.created++;
          break;
        }
        case "overwrite": {
          const target = e.localPath ?? e.path;
          const ownPrior = e.cleanup ?? target;
          await this.guardOccupant(target, ownPrior, e.row!.file_sha, stamp, counts);
          await this.mkdirp(parentOf(target));
          await this.adapter.write(this.toDisk(target), e.row!.body);
          if (e.cleanup && e.cleanup !== target) {
            try { await this.adapter.remove(this.toDisk(e.cleanup)); } catch { /* already gone */ }
            dirsToPrune.add(e.cleanup);
          }
          const entry = await this.entryFor(target, e.row!);
          if (target !== e.path) entry.localPath = target;
          applyPendingShelf(entry, e, state.pages[e.path]);
          state.pages[e.path] = entry;
          counts.updated++;
          break;
        }
        case "overwrite-conflict": {
          const target = e.localPath ?? e.path;
          if (await this.stash(target, stamp)) counts.stashed++;
          await this.mkdirp(parentOf(target));
          await this.adapter.write(this.toDisk(target), e.row!.body);
          const entry = await this.entryFor(target, e.row!);
          if (target !== e.path) entry.localPath = target;
          applyPendingShelf(entry, e, state.pages[e.path]);
          state.pages[e.path] = entry;
          counts.updated++;
          break;
        }
        case "move": {
          const from = e.from!, to = e.to!;
          await this.guardOccupant(to, from, e.row!.file_sha, stamp, counts);
          await this.mkdirp(parentOf(to));
          await this.adapter.rename(this.toDisk(from), this.toDisk(to));
          dirsToPrune.add(from);
          const entry = await this.entryFor(to, e.row!);
          if (to !== e.path) entry.localPath = to;
          applyPendingShelf(entry, e, state.pages[e.path]);
          state.pages[e.path] = entry;
          counts.moved++;
          break;
        }
        case "move-conflict": {
          const from = e.from!, to = e.to!;
          // Two independent stash checks: the diverged local edit at `from`
          // (server-wins, same as overwrite-conflict) AND (Rule 2) whatever
          // unrelated file might already be sitting at `to`.
          if (await this.stash(from, stamp)) counts.stashed++;
          await this.guardOccupant(to, from, e.row!.file_sha, stamp, counts);
          await this.mkdirp(parentOf(to));
          await this.adapter.write(this.toDisk(to), e.row!.body);
          try { await this.adapter.remove(this.toDisk(from)); } catch { /* already gone */ }
          dirsToPrune.add(from);
          const entry = await this.entryFor(to, e.row!);
          if (to !== e.path) entry.localPath = to;
          applyPendingShelf(entry, e, state.pages[e.path]);
          state.pages[e.path] = entry;
          counts.updated++;
          break;
        }
        case "delete":
        case "delete-conflict": {
          const target = e.localPath ?? e.path;
          if (await this.stash(target, stamp)) counts.stashed++;
          try { await this.adapter.remove(this.toDisk(target)); } catch { /* already gone */ }
          dirsToPrune.add(target);
          delete state.pages[e.path];
          counts.deleted++;
          break;
        }
        case "forget":
          delete state.pages[e.path];
          break;
        case "none": {
          const target = e.localPath ?? e.path;
          const entry = await this.entryFor(target, e.row!);
          if (target !== e.path) entry.localPath = target;
          applyPendingShelf(entry, e, state.pages[e.path]);
          state.pages[e.path] = entry;
          counts.unchanged++;
          break;
        }
        case "pending-move":
        case "pending-move-ambiguous":
          // T9.2: mirrors materialize.mjs's no-op case exactly — a pending
          // LOCAL move plan.mjs deliberately left untouched (bytes already
          // live at e.foundAt, or ambiguous among e.candidates). No disk
          // mutation, no journal mutation: push's placement-op detection
          // interprets it right after, or reports the ambiguity.
          break;
      }
    }

    const dirs = new Set<string>();
    for (const rel of dirsToPrune) for (const d of candidateDirsFor(rel)) dirs.add(d);
    await this.pruneEmptyDirs(dirs);

    return counts;
  }

  // ── push-only additions (sync-loop T5; push-core.mjs's Platform contract,
  //    the exact parallel of node-platform.mjs's readFile/pushBatch) ──
  /** Local file body, read as text — the exact bytes a push sends. Vault
   *  adapter is the only API that can also reach .kb/, but push never reads
   *  there — push-plan.mjs only ever hands this scanned, non-ignored paths. */
  async readFile(rel: string): Promise<string> {
    return this.adapter.read(this.toDisk(rel));
  }

  /** POST /api/sync/push. Mirrors api.mjs's pushBatch contract EXACTLY (its
   *  docstring is the authority here): the endpoint's per-file report
   *  (conflict/refused_*) always comes back with HTTP 200 — this must NOT
   *  throw for a per-file conflict or refusal, only for a REQUEST-level
   *  failure (403 not-owner, 413 page-limit, 400 bad body). Same apiGet-style
   *  status check, not the throw:true default. */
  async pushBatch(files: PushFile[], { dryRun = false }: { dryRun?: boolean } = {}): Promise<PushBatchResult> {
    if (!this.token) throw new Error("not authenticated — getToken() must run first");
    // The platform knows what it is — client attribution for the history ledger.
    const r = await this.http(`${this.cfg.server}/api/sync/push`, {
      method: "POST", contentType: "application/json",
      headers: { authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ slug: this.cfg.slug, dry_run: dryRun, files, client: "obsidian" }),
    });
    if (r.status >= 400) throw new Error(`/api/sync/push: ${r.json?.error ?? `status ${r.status}`}`);
    return r.json;
  }

  /** POST /api/pages/history — owner-only read of the KB commit timeline
   *  (server: api/pages/history.ts). {} → the timeline; {commit} → one commit's
   *  diff material; {path} → one page's trail. Mirrors pushBatch's plumbing. */
  async history(params: { commit?: string; path?: string; limit?: number; before?: string } = {}): Promise<any> {
    if (!this.token) throw new Error("not authenticated — getToken() must run first");
    const r = await this.http(`${this.cfg.server}/api/pages/history`, {
      method: "POST", contentType: "application/json",
      headers: { authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ slug: this.cfg.slug, ...params }),
    });
    if (r.status >= 400) throw new Error(`/api/pages/history: ${r.json?.error ?? `status ${r.status}`}`);
    return r.json;
  }

  /** POST /api/pages/undo-ingest {round_id} — CAS-guarded revert of ONE commit
   *  (server skips any page the owner changed since; the revert lands as its own
   *  commit). UI wiring comes later; the door lives here with its siblings. */
  async revertCommit(roundId: string): Promise<any> {
    if (!this.token) throw new Error("not authenticated — getToken() must run first");
    const r = await this.http(`${this.cfg.server}/api/pages/undo-ingest`, {
      method: "POST", contentType: "application/json",
      headers: { authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ slug: this.cfg.slug, round_id: roundId }),
    });
    if (r.status >= 400) throw new Error(`/api/pages/undo-ingest: ${r.json?.error ?? `status ${r.status}`}`);
    return r.json;
  }

  /** POST /api/pages/shelf (sync-loop T9.2) — owner-only; sets/clears ONE
   *  source page's virtual folder. Mirrors pushBatch's request plumbing but
   *  there is no per-file report shape to preserve here — a single page per
   *  call, a plain 2xx/4xx contract — any non-2xx throws. */
  async setShelf(path: string, shelf: string): Promise<void> {
    if (!this.token) throw new Error("not authenticated — getToken() must run first");
    const r = await this.http(`${this.cfg.server}/api/pages/shelf`, {
      method: "POST", contentType: "application/json",
      headers: { authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ slug: this.cfg.slug, path, shelf }),
    });
    if (r.status >= 400) throw new Error(`/api/pages/shelf: ${r.json?.error ?? `status ${r.status}`}`);
  }

  /**
   * One sync at a time — on the FOLDER, not in this process (desktop ticket
   * 16). This used to be `if (this.syncing) throw`, an in-process boolean that
   * never opened `.kb/lock`, while `cli/lib/node-platform.mjs` took the real
   * file. The result was NO mutual exclusion at all between the plugin and the
   * CLI / desktop shell: both hosts share `DEFAULT_QUIET_MS`, so they fire
   * seconds apart on the same folder, and `push-core.mjs` only calls
   * `saveState` when it wrote something — so on a partial overlap the loser
   * saves the whole journal snapshot it loaded BEFORE the winner saved, the
   * winner's entries vanish, and those files re-send as new next round. No
   * adversary needed, just Obsidian and the shell both open.
   *
   * It now takes the same `.kb/lock` file, at the same path (`toDisk` puts it
   * inside `baseFolder` in subfolder mode — which is exactly where the CLI's
   * `lockPath(root)` puts it too, because that folder IS the sync root there),
   * with the same record shape and staleness rules (`cli/lib/lock-core.mjs`).
   * A same-process second sync still fails fast — the old boolean's job, done
   * by the file — though by two different routes worth knowing apart: on
   * DESKTOP it reads the lock we just wrote and `checkAlive` reports our own
   * pid alive; on MOBILE there is no pid to check, and what refuses it is
   * `judgeLock`'s same-`run` condition (the restart escape deliberately never
   * applies to a lock this very run holds). Right answer, different mechanism.
   *
   * ⚠️ THE TRADE, STATED. Obsidian's Vault adapter has no atomic
   * create-if-absent (its whole surface is exists/stat/list/read/write/append/
   * process/mkdir/remove/rename/copy/rmdir/trash*, and `write` is documented as
   * unconditional overwrite), and raw `fs` is not an option — this plugin ships
   * `isDesktopOnly: false` and the adapter is the only IO that works on mobile
   * (see the class header). So THIS acquire is check-then-act, unlike the CLI's
   * `{flag:"wx"}` create. The readback below is what that buys back: a lost
   * race fails CLOSED (this side backs off) instead of both sides pushing.
   * The residual is one IO call wide and is written up in lock-core.mjs.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquireVaultLock();
    try { return await fn(); } finally { await release(); }
  }

  /** `.kb/lock`, distinguishing "absent" from "could not be read" — the same
   *  distinction `cli/lib/lock.mjs`'s `readLock` makes, and for the same
   *  reason: collapsing both to null lets a transient read failure look like an
   *  empty folder and clear a live lock. `exists()` false is the only thing
   *  that counts as absent; a throw from either call is `ok: false`. */
  private async readLockText(diskPath: string): Promise<{ ok: boolean; text: string | null }> {
    try {
      if (!(await this.adapter.exists(diskPath))) return { ok: true, text: null };
      return { ok: true, text: await this.adapter.read(diskPath) };
    } catch { return { ok: false, text: null }; }
  }

  private async acquireVaultLock(): Promise<() => Promise<void>> {
    const diskPath = this.toDisk(LOCK);
    const self = { host: "obsidian", run: PLUGIN_RUN, pid: currentPid(), singleInstance: true };
    const busy = (record: object | null, why: string) => lockBusyError(record, why, { path: diskPath });

    const read = await this.readLockText(diskPath);
    if (!read.ok) throw busy(null, "the lock file could not be read");
    const verdict = judgeLock({ text: read.text, now: Date.now(), checkAlive, self });
    if (verdict.held) throw busy(verdict.record, verdict.why);

    const owner = newLockId();
    await this.mkdirp(KB);
    await this.adapter.write(diskPath, lockBody({ pid: currentPid(), at: Date.now(), host: "obsidian", run: PLUGIN_RUN, owner }));

    // Write-then-verify: if another host wrote between our check and our write,
    // the file no longer names us and we must NOT run (and must not delete it —
    // it is theirs now).
    const back = parseLock((await this.readLockText(diskPath)).text);
    if (!back || back.owner !== owner) throw busy(back, "another host took the folder first");

    return async () => {
      // Fail-closed, and leaks rather than deletes what it cannot confirm —
      // see the same note on cli/lib/lock.mjs's release for what that costs.
      try {
        const cur = parseLock((await this.readLockText(diskPath)).text);
        if (!cur || cur.owner !== owner) return; // never remove someone else's lock
        await this.adapter.remove(diskPath);
      } catch { /* already gone */ }
    };
  }

  // ── T10.3 (activity panel — "状态一眼懂 + 后悔药") ──────────────────────
  // bak.mjs owns the pure parsing/planning (unit-tested there); this file is
  // the ONLY place that touches the vault adapter, same division of labor as
  // every other IO surface above — activity.ts calls these, never the
  // adapter directly.
  /** Every FILE under `.kb/bak/`, recursively (bounded depth — a hard
   *  backstop against a pathological/corrupt tree; `stash()` below only
   *  ever nests as deep as the original page's own path segments). Hand the
   *  raw result straight to bak.mjs's `parseBakListing`, which hardcodes the
   *  prefix-free `".kb/bak/"` shape — so each leaf found via the (disk,
   *  base-folder-prefixed) walk is converted back to REL via `fromDisk`
   *  before being collected (T10.4). Never throws — an absent `.kb/bak/`
   *  (nothing has ever been overwritten) returns []. */
  async listBakFiles(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 25) return;
      let listed: { files: string[]; folders: string[] };
      try { listed = await this.adapter.list(dir); } catch { return; }
      for (const f of listed.files) { const rel = this.fromDisk(f); if (rel !== null) out.push(rel); }
      for (const f of listed.folders) await walk(f, depth + 1);
    };
    try { const diskBak = this.toDisk(BAK); if (await this.adapter.exists(diskBak)) await walk(diskBak, 0); } catch { /* best-effort */ }
    return out;
  }

  /**
   * Restore one bak.mjs entry — bak.mjs's pure `planRestore` decides WHERE
   * (readFrom/writeTo/overwrite); this does the actual read+write, the only
   * IO `planRestore`'s own docstring explicitly defers to its caller.
   * `mode: "copy"` ("Keep both") never clobbers: if `writeTo` is already
   * occupied (e.g. this exact restore was already run once), `-2`, `-3`, …
   * is appended before the extension until a free name is found. `mode:
   * "over"` ("Keep mine") writes exactly at `writeTo` (the original path),
   * clobbering on purpose — that IS the action.
   * @returns the path actually written (may differ from `planRestore`'s
   *   `writeTo` in "copy" mode after dedup).
   */
  async restoreBak(entry: { bakPath: string; originalPath: string; stamp: string; when: string }, mode: "copy" | "over"): Promise<string> {
    const plan = planRestore(entry, { mode });
    if (!safeRel(plan.readFrom) || !safeRel(plan.writeTo)) throw new Error("refusing unsafe bak restore path");
    const body = await this.adapter.read(this.toDisk(plan.readFrom));
    const target = plan.overwrite ? plan.writeTo : await this.freeName(plan.writeTo);
    await this.mkdirp(parentOf(target));
    await this.adapter.write(this.toDisk(target), body);
    return target;
  }

  /** First unoccupied "<base>-N<ext>" starting at N=2, or `path` itself if
   *  nothing is there yet. Pure dedup logic has to touch disk to know what's
   *  free — unrelated to (and doesn't replace) bak.mjs's own pure planning. */
  private async freeName(path: string): Promise<string> {
    if (!(await this.adapter.exists(this.toDisk(path)))) return path;
    const slash = path.lastIndexOf("/");
    const dot = path.lastIndexOf(".");
    const hasExt = dot > slash;
    const base = hasExt ? path.slice(0, dot) : path;
    const ext = hasExt ? path.slice(dot) : "";
    for (let i = 2; i < 1000; i++) {
      const candidate = `${base}-${i}${ext}`;
      if (!(await this.adapter.exists(this.toDisk(candidate)))) return candidate;
    }
    throw new Error(`could not find a free restore filename for ${path}`);
  }

  // ---------- helpers ----------
  private async entryFor(path: string, row: PageRow): Promise<JournalEntry> {
    const st = await this.adapter.stat(this.toDisk(path));
    return { sha: row.file_sha, seq: row.seq, size: st?.size ?? row.body.length, mtime: st?.mtime ?? 0 };
  }
  private async stash(path: string, stamp: string): Promise<boolean> {
    if (!safeRel(path)) return false; // never let a `..` path build an escaping bak dest
    try {
      const diskPath = this.toDisk(path);
      if (!(await this.adapter.exists(diskPath))) return false;
      const dest = `${BAK}/${path}/${stamp}.md`; // REL — toDisk'd at the write below, same as everywhere else
      await this.mkdirp(parentOf(dest));
      await this.adapter.write(this.toDisk(dest), await this.adapter.read(diskPath));
      return true;
    } catch { return false; }
  }
  /** `dir` is REL (sync-root-relative). Building each intermediate segment
   *  off the DISK-prefixed path (T10.4) means this transparently also
   *  creates `baseFolder` itself on a folder's very first sync — no special
   *  "does the base folder exist yet" case needed anywhere else. */
  private async mkdirp(dir: string): Promise<void> {
    if (!dir) return;
    const full = this.toDisk(dir);
    const parts = full.split("/").filter(Boolean);
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      try { if (!(await this.adapter.exists(cur))) await this.adapter.mkdir(cur); } catch { /* race / exists */ }
    }
  }

  /** T9.1 Rule 2: stash an unexpected occupant at `target` before a
   *  rename/write lands on it. No-op when nothing is there, when `target`
   *  IS this entry's own prior location, or when whatever IS there already
   *  matches the content this entry is about to leave behind (idempotent
   *  re-run). Mirrors materialize.mjs's guardOccupant exactly — see its
   *  docstring for the full rationale. */
  private async guardOccupant(target: string, ownPrior: string | null, expectedSha: string, stamp: string, counts: { stashed: number }): Promise<void> {
    if (target === ownPrior) return;
    try {
      const diskTarget = this.toDisk(target);
      if (!(await this.adapter.exists(diskTarget))) return;
      const actual = await sha256Hex(await this.adapter.read(diskTarget));
      if (actual === expectedSha) return;
    } catch { /* unreadable — treated as unexpected below */ }
    if (await this.stash(target, stamp)) counts.stashed++;
  }

  /** Remove now-empty directories under `sources/` after a batch of moves/
   *  deletes, deepest first so a child's removal can free its parent within
   *  the same pass. Never forced. `dirs` are REL — candidateDirsFor's own
   *  "sources" boundary means this never reaches `baseFolder` itself. */
  private async pruneEmptyDirs(dirs: Set<string>): Promise<void> {
    const sorted = [...dirs].sort((a, b) => b.split("/").length - a.split("/").length);
    for (const d of sorted) {
      try {
        const diskD = this.toDisk(d);
        const listed = await this.adapter.list(diskD);
        if (listed.files.length === 0 && listed.folders.length === 0) await this.adapter.rmdir(diskD, false);
      } catch { /* not empty / already gone / race — leave it */ }
    }
  }
}

/** T9.2.1: mirrors materialize.mjs's applyPendingShelf exactly — see its
 *  docstring for the three-way rule (stamp/void/carry-forward).
 *  `priorEntry` is `state.pages[e.path]` as it stood BEFORE this action
 *  overwrites it. */
function applyPendingShelf(entry: JournalEntry, e: PlanEntry, priorEntry: JournalEntry | undefined): JournalEntry {
  if (e.pendingPlacement !== undefined) entry.pendingShelf = e.pendingPlacement;
  else if (!e.clearPendingShelf && priorEntry?.pendingShelf !== undefined) entry.pendingShelf = priorEntry.pendingShelf;
  return entry;
}

const parentOf = (p: string) => { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); };

/** Candidate dirs (deepest-first, bounded to `sources/…`) that may have
 *  gone empty because a file that used to live in them just moved/was
 *  deleted — mirrors materialize.mjs's candidateDirsFor exactly. */
const candidateDirsFor = (rel: string): string[] => {
  const dirs: string[] = [];
  let d = parentOf(rel);
  while (d && d !== "sources") {
    dirs.push(d);
    d = parentOf(d);
  }
  return dirs;
};
const stampNow = () => new Date().toISOString().replace(/[:.]/g, "").replace("T", "-").slice(0, 17) + "Z";

/** An auth error the shell recognizes (err.signedOut) to prompt re-sign-in.
 *  Thrown only when we're certain the credential is gone/dead — never on a
 *  mere network blip. */
function signedOut(message: string): Error {
  const e = new Error(message);
  (e as Error & { signedOut?: boolean }).signedOut = true;
  return e;
}

// The pure matcher is bundled from the shared engine; re-export through a thin
// local import so esbuild folds it into main.js alongside the core.
import { buildMatcher } from "../engine/ignore.mjs";
// Desktop ticket 16: `.kb/lock`'s DECISIONS (record shape, 6h TTL, the
// three-way liveness rule, the single-instance restart rule) are shared with
// `cli/lib/lock.mjs` so the plugin and the CLI/desktop shell cannot drift on
// what "the folder is busy" means. Only the IO differs — node `fs` there,
// `this.adapter` here. Same zero-dependency, host-free discipline as
// ambient.mjs, so esbuild folds it into the browser bundle unchanged.
import { judgeLock, lockBody, lockBusyError, newLockId, parseLock } from "../engine/lock-core.mjs";
// T10.3: bak.mjs's restore planning — same "bundled from the shared engine"
// treatment as buildMatcher above.
import { planRestore } from "../engine/bak.mjs";
