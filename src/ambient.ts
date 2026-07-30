/**
 * Ambient auto-push (sync-loop T10.2) — RE-EXPORT SHIM, not an implementation.
 *
 * The debouncer and the four-condition gate used to live here. As of desktop
 * ticket 12 (2026-07-28) they live in `../engine/ambient.mjs`, the shared
 * engine this plugin already imports its whole sync core from
 * (`core.mjs` / `push-core.mjs` / `ignore.mjs` / `bak.mjs`).
 *
 * WHY: the macOS desktop shell now runs the SAME ambient auto-push while the
 * computer is on, rather than only while Obsidian is open. Two hosts deciding
 * "is it safe to push right now?" from two copies of the same 70 lines is the
 * exact way they drift — one grows a fifth condition, the other doesn't, and
 * nothing fails until two pushes race on one folder. One implementation, two
 * importers.
 *
 * This file stays so `main.ts` and `test/ambient.test.mjs` keep importing the
 * specifier they always did — and so the plugin's OWN import path is what the
 * unit test exercises. `test/ambient.test.mjs` additionally asserts that what
 * this file re-exports is object-IDENTICAL to what the shared module exports,
 * which is what would fail if someone ever pasted the implementation back in.
 */
export { DEFAULT_QUIET_MS, QuietDebouncer, shouldAutoPush } from "../engine/ambient.mjs";
