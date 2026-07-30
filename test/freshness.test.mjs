// Tier-0 unit test for src/freshness.ts (sync-loop T7) — pure, zero-network,
// zero-Obsidian: imports shouldCheckNow/hasFreshData straight from the .ts
// source (tsx type-strips, same trick as cli/test/zones-guards.test.mjs and
// scripts/smoke-claude-md.mjs's LOCAL half). This is the decision logic
// main.ts's onWindowFocus() wires up; the DOM event registration itself is
// UI glue and, like the rest of main.ts (see sync-loop/LOG.md tick-7 concern
// #2), is accepted uncovered here — exercised only by build + manual check.
// Run: npx --yes tsx obsidian-plugin/test/freshness.test.mjs
import { shouldCheckNow, hasFreshData } from "../src/freshness.ts";

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`✗ FAIL  ${name}${detail ? "  →  " + detail : ""}`); }
};

console.log("== freshness.ts guard unit tests ==");

// ── shouldCheckNow: manual mode (autoSyncMinutes === 0) never checks ───────
{
  check("manual mode: never checks even with no prior check", shouldCheckNow(null, 1_000_000, 0) === false);
  check("manual mode: never checks even long after a prior check", shouldCheckNow(0, 1_000_000_000, 0) === false);
  check("negative/garbage autoSyncMinutes treated as off", shouldCheckNow(null, 1_000_000, -5) === false);
}

// ── shouldCheckNow: first-ever check (lastCheckMs null) always fires ───────
{
  check("auto-sync on + never checked before → check now", shouldCheckNow(null, 0, 5) === true);
  check("auto-sync on + never checked before, any clock value → check now", shouldCheckNow(null, 999_999, 15) === true);
}

// ── shouldCheckNow: 60s debounce window ─────────────────────────────────────
{
  const last = 100_000;
  check("just under 60s since last check → debounced (no check)", shouldCheckNow(last, last + 59_999, 5) === false);
  check("exactly 60s since last check → check now (boundary is inclusive of the gate opening)", shouldCheckNow(last, last + 60_000, 5) === true);
  check("well past 60s since last check → check now", shouldCheckNow(last, last + 120_000, 5) === true);
  check("0ms since last check (double-fired focus event) → debounced", shouldCheckNow(last, last, 5) === false);
}

// ── hasFreshData: manifest.max_seq vs journal cursor ────────────────────────
{
  check("server ahead of journal → fresh data", hasFreshData(42, 10) === true);
  check("journal caught up to server → no fresh data", hasFreshData(10, 10) === false);
  check("journal somehow ahead of server (shouldn't happen, must not crash) → no fresh data", hasFreshData(5, 10) === false);
  check("no local journal yet (cursor undefined) → any positive max_seq is fresh", hasFreshData(1, undefined) === true);
  check("no local journal yet (cursor null) → any positive max_seq is fresh", hasFreshData(1, null) === true);
  check("brand-new twin, nothing synced anywhere → not fresh", hasFreshData(0, undefined) === false);
  check("max_seq missing/undefined (manifest shape surprise) → never crash, reads as not fresh", hasFreshData(undefined, 10) === false);
  check("max_seq null → never crash, reads as not fresh", hasFreshData(null, 10) === false);
}

console.log(`\n${pass}/${pass + fail} checks passed`);
if (fail) { console.error("FRESHNESS GUARD TESTS FAILED"); process.exit(1); }
console.log("freshness.ts guards hold ✓");
