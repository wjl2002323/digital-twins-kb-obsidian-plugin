/**
 * `.kb/lock` — the DECISION half of the one-sync-at-a-time lock, shared by
 * every host that syncs a folder. Pure: zero imports, zero IO, zero node
 * builtins, exactly like `ambient.mjs` (and for the same reason — the plugin
 * bundles it with esbuild for a browser target, the CLI runs it under plain
 * node, the desktop shell loads it into Electron's main process).
 *
 * WHY THIS FILE EXISTS (desktop ticket 16, 2026-07-28). There used to be no
 * mutual exclusion at all between the Obsidian plugin and the CLI/desktop
 * shell: `cli/lib/lock.mjs` took a real `.kb/lock` file, while
 * `obsidian-plugin/src/platform.ts`'s `withLock` was an in-process boolean
 * (`if (this.syncing) throw`) that never opened the file. Both hosts share
 * `DEFAULT_QUIET_MS`, so on an open vault they fire seconds apart on the same
 * folder — and `push-core.mjs` saves a WHOLE-JOURNAL snapshot loaded before
 * the other side saved, so the loser's write silently drops the winner's
 * entries and those files re-send as new. No adversary required.
 *
 * The two hosts cannot share the IO (node `fs` on one side, Obsidian's Vault
 * adapter on the other — see platform.ts's header for why the adapter is the
 * only option there), so what they share is everything ELSE: the file's
 * on-disk shape, the staleness rule, and the liveness rule. Those are here.
 * `cli/lib/lock.mjs` supplies node IO; `platform.ts` supplies adapter IO.
 *
 * ── THE RECORD SHAPE, AND WHY IT IS BACKWARD COMPATIBLE ────────────────────
 * Pre-ticket-16 locks were `{pid, at}`. This adds fields, never removes:
 *   pid   number|null  OS pid of the holder, or null on a host that has none
 *                      (Obsidian MOBILE has no `process`) — null means
 *                      "unverifiable", NOT "dead". See `judgeLock`.
 *   at    number       ms epoch the lock was taken (the TTL is measured here)
 *   host  string       "cli" | "obsidian" — diagnostics, plus the
 *                      single-instance rule below. Only those two values are
 *                      ever written: the macOS shell's ambient push drives
 *                      `node-platform.mjs` verbatim (see desktop/lib/
 *                      folder-watch.js's createShellPlatform, which replaces
 *                      four methods and keeps `withLock`), so it reports as
 *                      "cli" — which is exactly right for the single-instance
 *                      rule, since a shell and a CLI genuinely can run at once.
 *   run   string       identifies the RUN that wrote it (one CLI invocation,
 *                      one plugin load). Distinct from `owner`.
 *   owner string       identifies THIS acquisition. The writer reads the file
 *                      back and refuses unless `owner` is still its own — see
 *                      "write-then-verify" below.
 * An old CLI reading a new lock still finds `pid`/`at` and behaves exactly as
 * before. A new host reading an OLD lock finds no `owner`, which the readback
 * check treats as "someone else's" — the correct answer.
 *
 * ── WRITE-THEN-VERIFY, AND WHAT IT DOES AND DOES NOT BUY ───────────────────
 * `cli/lib/lock.mjs` creates the file with `{flag:"wx"}` — genuinely atomic
 * create-if-absent. The Obsidian Vault adapter has NO such primitive (its
 * whole surface is exists/stat/list/read/write/append/process/mkdir/remove/
 * rename/copy/rmdir/trash*, and `write` is documented as unconditional
 * overwrite), so the plugin's acquire is `exists` → `write`, which is
 * check-then-act. Both sides therefore READ THE FILE BACK after writing and
 * refuse unless it still names them. That does not make the plugin's acquire
 * atomic; it makes a lost race FAIL CLOSED (the loser backs off) instead of
 * the pre-ticket-16 behaviour, where both sides simply proceeded. The
 * residual window is "the other side's write lands between my write and my
 * readback" — one IO call wide. Measured evidence and the exact residual are
 * written up in `.scratch/desktop-app-build/issues/16-12-followups.md`.
 */

/** How long a lock survives without its owner being provably alive. Matches
 *  the pre-ticket-16 constant exactly — a crashed run must never brick a
 *  folder, and 6h is far longer than any legitimate sync. */
export const STALE_MS = 6 * 60 * 60 * 1000;

/**
 * Every "the folder is busy" message starts with this.
 *
 * It is PROSE, and nothing branches on it: every caller that needs to tell lock
 * contention apart from a real failure tests `err.kind === "lock"` instead
 * (`obsidian-plugin/src/main.ts`'s handleSyncError, `desktop/main.js`'s
 * runWatchPush). An earlier draft of this file claimed the string was a
 * contract because runWatchPush regex-matched it — that match downgraded ANY
 * error whose message happened to contain the phrase, and it is gone.
 */
export const BUSY_PREFIX = "another sync is running";

/** A fresh random id. Web Crypto where available (node ≥19, every Obsidian
 *  runtime including mobile); the `Math.random` branch is a last resort that
 *  only weakens ids, never correctness — `owner`/`run` are compared for
 *  equality, never trusted as secrets. */
export function newLockId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The exact bytes written to `.kb/lock`.
 * @param {{pid?: number|null, at: number, host: string, run: string, owner: string}} input
 * @returns {string}
 */
export function lockBody({ pid = null, at, host, run, owner }) {
  return JSON.stringify({
    pid: typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? pid : null,
    at,
    host,
    run,
    owner,
  });
}

/** `.kb/lock` text → a record, or null when there is nothing usable in it. */
export function parseLock(text) {
  if (typeof text !== "string" || text === "") return null;
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== "object") return null;
  const at = typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : null;
  if (at === null) return null; // no timestamp ⇒ the TTL cannot be evaluated ⇒ unusable
  return {
    pid: typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null,
    at,
    host: typeof raw.host === "string" ? raw.host : null,
    run: typeof raw.run === "string" ? raw.run : null,
    owner: typeof raw.owner === "string" ? raw.owner : null,
  };
}

/**
 * Is the folder locked right now?
 *
 * @param {object} input
 * @param {string|null} input.text  `.kb/lock`'s contents, or null if absent
 * @param {number} input.now
 * @param {(pid: number|null) => (true|false|null)} input.checkAlive
 *   `true` = the owner is running, `false` = it is provably gone, `null` =
 *   THIS HOST CANNOT TELL. The three-way answer is the whole point: the
 *   pre-ticket-16 `alive()` collapsed "cannot tell" into `false` (its
 *   `process.kill` sat in a bare try/catch), so on any runtime without
 *   `process` — Obsidian mobile — every lock would read as free and the mutex
 *   would evaporate exactly where it is least observable.
 * @param {{host: string, run: string, pid: number|null, singleInstance?: boolean}} input.self
 *   `pid` is THIS caller's own pid, or null on a runtime that has none. It is
 *   required, and compared with `===` rather than defaulted, because a host
 *   that forgot to pass it must not silently qualify for the restart escape
 *   below.
 *
 * @returns {{held: boolean, why: string, record: object|null}}
 */
export function judgeLock({ text, now, checkAlive, self }) {
  const record = parseLock(text);
  if (text === null || text === undefined) return { held: false, why: "absent", record: null };
  // Unparseable/garbage/half-written: clearable. This is deliberately the SAME
  // fail-open the pre-ticket-16 lock had ("no lock or unreadable → take it"),
  // and it is not merely inherited — with `wx` creation an unparseable file
  // that were treated as held would brick the folder until the 6h TTL, every
  // time, with no way for a user to know why. The cost is the residual named
  // in the module docstring: a reader can catch a concurrent writer mid-write.
  if (record === null) return { held: false, why: "unreadable", record: null };
  if (now - record.at > STALE_MS) return { held: false, why: "expired", record };

  const alive = checkAlive(record.pid);
  if (alive === false) return { held: false, why: "dead-owner", record };
  if (alive === true) return { held: true, why: "live-owner", record };

  // alive === null — the owner cannot be checked from here.
  //
  // ONE narrow exception exists so that an Obsidian MOBILE app killed by the OS
  // mid-push (routine, not exceptional) does not leave sync refusing for six
  // hours with nothing the user can do about it. All four conditions are
  // load-bearing, and the two pid conditions are the ones that keep this from
  // being a hole:
  //
  //   self.pid === null && record.pid === null
  //     BOTH sides must be the pid-LESS runtime. An earlier version of this
  //     rule required neither, and its comment claimed it "never fires on
  //     Obsidian desktop, because process.kill answers there". THAT WAS FALSE
  //     and it was a live data-loss path: `checkAlive` returns null whenever
  //     the RECORD carries no pid, regardless of whether the reader has a
  //     `process` — and a pid-less record is exactly what mobile writes. So a
  //     DESKTOP plugin judged a live MOBILE lock as "host-restarted" and took
  //     it (and vice versa: mobile has no `process`, so it read a live desktop
  //     lock the same way). On a vault shared through iCloud/Obsidian Sync with
  //     the plugin ambient-armed on a Mac and a phone — the default since
  //     v0.6.0 — the two would clobber each other's journal exactly as the
  //     pre-lock code did, now hidden behind a lock that looked real.
  //     Requiring both to be pid-less keeps the crashed-mobile case verbatim
  //     (mobile writes pid-less, mobile reads pid-less) and blocks both
  //     cross-device directions.
  //   record.host === self.host    — never reach for another host's lock.
  //   record.run !== self.run      — never clear a lock this very run holds.
  //   self.singleInstance          — belt: today `self.pid === null` already
  //     excludes every host that has pids, so this flag is a second lock on the
  //     same door rather than the door itself. It stays so that a future
  //     pid-less host which is NOT one-instance-per-device has to say so.
  //
  // ⚠️ RESIDUAL, stated rather than papered over: two pid-less devices (two
  // phones on one synced vault) still satisfy every condition above, because
  // `host` is a RUNTIME name and nothing here is a device identity. That case,
  // and cross-device locking generally, is not something a lock FILE on an
  // asynchronously-synced filesystem can solve — see the ticket.
  if (
    self && self.singleInstance
    && self.pid === null && record.pid === null
    && record.host && record.host === self.host
    && record.run && record.run !== self.run
  ) {
    return { held: false, why: "host-restarted", record };
  }
  // Anything else: HELD. "I could not check" must never read as "free".
  return { held: true, why: "owner-unverifiable", record };
}

/**
 * The error every host throws when it loses. `kind: "lock"` is the structural
 * handle — callers branch on that, never on the prose.
 *
 * `path` is included because the message is sometimes the user's ONLY recourse.
 * A lock whose owner cannot be checked is held until the 6h TTL (that is the
 * fail-safe, deliberately), and on iOS there is no way to reach a dotfile
 * inside a vault at all — so a message that names the holder but not the file
 * tells someone their sync is stuck without telling them what to delete. It
 * does not fix the dead end; it stops the message being part of it.
 *
 * @param {object|null} record
 * @param {string} [why]
 * @param {{path?: string}} [opts]
 */
export function lockBusyError(record, why = "", opts = {}) {
  const who = record
    ? `${record.host ?? "unknown host"}${record.pid ? ` pid ${record.pid}` : ""}, started ${new Date(record.at).toISOString()}`
    : "another process";
  const where = opts.path ? ` — lock file: ${opts.path}` : "";
  const err = new Error(`${BUSY_PREFIX} (${who})${why ? ` — ${why}` : ""}${where}`);
  err.kind = "lock";
  return err;
}
