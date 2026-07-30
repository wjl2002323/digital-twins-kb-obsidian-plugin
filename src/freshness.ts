/**
 * Focus-triggered adaptive poll (sync-loop T7) — the plugin half of Vincent's
 * invariant #1 ("web-side KB changes show up in Obsidian promptly") without
 * turning the plugin into a websocket project. No supabase-js, no Realtime
 * client here — the server-side nudge (api/_lib/realtime.ts's `kb:<tenant_id>`
 * topic) is groundwork for a future listener; THIS tick's delivery mechanism
 * is a cheap manifest() re-check on window focus, debounced, layered on top
 * of the existing interval poll (which never goes away — this is belt, not
 * suspenders-replacement).
 *
 * Both functions are pure and Obsidian-free on purpose (zero imports) so they
 * can be unit-tested by importing this file directly through tsx — the same
 * trick api/_lib/zones.ts's guard test uses — without bundling main.ts's
 * Obsidian-only UI glue at all.
 */

/**
 * Should a window-focus event trigger a manifest check right now?
 *
 * - Manual mode (autoSyncMinutes === 0): never — focus-checks are a
 *   freshness feature of auto-sync, not an independent background poll a
 *   user who chose "manual only" didn't ask for.
 * - Debounced to at most once per 60s: rapid focus/blur churn (alt-tabbing)
 *   must not hammer the manifest endpoint. The interval timer already covers
 *   the "haven't touched Obsidian in a while" case; focus-checks exist for
 *   the "just switched back to Obsidian" case, which happens far more than
 *   once a minute for some users.
 */
export function shouldCheckNow(lastCheckMs: number | null, nowMs: number, autoSyncMinutes: number): boolean {
  if (!(autoSyncMinutes > 0)) return false;
  if (lastCheckMs != null && nowMs - lastCheckMs < 60_000) return false;
  return true;
}

/**
 * Does the manifest say the cloud has pages our local journal hasn't seen
 * yet? Pure comparison so the wiring in main.ts stays a one-liner and this
 * exact "is there anything new" logic — the same question core.mjs's
 * reconcile() answers via a full pull — is independently testable here.
 */
export function hasFreshData(maxSeq: number | undefined | null, cursor: number | undefined | null): boolean {
  return typeof maxSeq === "number" && maxSeq > (cursor ?? 0);
}
