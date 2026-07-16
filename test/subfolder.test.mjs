// Tier-0 unit test for src/subfolder.ts (sync-loop T10.4) — pure, zero-
// network, zero-Obsidian: imports normalizeBaseFolder/toDiskPath/
// fromDiskPath straight from the .ts source (tsx type-strips, same trick as
// freshness.test.mjs/ambient.test.mjs). Covers the normalization matrix
// (slashes, dots, absolute paths, unicode), the toDisk/fromDisk round-trip,
// and escape-attempt rejection (../x, absolute, a rel that would resolve
// outside the base folder) — the "safeRel backstop, belt-and-braces beyond
// pathProblems" PLAN.md's T10.4 row calls for.
// Run: npx --yes tsx obsidian-plugin/test/subfolder.test.mjs
import { normalizeBaseFolder, toDiskPath, fromDiskPath } from "../src/subfolder.ts";

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`✗ FAIL  ${name}${detail ? "  →  " + detail : ""}`); }
};

console.log("== subfolder.ts guard unit tests ==");

// ── normalizeBaseFolder: the common/empty cases ─────────────────────────────
{
  check("empty string → root, not rejected", JSON.stringify(normalizeBaseFolder("")) === JSON.stringify({ value: "", rejected: false }));
  check("whitespace-only → root, not rejected", JSON.stringify(normalizeBaseFolder("   ")) === JSON.stringify({ value: "", rejected: false }));
  check("plain folder name → unchanged, not rejected", JSON.stringify(normalizeBaseFolder("Twins KB")) === JSON.stringify({ value: "Twins KB", rejected: false }));
  check("nested folder → unchanged, not rejected", JSON.stringify(normalizeBaseFolder("Notes/Twins KB")) === JSON.stringify({ value: "Notes/Twins KB", rejected: false }));
  check("leading/trailing whitespace trimmed", normalizeBaseFolder("  Twins KB  ").value === "Twins KB");
}

// ── normalizeBaseFolder: slash cosmetics (never rejected) ──────────────────
{
  check("single leading slash stripped (cosmetic, not an OS-absolute intent)", JSON.stringify(normalizeBaseFolder("/Twins KB")) === JSON.stringify({ value: "Twins KB", rejected: false }));
  check("single trailing slash stripped", normalizeBaseFolder("Twins KB/").value === "Twins KB");
  check("leading AND trailing slashes stripped", normalizeBaseFolder("/Twins KB/").value === "Twins KB");
  check("doubled/tripled slashes collapsed", normalizeBaseFolder("Twins///KB").value === "Twins/KB");
  check("backslashes (Windows paste) normalized to forward slashes", normalizeBaseFolder("Notes\\Twins KB").value === "Notes/Twins KB");
  check("all-slashes input → root, not rejected", JSON.stringify(normalizeBaseFolder("///")) === JSON.stringify({ value: "", rejected: false }));
}

// ── normalizeBaseFolder: rejected (unsafe) inputs → reset to "", flagged ───
{
  check("single dot segment rejected", JSON.stringify(normalizeBaseFolder("Twins KB/.")) === JSON.stringify({ value: "", rejected: true }));
  check("double-dot segment rejected (directory traversal)", JSON.stringify(normalizeBaseFolder("Twins KB/../etc")) === JSON.stringify({ value: "", rejected: true }));
  check("leading double-dot rejected", JSON.stringify(normalizeBaseFolder("../Twins KB")) === JSON.stringify({ value: "", rejected: true }));
  check("bare double-dot rejected", JSON.stringify(normalizeBaseFolder("..")) === JSON.stringify({ value: "", rejected: true }));
  check("bare single-dot rejected", JSON.stringify(normalizeBaseFolder(".")) === JSON.stringify({ value: "", rejected: true }));
  check("Windows drive letter (forward slash) rejected", normalizeBaseFolder("C:/Users/vincent").rejected === true);
  check("Windows drive letter (backslash) rejected", normalizeBaseFolder("C:\\Users\\vincent").rejected === true);
  check("UNC path rejected", normalizeBaseFolder("\\\\server\\share").rejected === true);
  check("mixed: safe prefix then a .. segment still rejects the whole thing", normalizeBaseFolder("Twins KB/notes/../../secrets").rejected === true);
}

// ── normalizeBaseFolder: unicode round-trips untouched ──────────────────────
{
  check("Chinese folder name preserved verbatim", normalizeBaseFolder("笔记/Twins KB").value === "笔记/Twins KB");
  check("emoji in folder name preserved verbatim", normalizeBaseFolder("📚 Knowledge Base").value === "📚 Knowledge Base");
  check("Chinese with slash cosmetics still stripped", normalizeBaseFolder("/笔记/AI 代理/").value === "笔记/AI 代理");
}

// ── toDiskPath / fromDiskPath: root mode (baseFolder "") is the identity ───
{
  check("toDiskPath: empty baseFolder is a no-op", toDiskPath("", "docs/alpha.md") === "docs/alpha.md");
  check("fromDiskPath: empty baseFolder is a no-op", fromDiskPath("", "docs/alpha.md") === "docs/alpha.md");
}

// ── toDiskPath / fromDiskPath: subfolder mode round-trip ────────────────────
{
  const disk = toDiskPath("Twins KB", "docs/alpha.md");
  check("toDiskPath: prepends the base folder", disk === "Twins KB/docs/alpha.md");
  check("fromDiskPath: strips it back to the exact original REL", fromDiskPath("Twins KB", disk) === "docs/alpha.md");
  check("toDiskPath: works for a nested shelved path (two segments)", toDiskPath("Twins KB", "sources/ai agents/x.md") === "Twins KB/sources/ai agents/x.md");
  check("toDiskPath: .kb state path prefixed like any other rel path", toDiskPath("Twins KB", ".kb/state.json") === "Twins KB/.kb/state.json");
  check("fromDiskPath: a path OUTSIDE the base folder maps to null", fromDiskPath("Twins KB", "Daily Notes/2026-07-10.md") === null);
  check("fromDiskPath: a path that only shares a PREFIX string (not a real subpath) maps to null", fromDiskPath("Twins KB", "Twins KB2/x.md") === null);
  check("fromDiskPath: the base folder's own root marker itself maps to null (not a file)", fromDiskPath("Twins KB", "Twins KB") === null);
}

// ── toDiskPath: escape attempts rejected outright (the "belt-and-braces" gate) ──
{
  let threw = false;
  try { toDiskPath("Twins KB", "../x"); } catch { threw = true; }
  check("toDiskPath: a leading ../ rel throws instead of silently escaping the base folder", threw);

  threw = false;
  try { toDiskPath("Twins KB", "docs/../../x"); } catch { threw = true; }
  check("toDiskPath: a buried .. segment throws", threw);

  threw = false;
  try { toDiskPath("Twins KB", "/etc/passwd"); } catch { threw = true; }
  check("toDiskPath: an absolute rel (leading /) throws", threw);

  threw = false;
  try { toDiskPath("Twins KB", "."); } catch { threw = true; }
  check("toDiskPath: a bare . rel throws", threw);

  threw = false;
  try { toDiskPath("Twins KB", "docs/alpha.md"); } catch { threw = true; }
  check("toDiskPath: an ordinary safe rel does NOT throw", !threw);
}

console.log(`\n${pass}/${pass + fail} checks passed`);
if (fail) { console.error("SUBFOLDER GUARD TESTS FAILED"); process.exit(1); }
console.log("subfolder.ts guards hold ✓");
