// Tier-0 unit test for the ambient auto-push gate (sync-loop T10.2) — pure,
// zero-network, zero-Obsidian, zero real timers: imports QuietDebouncer/
// shouldAutoPush through the PLUGIN's own import path (`../src/ambient.ts`,
// tsx type-strips, same trick as obsidian-plugin/test/freshness.test.mjs).
// All clock values are injected numbers (ms since some epoch) — no sleeps, no
// setTimeout, no wall-clock dependency, so this file runs in well under a
// second every time.
//
// DESKTOP TICKET 12 (2026-07-28): the implementation moved to
// ../engine/ambient.mjs, shared with the macOS shell — which now runs the
// same ambient push while the COMPUTER is on rather than while Obsidian is
// open. Everything below therefore now covers the ONE implementation both
// hosts run, and the first section asserts exactly that: the plugin's shim and
// the shared module must export the same objects, so re-copying the code back
// into the plugin (the drift this move exists to prevent) FAILS here.
// Run: npx --yes tsx obsidian-plugin/test/ambient.test.mjs
import { readFileSync } from "node:fs";
import { DEFAULT_QUIET_MS, QuietDebouncer, shouldAutoPush } from "../src/ambient.ts";
import * as shared from "../engine/ambient.mjs";

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`✗ FAIL  ${name}${detail ? "  →  " + detail : ""}`); }
};

console.log("== ambient guard unit tests (shared: cli/lib/ambient.mjs) ==");

// ── ONE implementation, two hosts ───────────────────────────────────────────
// Object identity, not behavioural equivalence: a second copy that happens to
// behave the same today is precisely the thing that drifts tomorrow. If
// src/ambient.ts ever stops being a re-export shim, these fail.
check("the plugin's QuietDebouncer IS the shared cli/lib/ambient.mjs class", QuietDebouncer === shared.QuietDebouncer);
check("the plugin's shouldAutoPush IS the shared function", shouldAutoPush === shared.shouldAutoPush);
// ⚠️ THIS ONE IS WEAKER THAN IT LOOKS, and saying so is the point: 45000 ===
// 45000 by value, so a re-inlined copy that happens to use the same literal
// passes it. It proves the two agree on the number, NOT that there is one
// number. The structural check below is what actually catches a re-inline of a
// primitive — and, unlike identity, it catches a re-inline of anything else too.
check("the quiet period agrees across both (by value)", DEFAULT_QUIET_MS === shared.DEFAULT_QUIET_MS && DEFAULT_QUIET_MS === 45_000);
{
  const shimSrc = readFileSync(new URL("../src/ambient.ts", import.meta.url), "utf8");
  const bodyless = shimSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  check(
    "src/ambient.ts is a RE-EXPORT of the shared ambient.mjs — the plugin has no implementation of its own",
    // Layout-agnostic on purpose: cli/lib/ in the monorepo, engine/ in the
    // release mirror (export-plugin-mirror.mjs rewrites the specifier) — the
    // guard is "it re-exports the SHARED module", not "it lives at one path".
    /export\s*\{[^}]*\}\s*from\s*["'][^"']*(cli\/lib|engine)\/ambient\.mjs["']/.test(bodyless),
  );
  check(
    "…and defines no class, no function and no constant — a re-inline of ANY export (including the plain number) fails here",
    !/\bclass\b/.test(bodyless) && !/\bfunction\b/.test(bodyless) && !/=\s*\d/.test(bodyless),
  );
}

const QUIET = DEFAULT_QUIET_MS; // the number main.ts and the desktop shell both use

// ── QuietDebouncer: no fire with zero events ────────────────────────────────
{
  const d = new QuietDebouncer(QUIET);
  check("never noteEvent()'d → due() is always false", d.due(0) === false && d.due(1_000_000) === false);
}

// ── QuietDebouncer: basic quiet-period math ─────────────────────────────────
{
  const d = new QuietDebouncer(QUIET);
  d.noteEvent(1_000);
  check("just under the quiet period → not due yet", d.due(1_000 + QUIET - 1) === false);
  check("exactly the quiet period → due (boundary is inclusive of the gate opening)", d.due(1_000 + QUIET) === true);
}

// ── QuietDebouncer: fires exactly once per window ───────────────────────────
{
  const d = new QuietDebouncer(QUIET);
  d.noteEvent(0);
  check("first due() at/after the quiet period → true", d.due(QUIET) === true);
  check("second due() call, same window, no new event → false", d.due(QUIET + 1) === false);
  check("third due() call, well past the window → still false (already fired)", d.due(QUIET + 999_999) === false);
}

// ── QuietDebouncer: events reset the window ─────────────────────────────────
{
  const d = new QuietDebouncer(QUIET);
  d.noteEvent(0);
  check("mid-window: not due yet", d.due(QUIET - 1) === false);
  d.noteEvent(QUIET - 1); // a fresh keystroke right before the old window would have closed
  check("a new event just before the old window closed → window restarts, not due at the old boundary", d.due(QUIET) === false);
  check("due only after a FULL quiet period from the NEW event", d.due(QUIET - 1 + QUIET) === true);
}

// ── QuietDebouncer: a burst of events keeps pushing due() out ───────────────
{
  const d = new QuietDebouncer(QUIET);
  d.noteEvent(0);
  d.noteEvent(10_000);
  d.noteEvent(20_000);
  d.noteEvent(30_000);
  check("burst of events: not due right after the last one", d.due(30_000 + 1) === false);
  check("burst of events: not due at what would have been the FIRST event's window", d.due(QUIET) === false);
  check("burst of events: due only quietMs after the LAST event in the burst", d.due(30_000 + QUIET) === true);
}

// ── QuietDebouncer: re-arm after fire ────────────────────────────────────────
{
  const d = new QuietDebouncer(QUIET);
  d.noteEvent(0);
  check("first window fires", d.due(QUIET) === true);
  check("stays false with no new event", d.due(QUIET + 5_000) === false);
  d.noteEvent(QUIET + 5_000); // a new edit after the first push
  check("re-armed: not due immediately after the new event", d.due(QUIET + 5_000 + 1) === false);
  check("re-armed: due again a full quiet period after the SECOND event", d.due(QUIET + 5_000 + QUIET) === true);
  check("re-armed window also fires exactly once", d.due(QUIET + 5_000 + QUIET + 1) === false);
}

// ── QuietDebouncer: reset() forgets all pending state ───────────────────────
{
  const d = new QuietDebouncer(QUIET);
  d.noteEvent(0);
  d.reset();
  check("reset() before due() elapses → still false at the old boundary (nothing pending)", d.due(QUIET) === false);
  d.noteEvent(100);
  check("reset() then a fresh noteEvent() behaves like a brand-new debouncer", d.due(100 + QUIET) === true);

  const d2 = new QuietDebouncer(QUIET);
  d2.noteEvent(0);
  d2.due(QUIET); // fire once
  d2.reset();
  check("reset() AFTER a fire clears the latch too (due() stays false with no new event)", d2.due(QUIET + 1) === false);
}

// ── QuietDebouncer: different instances don't share state ───────────────────
{
  const a = new QuietDebouncer(QUIET);
  const b = new QuietDebouncer(QUIET);
  a.noteEvent(0);
  check("a second, untouched debouncer instance is unaffected by the first", b.due(QUIET) === false);
}

// ── shouldAutoPush: gate matrix — ALL FOUR must hold ────────────────────────
{
  const full = { enabled: true, signedIn: true, slugSet: true, busy: false };
  check("all conditions satisfied → gate passes", shouldAutoPush(full) === true);
  check("disabled (toggle off) → never", shouldAutoPush({ ...full, enabled: false }) === false);
  check("signed out → never", shouldAutoPush({ ...full, signedIn: false }) === false);
  check("no slug configured → never", shouldAutoPush({ ...full, slugSet: false }) === false);
  check("a sync is already running (busy) → never", shouldAutoPush({ ...full, busy: true }) === false);
  check("everything wrong at once → never", shouldAutoPush({ enabled: false, signedIn: false, slugSet: false, busy: true }) === false);
  check("three of four wrong (only busy=false) → still never", shouldAutoPush({ enabled: false, signedIn: false, slugSet: false, busy: false }) === false);
}

console.log(`\n${pass}/${pass + fail} checks passed`);
if (fail) { console.error("AMBIENT GUARD TESTS FAILED"); process.exit(1); }
console.log("ambient.ts guards hold ✓");
