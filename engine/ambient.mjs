/**
 * Ambient auto-push — the quiet-period debouncer and the four-condition gate.
 *
 * WHERE THIS CAME FROM, AND WHY IT MOVED (desktop ticket 12, 2026-07-28).
 * This was `obsidian-plugin/src/ambient.ts`. It is now here, in the shared
 * engine every frontend already imports (`core.mjs`, `push-core.mjs`,
 * `ignore.mjs`, …), because there are now TWO ambient pushers on the same
 * folders:
 *
 *   · the Obsidian plugin  — fires while Obsidian is open
 *   · the macOS desktop shell — fires while the COMPUTER is on
 *
 * Two hosts answering "is it safe to push right now?" from two copies of this
 * file is exactly how they would silently drift apart — one host growing a
 * fifth condition, or a different quiet period, and nobody noticing until a
 * push races another push. So there is ONE implementation, and both hosts
 * import it: `obsidian-plugin/src/ambient.ts` is now a re-export shim (and
 * `obsidian-plugin/test/ambient.test.mjs` asserts the shim and this module
 * export the SAME objects, so re-copying the code back would fail the test).
 *
 * Deliberately dependency-free and host-free (zero imports, no node builtins,
 * no Obsidian, no Electron): the plugin bundles it with esbuild for a browser
 * target, the CLI runs it under plain node, and the desktop shell loads it
 * into the Electron main process. Anything host-specific here would break at
 * least one of the three.
 *
 * The shape: vault/filesystem events each call `noteEvent(now)`, which
 * (re)starts a `quietMs`-long window. A cheap timer polls `due(now)` every few
 * seconds; it flips true exactly once, the first poll at or after `quietMs` of
 * silence since the last event — "push ~45s after you stop typing", not "push
 * every 45s no matter what" and not "push once and then spin forever". The
 * caller pairs `due()` with `shouldAutoPush()` (below) — the actual push only
 * fires when BOTH the timer says quiet AND the gate (enabled/signed-in/
 * slug-set/not-already-busy) says go.
 */

/**
 * The quiet period both hosts use: how long the folder must sit still before
 * an ambient auto-push fires. Exported so "45 seconds" is one number, not one
 * per host — a shell that pushed after 5s and a plugin that pushed after 45s
 * on the same vault would be a difference nobody could explain from the UI.
 */
export const DEFAULT_QUIET_MS = 45_000;

/**
 * Tracks "has a qualifying event happened in the last `quietMs`?" and answers,
 * once per quiet window, "has it now gone quiet?".
 */
export class QuietDebouncer {
  /**
   * @param {number} quietMs how long the folder must be silent before `due()`
   *   may return true.
   */
  constructor(quietMs) {
    /** @type {number} */
    this.quietMs = quietMs;
    /** @type {number | null} */
    this.lastEventAt = null;
    /** @type {boolean} */
    this.firedForWindow = false;
  }

  /** A qualifying event happened at `now`. (Re)starts the quiet window and
   *  re-arms `due()` — a fresh window means the previous fire (if any) is old
   *  news, there's new unpushed content to wait out.
   *  @param {number} now
   *  @returns {void} */
  noteEvent(now) {
    this.lastEventAt = now;
    this.firedForWindow = false;
  }

  /** Is the quiet window over right now? True at most ONCE per window: the
   *  first call at/after `quietMs` since the last `noteEvent` returns true and
   *  arms the "already fired" latch; every call after that (until the next
   *  `noteEvent`) returns false. With zero events ever recorded
   *  (`lastEventAt` still null), always false — there is nothing to push.
   *  @param {number} now
   *  @returns {boolean} */
  due(now) {
    if (this.lastEventAt === null) return false;
    if (this.firedForWindow) return false;
    if (now - this.lastEventAt < this.quietMs) return false;
    this.firedForWindow = true;
    return true;
  }

  /** Forgets all pending state, as if constructed fresh. Not needed for the
   *  normal fire→re-arm-on-next-event cycle (`noteEvent` already re-arms) —
   *  this is for callers that want to explicitly abandon a pending window
   *  (e.g. the user just turned auto-push off, or signed out: no reason to
   *  fire a push the moment either comes back true).
   *  @returns {void} */
  reset() {
    this.lastEventAt = null;
    this.firedForWindow = false;
  }
}

/**
 * Everything `shouldAutoPush` needs to know, gathered from wherever the host
 * already keeps it (the plugin's settings + `platform().hasCredentials()` +
 * `this.busy`; the shell's account file + configured folder + in-flight flag)
 * — kept as a plain data bag so the gate itself stays a pure function with no
 * host dependency.
 *
 * @typedef {object} AutoPushGateInput
 * @property {boolean} enabled  the user has not turned ambient push off
 * @property {boolean} signedIn there is a usable credential
 * @property {boolean} slugSet  we know which twin to push into
 * @property {boolean} busy     a sync (of any kind) is already running
 */

/** Should an ambient auto-push actually run right now? All four must hold —
 *  this is the single-flight + configuration gate the host checks AFTER
 *  `QuietDebouncer.due()` says the quiet period elapsed. `busy` reuses the
 *  SAME flag manual pull/push/sync already set, so an ambient push can never
 *  race a user-triggered one (or another ambient one).
 *  @param {AutoPushGateInput} input
 *  @returns {boolean} */
export function shouldAutoPush(input) {
  return input.enabled && input.signedIn && input.slugSet && !input.busy;
}
