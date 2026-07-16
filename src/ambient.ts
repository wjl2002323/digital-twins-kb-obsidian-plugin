/**
 * Ambient auto-push (sync-loop T10.2) — the plugin's own quiet-period
 * debouncer, pure and Obsidian-free on purpose (zero imports), same
 * discipline as `freshness.ts`: unit-testable via tsx by importing this file
 * directly, without bundling `main.ts`'s Obsidian-only UI glue.
 *
 * The shape: vault events (modify/create/rename) each call `noteEvent(now)`,
 * which (re)starts a `quietMs`-long window. A cheap timer polls `due(now)`
 * every few seconds; it flips true exactly once, the first poll at or after
 * `quietMs` of silence since the last event — "push ~45s after you stop
 * typing", not "push every 45s no matter what" and not "push once and then
 * spin forever". `main.ts` pairs `due()` with `shouldAutoPush()` (below) —
 * the actual push only fires when BOTH the timer says quiet AND the gate
 * (enabled/signed-in/slug-set/not-already-busy) says go.
 */

/**
 * Tracks "has a qualifying vault event happened in the last `quietMs`?" and
 * answers, once per quiet window, "has it now gone quiet?".
 */
export class QuietDebouncer {
  private lastEventAt: number | null = null;
  private firedForWindow = false;

  constructor(private readonly quietMs: number) {}

  /** A qualifying vault event happened at `now`. (Re)starts the quiet
   *  window and re-arms `due()` — a fresh window means the previous fire
   *  (if any) is old news, there's new unpushed content to wait out. */
  noteEvent(now: number): void {
    this.lastEventAt = now;
    this.firedForWindow = false;
  }

  /** Is the quiet window over right now? True at most ONCE per window: the
   *  first call at/after `quietMs` since the last `noteEvent` returns true
   *  and arms the "already fired" latch; every call after that (until the
   *  next `noteEvent`) returns false. With zero events ever recorded
   *  (`lastEventAt` still null), always false — there is nothing to push. */
  due(now: number): boolean {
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
   *  fire a push the moment either comes back true). */
  reset(): void {
    this.lastEventAt = null;
    this.firedForWindow = false;
  }
}

/** Everything `shouldAutoPush` needs to know, gathered from wherever
 *  `main.ts` already keeps it (settings, `platform().hasCredentials()`,
 *  `this.busy`) — kept as a plain data bag so the gate itself stays a pure
 *  function with no Obsidian/plugin-instance dependency. */
export interface AutoPushGateInput {
  enabled: boolean;
  signedIn: boolean;
  slugSet: boolean;
  busy: boolean;
}

/** Should an ambient auto-push actually run right now? All four must hold —
 *  this is the single-flight + configuration gate `main.ts` checks AFTER
 *  `QuietDebouncer.due()` says the quiet period elapsed. `busy` reuses the
 *  SAME flag manual pull/push/sync already set, so an ambient push can never
 *  race a user-triggered one (or another ambient one). */
export function shouldAutoPush(input: AutoPushGateInput): boolean {
  return input.enabled && input.signedIn && input.slugSet && !input.busy;
}
