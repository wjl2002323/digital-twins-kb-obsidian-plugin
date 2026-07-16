#!/usr/bin/env node
// v0.4-v3 smoke: the Obsidian plugin's ObsidianPlatform adapter, driven through
// the SHARED reconcile/push/doctor cores against the DEPLOYED app — with a
// mock vault. This is the closest we get to "in Obsidian" without Electron:
// app.vault.adapter is backed by node fs over a temp dir, vault.getFiles()
// mimics Obsidian (hides dotfiles), secretStorage is in-memory, requestUrl
// wraps fetch. It proves the adapter materializes pages, hashes via
// crypto.subtle to match the server sha, learns deletions (tombstone → bak),
// recovers via resync (pull direction) — AND (sync-loop T5) pushes local-new
// and local-modified files up, surfaces conflicts without touching local
// state, skips system-zone files, and (doctor, T6) detects + restores local
// drift in server-owned files while leaving content-zone edits alone — the
// same guarantees the CLI smoke proves for the Node adapter, now exercised
// through readFile()/pushBatch() (T5's two new Platform-contract methods).
// v0.6 (SYNC-CONTRACT DECIDE-4): pushed .md bodies below carry a
// `visibility:` frontmatter key — the shared engine now SKIPS content .md
// files without one by default (the server write doors fail open to
// guest/public); a dedicated section proves the default skip end-to-end
// (file never reaches the wire) and the explicit allowMissingVisibility
// opt-out (file lands, server applies its fail-open guest default).
// A SECOND mock vault + platform (baseFolder: "Twins KB") near the end
// proves subfolder mode (T10.4): scan/push/pull all stay scoped to the
// prefix, a vault-root decoy is invisible, and server-identity paths in the
// raw push request body stay prefix-free.
// Usage: node test/smoke-plugin.mjs [app-url]

import { randomBytes, createHash } from "node:crypto";
import esbuild from "esbuild";
import {
  mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync,
  statSync, readdirSync, unlinkSync, renameSync, rmdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, "..");
const codeDir = join(pluginDir, "..");
if (existsSync(join(codeDir, ".env"))) {
  for (const line of readFileSync(join(codeDir, ".env"), "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
}
const APP = process.argv[2] ?? "https://digital-twins-kb.vercel.app";
const BASE = process.env.SUPABASE_URL, ANON = process.env.SUPABASE_ANON_KEY, SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!BASE || !ANON || !SERVICE) { console.error("missing SUPABASE_* env"); process.exit(2); }

const DOMAIN = "plugin-smoke.twins.test";
const EMAIL = `owner@${DOMAIN}`;
const PASSWORD = randomBytes(18).toString("base64url");
const SLUG = "qa-plugin-a";
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

async function http(url, { method = "GET", key, token, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(key ? { apikey: key } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text(); let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}
const svc = (p, o = {}) => http(`${BASE}${p}`, { ...o, key: SERVICE, token: SERVICE });
const api = (p, token, o = {}) => http(`${APP}${p}`, { token, ...o });
async function cleanup() {
  const list = await svc(`/auth/v1/admin/users?per_page=1000`);
  for (const u of list.data?.users ?? []) if (u.email?.endsWith(`@${DOMAIN}`)) await svc(`/auth/v1/admin/users/${u.id}`, { method: "DELETE" });
  await svc(`/rest/v1/tenants?slug=eq.${SLUG}`, { method: "DELETE" });
}
const upload = (token, files) => api(`/api/pages/upload`, token, { method: "POST", body: { slug: SLUG, mode: "commit", files } });
// T9.1: set/clear the virtual shelf of one sources/ page (ADR-K02, owner-only).
const shelfSet = (token, path, shelf) => api(`/api/pages/shelf`, token, { method: "POST", body: { slug: SLUG, path, shelf } });

// ---------- mock Obsidian surface over a temp vault dir ----------
function mockApp(root) {
  const abs = (p) => join(root, p);
  const adapter = {
    async exists(p) { return existsSync(abs(p)); },
    async read(p) { return readFileSync(abs(p), "utf8"); },
    async write(p, data) { mkdirSync(dirname(abs(p)), { recursive: true }); writeFileSync(abs(p), data); },
    async remove(p) { try { unlinkSync(abs(p)); } catch { /* gone */ } },
    async mkdir(p) { mkdirSync(abs(p), { recursive: true }); },
    async stat(p) { try { const s = statSync(abs(p)); return { type: s.isDirectory() ? "folder" : "file", ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size }; } catch { return null; } },
    // T9.1: rename/rmdir/list — the placement adapter's move/move-conflict
    // + empty-dir cleanup exercise these for the first time in this smoke.
    async rename(p, newP) { mkdirSync(dirname(abs(newP)), { recursive: true }); renameSync(abs(p), abs(newP)); },
    async rmdir(p, recursive) { if (recursive) rmSync(abs(p), { recursive: true, force: true }); else rmdirSync(abs(p)); },
    async list(p) {
      const files = [], folders = [];
      for (const e of readdirSync(abs(p), { withFileTypes: true })) {
        (e.isDirectory() ? folders : files).push(`${p}/${e.name}`);
      }
      return { files, folders };
    },
  };
  // mimic Obsidian: getFiles() returns visible (non-dot) files with stat
  const walk = (dir, out) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue; // Obsidian hides dotfiles/dotfolders
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full, out);
      else if (e.isFile()) { const s = statSync(full); out.push({ path: relative(root, full).split("\\").join("/"), stat: { ctime: s.ctimeMs, mtime: s.mtimeMs, size: s.size } }); }
    }
    return out;
  };
  const secrets = new Map();
  return {
    vault: { adapter, getFiles: () => walk(root, []) },
    secretStorage: { getSecret: (id) => secrets.get(id) ?? null, setSecret: (id, v) => (v ? secrets.set(id, v) : secrets.delete(id)), listSecrets: () => [...secrets.keys()] },
  };
}
async function mockRequestUrl({ url, method = "GET", headers = {}, body, contentType, throw: thr = true }) {
  const res = await fetch(url, { method, headers: { ...headers, ...(contentType ? { "content-type": contentType } : {}) }, body });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (thr && res.status >= 400) throw new Error(`requestUrl ${res.status}`);
  return { status: res.status, headers: {}, text, json, arrayBuffer: new TextEncoder().encode(text).buffer };
}

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok }); console.log(`${ok ? "  PASS" : "✗ FAIL"}  ${name}${ok ? "" : `  →  ${detail}`}`); };

// ---------- build the adapter + core for Node import ----------
const tmp = mkdtempSync(join(tmpdir(), "kb-plugin-smoke-"));
const vault = join(tmp, "vault"); mkdirSync(vault, { recursive: true });
const platMjs = join(tmp, "platform.mjs");
await esbuild.build({
  entryPoints: [join(pluginDir, "src", "platform.ts")],
  outfile: platMjs, bundle: true, format: "esm", platform: "node", target: "es2021",
  external: ["obsidian"], logLevel: "silent",
});
const { ObsidianPlatform, classifyRefreshFailure } = await import(pathToFileURL(platMjs));
const { reconcile } = await import(pathToFileURL(join(codeDir, "cli", "lib", "core.mjs")));
const { push } = await import(pathToFileURL(join(codeDir, "cli", "lib", "push-core.mjs")));
const { doctor } = await import(pathToFileURL(join(codeDir, "cli", "lib", "doctor-core.mjs")));
// sync-loop T10.3 — pure, zero-dep, imported straight (no esbuild needed).
const { parseBakListing, planRestore } = await import(pathToFileURL(join(codeDir, "cli", "lib", "bak.mjs")));

const vfile = (rel) => join(vault, ...rel.split("/"));
const read = (rel) => readFileSync(vfile(rel), "utf8");
const journal = () => JSON.parse(readFileSync(join(vault, ".kb", "state.json"), "utf8"));
const bakFileList = () => { const d = join(vault, ".kb", "bak"); const f = []; const w = (x) => { for (const e of readdirSync(x, { withFileTypes: true })) { const p = join(x, e.name); e.isDirectory() ? w(p) : f.push(p); } }; try { w(d); } catch { /* none */ } return f; };
const bakHas = (needle) => bakFileList().some((p) => p.includes(needle));
// exact-content match (sync-loop T6 doctor smoke) — proves the STASHED bytes
// are the corrupted local copy, not just that *some* bak file exists.
const bakContains = (needle, content) => bakFileList().some((p) => p.includes(needle) && readFileSync(p, "utf8") === content);

console.log(`== Obsidian plugin adapter smoke against ${APP} ==`);
await cleanup();
await svc(`/auth/v1/admin/users`, { method: "POST", body: { email: EMAIL, password: PASSWORD, email_confirm: true } });
const token = (await http(`${BASE}/auth/v1/token?grant_type=password`, { method: "POST", key: ANON, body: { email: EMAIL, password: PASSWORD } })).data.access_token;
let r = await api(`/api/twins/create`, token, { method: "POST", body: { slug: SLUG, name: "QA Plugin" } });
check("seed: twin created", r.status === 201, JSON.stringify(r.data));

// direct service-role reads of the live cloud row (sync-loop T5 push smoke —
// same pattern as scripts/smoke-cli-push.mjs's pageAt()) — verifies a push
// actually landed the CLIENT'S bytes, not just that the client thinks it did.
const tenantRow = await svc(`/rest/v1/tenants?slug=eq.${SLUG}&select=id`);
const tenantId = tenantRow.data?.[0]?.id;
const pageAt = async (path) => {
  const q = await svc(`/rest/v1/pages?tenant_id=eq.${tenantId}&path=eq.${encodeURIComponent(path)}&select=path,body,file_sha,deleted,visibility`);
  return Array.isArray(q.data) ? q.data[0] : undefined;
};
// T9.2: web-side shelf verification — direct service-role read of frontmatter
// (the ONLY place the shelf value lives — see api/pages/shelf.ts).
const frontmatterAt = async (path) => {
  const q = await svc(`/rest/v1/pages?tenant_id=eq.${tenantId}&path=eq.${encodeURIComponent(path)}&select=frontmatter`);
  return Array.isArray(q.data) ? q.data[0]?.frontmatter : undefined;
};

const bodyA = "# Plugin Alpha\n\nquantumplugin alpha, guest visible.";
const bodyB = "---\nvisibility: owner\n---\n# Plugin Bravo\n\nowner-only secretplugin notes.";
r = await upload(token, [{ path: "docs/alpha.md", body: bodyA }, { path: "docs/bravo.md", body: bodyB }]);
check("seed: 2 pages uploaded", r.status === 200 && r.data?.written === 2, JSON.stringify(r.data).slice(0, 140));

const deps = { app: mockApp(vault), requestUrl: mockRequestUrl, requireApiVersion: () => true };
const platform = new ObsidianPlatform(deps, { server: APP, slug: SLUG });

// login → token in (mock) secretStorage, not in the vault
await platform.login(EMAIL, PASSWORD);
check("login stores refresh token in secretStorage (off-vault)", deps.app.secretStorage.listSecrets().length === 1 && !existsSync(join(vault, ".kb")), "");
check("hasCredentials() true after login", platform.hasCredentials() === true, "");

// ============================================================
// sync-loop T10.1 — settings-tab onboarding: platform.listTwins() (GET
// /api/sync/twins), the method the settings dropdown fetches from to let the
// user pick a twin instead of typing a slug. Reuses the SAME signed-in
// session established above — no extra Supabase auth mint (budget discipline).
// Pre-deploy honest-SKIP (mirrors scripts/smoke-sync.mjs's pattern): a plain
// status probe first, since `platform.listTwins()` itself THROWS on a 404
// (apiGet's status>=400 contract) — letting that throw reach here uncaught
// would abort the entire suite, not just this one check.
// ============================================================
const twinsProbe = await api(`/api/sync/twins`, token);
if (twinsProbe.status === 404) {
  console.log("  SKIP  listTwins(): the seeded twin appears with the right tier (owner)  (pre-deploy — GET /api/sync/twins not live yet, re-run after shipping)");
} else {
  await platform.getToken();
  const twins = await platform.listTwins();
  check(
    "listTwins(): the seeded twin appears with the right tier (owner)",
    twins.some((t) => t.slug === SLUG && t.tier === "owner" && t.name === "QA Plugin"),
    JSON.stringify(twins),
  );
}

// first pull
r = await reconcile(platform, {});
check("first pull materializes alpha with exact bytes", read("docs/alpha.md") === bodyA, "");
check("first pull materializes owner-only bravo", read("docs/bravo.md") === bodyB, "");
check("crypto.subtle fingerprint matches server sha in journal", journal().pages["docs/alpha.md"]?.sha === sha256(bodyA), JSON.stringify(journal().pages["docs/alpha.md"]));
check("journal cursor advanced", journal().cursor > 0, `cursor ${journal().cursor}`);

// idempotent no-op
r = await reconcile(platform, {});
check("second pull is a no-op (0 changes)", r.counts.created === 0 && r.counts.updated === 0 && r.counts.deleted === 0, JSON.stringify(r.counts));

// cloud edit + delete → update + tombstone→bak
const bodyA2 = "# Plugin Alpha v2\n\nquantumplugin reborn.";
await upload(token, [{ path: "docs/alpha.md", body: bodyA2 }]);
await api(`/api/pages/manage`, token, { method: "POST", body: { slug: SLUG, action: "delete", paths: ["docs/bravo.md"] } });
r = await reconcile(platform, {});
check("pull applies cloud edit", read("docs/alpha.md") === bodyA2, "");
check("pull removes cloud-deleted file", !existsSync(vfile("docs/bravo.md")), "still there");
check("deleted file stashed to .kb/bak/ first", bakHas("bravo"), "");

// local edit → conflict, cloud wins, local saved to bak
writeFileSync(vfile("docs/alpha.md"), "# LOCAL EDIT\n\nshould be backed up");
const bodyA3 = "# Plugin Alpha v3\n\nthird from cloud.";
await upload(token, [{ path: "docs/alpha.md", body: bodyA3 }]);
r = await reconcile(platform, {});
check("conflict: cloud version wins on disk", read("docs/alpha.md") === bodyA3, "");
check("conflict: local edit preserved in .kb/bak/", bakHas("alpha"), "");

// journal loss → resync converges
unlinkSync(join(vault, ".kb", "state.json"));
r = await reconcile(platform, { resync: true });
check("resync after journal loss keeps cloud bytes", read("docs/alpha.md") === bodyA3, "");
check("resync rebuilt the journal", existsSync(join(vault, ".kb", "state.json")) && journal().cursor > 0, "");

// ============================================================
// sync-loop T5 — push (readFile()/pushBatch(), the new Platform contract
// methods), driven through the SAME shared push-core.mjs the CLI uses,
// exercised here against the REAL deployed push endpoint.
// ============================================================

// ---------- push: a brand-new local file ----------
// DECIDE-4: every body this smoke pushes through the CLIENT engine carries a
// `visibility:` frontmatter key (like every real vault file) — the shared
// engine skips content .md files without one by default; the dedicated
// DECIDE-4 section below covers the skip + opt-out paths explicitly.
const pushNewBody = "---\nvisibility: guest\n---\n# Push New\n\na file that only ever existed locally.";
writeFileSync(vfile("docs/push-new.md"), pushNewBody);
let pr = await push(platform, {});
check("push: new file reported as created", pr.counts.created === 1, JSON.stringify(pr.counts));
let row = await pageAt("docs/push-new.md");
check("push: new file landed in the cloud with matching bytes+sha", row?.body === pushNewBody && row?.file_sha === sha256(pushNewBody), JSON.stringify(row));
check("push: journal truthed-up (sha+seq) for the pushed file", journal().pages["docs/push-new.md"]?.sha === sha256(pushNewBody) && Number(journal().pages["docs/push-new.md"]?.seq) > 0, JSON.stringify(journal().pages["docs/push-new.md"]));

// ---------- push dry-run: nothing persisted ----------
const pushDryBody = "---\nvisibility: guest\n---\n# Push Dry\n\nshould never actually land.";
writeFileSync(vfile("docs/push-dry.md"), pushDryBody);
pr = await push(platform, { dryRun: true });
check("push --dry-run: reports what it would do (still counts as created)", pr.counts.created === 1 && pr.applied === false, JSON.stringify(pr.counts));
check("push --dry-run: nothing written server-side", (await pageAt("docs/push-dry.md")) === undefined, "");
check("push --dry-run: journal untouched (no entry minted)", !journal().pages["docs/push-dry.md"], "");
unlinkSync(vfile("docs/push-dry.md")); // clean up so it doesn't pollute later counts

// ---------- push again with no local changes: clean no-op ----------
pr = await push(platform, {});
check("push: clean no-op (0 created/updated)", pr.counts.created === 0 && pr.counts.updated === 0, JSON.stringify(pr.counts));

// ---------- modify local → push → cloud updated ----------
const pushNewBodyV2 = "---\nvisibility: guest\n---\n# Push New v2\n\nedited locally, then pushed.";
writeFileSync(vfile("docs/push-new.md"), pushNewBodyV2);
pr = await push(platform, {});
check("push: modified file reported as updated", pr.counts.updated === 1, JSON.stringify(pr.counts));
row = await pageAt("docs/push-new.md");
check("push: cloud body reflects the local edit", row?.body === pushNewBodyV2 && row?.file_sha === sha256(pushNewBodyV2), JSON.stringify(row));

// ---------- conflict: cloud AND local both change since last sync ----------
const pushConflictV1 = "---\nvisibility: guest\n---\n# Push Conflict\n\noriginal.";
writeFileSync(vfile("docs/push-conflict.md"), pushConflictV1);
pr = await push(platform, {});
check("conflict setup: base file pushed", pr.counts.created === 1, JSON.stringify(pr.counts));
const pushConflictCloudV2 = "# Push Conflict\n\nedited on the CLOUD side.";
r = await upload(token, [{ path: "docs/push-conflict.md", body: pushConflictCloudV2 }]);
check("conflict setup: cloud edited out from under the local journal", r.status === 200, JSON.stringify(r.data).slice(0, 160));
const pushConflictLocalV2 = "---\nvisibility: guest\n---\n# Push Conflict\n\nedited LOCALLY, never pulled the cloud change first.";
writeFileSync(vfile("docs/push-conflict.md"), pushConflictLocalV2);
const journalBeforeConflict = journal().pages["docs/push-conflict.md"];
pr = await push(platform, {});
check("conflict: push reports it", pr.counts.conflict === 1, JSON.stringify(pr.counts));
check("conflict: local file left untouched (still the local edit)", read("docs/push-conflict.md") === pushConflictLocalV2, "");
check("conflict: cloud left untouched (still the cloud edit, local never sent)", (await pageAt("docs/push-conflict.md"))?.body === pushConflictCloudV2, "");
check("conflict: journal entry untouched (not corrupted, not silently advanced)", JSON.stringify(journal().pages["docs/push-conflict.md"]) === JSON.stringify(journalBeforeConflict), "");

r = await reconcile(platform, {});
check("conflict resolution: pull lands the cloud version", read("docs/push-conflict.md") === pushConflictCloudV2, "");
check("conflict resolution: local edit was stashed to .kb/bak/ first", bakContains("push-conflict", pushConflictLocalV2), "");

const afterConflictBody = "---\nvisibility: guest\n---\n# After Conflict\n\npush still works for something else.";
writeFileSync(vfile("docs/after-conflict.md"), afterConflictBody);
pr = await push(platform, {});
check("push still works after a conflict episode", pr.counts.created === 1, JSON.stringify(pr.counts));
check("push still works: new file actually landed", (await pageAt("docs/after-conflict.md"))?.body === afterConflictBody, "");

// ---------- zone skip: a derived (system-zone) file is never sent ----------
const claudeMdBefore = await pageAt("CLAUDE.md");
writeFileSync(vfile("CLAUDE.md"), read("CLAUDE.md") + "\n\nhijacked by a local edit.\n");
pr = await push(platform, {});
check("zone skip: push reports CLAUDE.md as a skipped system file", pr.skippedZone.some((s) => s.path === "CLAUDE.md" && s.zone === "derived"), JSON.stringify(pr.skippedZone));
check("zone skip: cloud CLAUDE.md is untouched", (await pageAt("CLAUDE.md"))?.file_sha === claudeMdBefore?.file_sha, "");

// ============================================================
// v0.6 — SYNC-CONTRACT DECIDE-4 (approved 2026-07-16): refuse-push on
// missing `visibility:` frontmatter. The server write doors fail OPEN — a
// .md without the key defaults to guest (= publicly visible) — so the
// shared engine skips such files from the push by default, per-file
// reported in `skippedVisibility`; `allowMissingVisibility` is the
// explicit opt-out. Pure decision-table coverage lives in
// cli/test/push-visibility.test.mjs; THIS section proves the end-to-end
// default against the real deployed endpoint: the file never reaches the
// wire, and the opt-out consents to exactly the server's fail-open guest.
// ============================================================
const noVisBody = "# No Visibility\n\nno frontmatter at all — must not be pushed by default.";
writeFileSync(vfile("docs/no-visibility.md"), noVisBody);
pr = await push(platform, {});
check("DECIDE-4: .md without visibility frontmatter is skipped, per-file", pr.skippedVisibility?.some((s) => s.path === "docs/no-visibility.md"), JSON.stringify(pr.skippedVisibility));
check("DECIDE-4: the skip reason names the fix", pr.skippedVisibility?.every((s) => s.reason.includes("visibility: owner|guest")), JSON.stringify(pr.skippedVisibility));
check("DECIDE-4: not counted as created", pr.counts.created === 0, JSON.stringify(pr.counts));
check("DECIDE-4: nothing ever landed server-side", (await pageAt("docs/no-visibility.md")) === undefined, "");
check("DECIDE-4: no journal entry minted for the skipped file", !journal().pages["docs/no-visibility.md"], "");

pr = await push(platform, { allowMissingVisibility: true });
check("DECIDE-4 opt-out: allowMissingVisibility pushes the file", pr.counts.created === 1 && pr.skippedVisibility?.length === 0, JSON.stringify({ counts: pr.counts, skipped: pr.skippedVisibility }));
row = await pageAt("docs/no-visibility.md");
check("DECIDE-4 opt-out: the server applied its fail-open guest default (what the opt-out consents to)", row?.body === noVisBody && row?.visibility === "guest", JSON.stringify(row));

// ============================================================
// sync-loop T6 — doctor ("Check integrity"): zero new Platform-contract
// methods (doctor-core.mjs's own docstring), reuses pullSince/scan/
// fingerprint/apply exactly as reconcile() already does.
// ============================================================

// ---------- refresh to a KNOWN-synced baseline before drift-testing -------
// Two reasons a plain `reconcile(platform, {})` will NOT do here — both
// need the FULL-mode `resync: true` core.mjs uses for "Resync": (1) an
// ordinary pull is INCREMENTAL once the journal has a cursor (core.mjs:
// `full = resync || state.cursor === 0 || …`) — it only re-fetches rows
// with seq > cursor, and CLAUDE.md's server row hasn't changed (only
// `_index.md` gets A1-regenerated by the pushes above), so an incremental
// pull would never even LOOK at CLAUDE.md and couldn't heal the local
// corruption from the zone-skip test. (2) several of those pushes landed
// NEW guest-visibility pages, each tripping push.ts's amendment A1
// (rebuilds `_index.md` server-side, inline, per request) — so the local
// `_index.md` (last materialized back at "resync") is now genuinely STALE,
// not drifted (doctor correctly treats staleness as a pull concern, not
// drift — see doctor-core.mjs's docstring). A full resync resolves both:
// the CLAUDE.md conflict (stash to .kb/bak/, cloud wins) AND the
// `_index.md` staleness (plain overwrite) — making the "before" bytes
// captured next BOTH the local AND the server truth, so `doctor --fix`'s
// restored bytes are guaranteed to match them (no further push happens
// past this point in the script).
r = await reconcile(platform, { resync: true });
check("refresh resync resolves the zone-skip CLAUDE.md conflict (cloud wins)", read("CLAUDE.md") === claudeMdBefore.body, "");

let dr = await doctor(platform, {});
check("doctor on a freshly-synced folder: reports 0 drifted", dr.drifted.length === 0, JSON.stringify(dr.drifted));

// ---------- corrupt two derived files locally ----------
const claudeBefore = read("CLAUDE.md");
const indexBefore = read("_index.md");
writeFileSync(vfile("CLAUDE.md"), claudeBefore + "\n\nhijacked by a SECOND local edit (doctor test).\n");
writeFileSync(vfile("_index.md"), indexBefore + "\n\nhijacked too.\n");
const claudeCorrupted = read("CLAUDE.md");
const indexCorrupted = read("_index.md");

dr = await doctor(platform, {});
check("doctor after corruption: lists both drifted files", dr.drifted.length === 2, JSON.stringify(dr.drifted.map((e) => e.path)));
check("doctor after corruption: CLAUDE.md is drifted", dr.drifted.some((e) => e.path === "CLAUDE.md"), "");
check("doctor after corruption: _index.md is drifted", dr.drifted.some((e) => e.path === "_index.md"), "");
check("doctor without --fix: files UNTOUCHED on disk (report-only)", read("CLAUDE.md") === claudeCorrupted && read("_index.md") === indexCorrupted, "");

// ---------- doctor --fix ----------
dr = await doctor(platform, { fix: true });
check("doctor --fix: reports fixed:true and restored:2", dr.fixed === true && dr.counts.restored === 2, JSON.stringify(dr.counts));
check("doctor --fix: CLAUDE.md restored to server bytes", read("CLAUDE.md") === claudeBefore, "");
check("doctor --fix: _index.md restored to server bytes", read("_index.md") === indexBefore, "");
check("doctor --fix: the corrupted CLAUDE.md is stashed in .kb/bak/", bakContains("CLAUDE", claudeCorrupted), "");
check("doctor --fix: the corrupted _index.md is stashed in .kb/bak/", bakContains("_index", indexCorrupted), "");

// ---------- doctor again: clean ----------
dr = await doctor(platform, {});
check("doctor after --fix: clean again (0 drifted)", dr.drifted.length === 0, JSON.stringify(dr.drifted));

// ---------- content-zone edit is NEVER flagged by doctor ----------
// docs/push-new.md is a genuine, journal-tracked, real local edit — exactly
// the shape of entry doctor's plan.mjs reuse WOULD classify as
// overwrite-conflict — but it's zone=content (that's what `push` is for),
// so doctor must leave it alone even though the divergence is real.
const contentEditBody = pushNewBodyV2 + "\n\nan intentional local edit, not drift.";
writeFileSync(vfile("docs/push-new.md"), contentEditBody);
dr = await doctor(platform, {});
check("doctor: content-zone edit does not count as drift", dr.drifted.length === 0, JSON.stringify(dr.drifted.map((e) => e.path)));
check("doctor: content-zone file itself is untouched", read("docs/push-new.md") === contentEditBody, "");

// ============================================================
// sync-loop T9.1 — placement adapter: materialize move/move-conflict +
// push reverse-mapping. `core.mjs` reconcile now ALWAYS passes
// `placement: true` to buildPlan (the T9.1 gate flip) — every pull below is
// placement-aware with no extra opt-in.
// ============================================================

// clean baseline: the doctor block above deliberately left docs/push-new.md
// with an un-pushed content-zone edit (that dangling diff was itself the
// point of that test) — sweep it clean so the push counts below are
// isolated to what THIS section pushes, not incidental prior state.
await push(platform, {});

const shelfDemoBody = "# Shelf Demo\n\nlives virtually under sources/, shelved.";
r = await upload(token, [{ path: "sources/shelf-demo.md", body: shelfDemoBody }]);
check("T9.1 seed: shelf-demo page uploaded", r.status === 200 && r.data?.written === 1, JSON.stringify(r.data));

// shelf set BEFORE this page has ever been pulled — its seq (from the
// upload's INSERT) is still > the journal cursor, so a plain INCREMENTAL
// pull sees the row for the first time and materializes it straight at the
// shelved location; nothing ever touches the physical path.
r = await shelfSet(token, "sources/shelf-demo.md", "ai agents");
check("T9.1 seed: shelf set on shelf-demo (ai agents)", r.status === 200, JSON.stringify(r.data));

r = await reconcile(platform, {});
check("placement: shelved row materializes DIRECTLY at the virtual path", read("sources/ai agents/shelf-demo.md") === shelfDemoBody, "");
check("placement: nothing ever lands at the physical path", !existsSync(vfile("sources/shelf-demo.md")), "");
check("placement: journal.localPath records the shelved location", journal().pages["sources/shelf-demo.md"]?.localPath === "sources/ai agents/shelf-demo.md", JSON.stringify(journal().pages["sources/shelf-demo.md"]));

// A shelf CHANGE on an already-pulled page is a frontmatter-only DB write —
// `pages_sync_touch` (supabase/migrations/20260612100008_sync_foundation.sql)
// deliberately does NOT bump `seq` for frontmatter changes (only file_sha/
// deleted/path/visibility do — "frontmatter card stamps must NOT advance
// it"), so a plain incremental pull would never see this; only a FULL
// listing re-examines every row's current frontmatter regardless of seq.
// The only user-facing lever for that is `kb resync` — which is a recovery
// mode that deliberately DISTRUSTS the journal (`journal = {}`), not just a
// "full pull." That has a real, documented consequence here: with no
// journal, the placement 3-tier local lookup (journal localPath → desired →
// physical path) collapses to just {physical path, NEW desired path} — it
// has no way to learn that the content is actually sitting at some THIRD,
// now-stale shelf location from a PRIOR pull. So a resync that discovers a
// second shelf change writes FRESH content at the new location (a "create",
// not a "move") and — consistent with resync's system-wide "never delete
// local content" invariant (see the state-binding smoke: "old twin's files
// reported as untracked, kept") — leaves the stale shelved copy behind as
// an ordinary untracked local file, not silently lost. (A plain `kb pull`
// mid-stream, where the journal is NOT wiped, does NOT have this gap — see
// the FIRST placement scenario above and cli/test/materialize.test.mjs's
// unit coverage of the `move` action itself.)
r = await shelfSet(token, "sources/shelf-demo.md", "research");
check("T9.1: shelf changed (ai agents → research)", r.status === 200, JSON.stringify(r.data));
r = await reconcile(platform, { resync: true });
check("placement: shelf change materializes fresh content at the new location", read("sources/research/shelf-demo.md") === shelfDemoBody, "");
check("placement: resync's journal-wipe orphans (not deletes) the prior shelf copy — still present on disk", read("sources/ai agents/shelf-demo.md") === shelfDemoBody, "");
check("placement: the orphaned copy is reported untracked, not silently absorbed", r.plan.untracked.includes("sources/ai agents/shelf-demo.md"), JSON.stringify(r.plan.untracked));
check("placement: journal.localPath points at the new shelf", journal().pages["sources/shelf-demo.md"]?.localPath === "sources/research/shelf-demo.md", JSON.stringify(journal().pages["sources/shelf-demo.md"]));
rmSync(vfile("sources/ai agents/shelf-demo.md")); // clean up the orphan so it doesn't pollute the push assertions below

// tombstone deletes AT the placed (shelved) location, not the physical path
// — deleting bumps seq (`deleted` is a tracked identity field), so a plain
// incremental pull sees it.
await api(`/api/pages/manage`, token, { method: "POST", body: { slug: SLUG, action: "delete", paths: ["sources/shelf-demo.md"] } });
r = await reconcile(platform, {});
check("placement: tombstone removes the file at its shelved location", !existsSync(vfile("sources/research/shelf-demo.md")), "");
check("placement: tombstone stashed the shelved file to .kb/bak/ first", bakContains("shelf-demo", shelfDemoBody), "");
check("placement: journal entry for the deleted page is gone", !journal().pages["sources/shelf-demo.md"], "");

// ---------- push of an EDITED shelved file: server path, not the shelf path ----------
const pushShelfBodyV1 = "# Push Shelf\n\noriginal, pre-shelf.";
r = await upload(token, [{ path: "sources/push-shelf.md", body: pushShelfBodyV1 }]);
check("T9.1 push seed: push-shelf page uploaded", r.status === 200 && r.data?.written === 1, JSON.stringify(r.data));
r = await shelfSet(token, "sources/push-shelf.md", "ai agents");
check("T9.1 push seed: shelf set on push-shelf", r.status === 200, JSON.stringify(r.data));
r = await reconcile(platform, {});
check("push-shelf materialized at the shelved location", read("sources/ai agents/push-shelf.md") === pushShelfBodyV1, "");

const pushShelfBodyV2 = "---\nvisibility: guest\n---\n# Push Shelf\n\nedited LOCALLY at the shelved path, then pushed.";
writeFileSync(vfile("sources/ai agents/push-shelf.md"), pushShelfBodyV2);
pr = await push(platform, {});
check("push: shelved edit reported as updated", pr.counts.updated === 1, JSON.stringify(pr.counts));
row = await pageAt("sources/push-shelf.md"); // SERVER (physical) path — the identity, not the shelf path
check("push: shelved edit lands at the SERVER path with the local bytes", row?.body === pushShelfBodyV2 && row?.file_sha === sha256(pushShelfBodyV2), JSON.stringify(row));
check("push: no duplicate page ever created at the virtual shelf path", (await pageAt("sources/ai agents/push-shelf.md")) === undefined, "");
check("push: journal truthed-up at the SERVER key, localPath preserved", journal().pages["sources/push-shelf.md"]?.sha === sha256(pushShelfBodyV2) && journal().pages["sources/push-shelf.md"]?.localPath === "sources/ai agents/push-shelf.md", JSON.stringify(journal().pages["sources/push-shelf.md"]));

// ---------- push: an UNCHANGED shelved file is never sent again ----------
pr = await push(platform, {});
check("push: unchanged shelved file reported as unchanged, not pushed again", pr.counts.updated === 0 && pr.counts.created === 0, JSON.stringify(pr.counts));

// ============================================================
// sync-loop T9.2 — push side: local move = reverse shelf (+ pull-side
// pending-move recognition). A user renames a shelved file's FOLDER
// locally (what Obsidian's file-explorer drag-and-drop does under the
// hood — a plain filesystem rename, outside the sync tool's awareness
// entirely) — Sync (pull, then push, mirroring `kb sync`/"Sync now") must
// NOT resurrect the old location, and push must interpret the local move as
// a shelf change and land it on the server.
// ============================================================

const localMoveBody = "# Local Move Demo\n\nlives under sources/, gets moved locally by the user.";
r = await upload(token, [{ path: "sources/local-move-demo.md", body: localMoveBody }]);
check("T9.2 seed: local-move-demo page uploaded", r.status === 200 && r.data?.written === 1, JSON.stringify(r.data));
r = await shelfSet(token, "sources/local-move-demo.md", "ai agents");
check("T9.2 seed: shelf set on local-move-demo (ai agents)", r.status === 200, JSON.stringify(r.data));
r = await reconcile(platform, {});
check("T9.2 seed: materialized at the shelved location", read("sources/ai agents/local-move-demo.md") === localMoveBody, "");

// the user renames the containing folder locally.
mkdirSync(vfile("sources/history"), { recursive: true });
renameSync(vfile("sources/ai agents/local-move-demo.md"), vfile("sources/history/local-move-demo.md"));
check("local rename happened entirely outside the sync tool", !existsSync(vfile("sources/ai agents/local-move-demo.md")) && read("sources/history/local-move-demo.md") === localMoveBody, "");

// Sync = pull, then push (mirrors `kb sync` / the plugin's "Sync now").
r = await reconcile(platform, {});
check("Sync/pull: does NOT resurrect the old shelved location", !existsSync(vfile("sources/ai agents/local-move-demo.md")), "");
check("Sync/pull: the file at its new (user-chosen) location is untouched", read("sources/history/local-move-demo.md") === localMoveBody, "");
check("Sync/pull: no disk mutation at all for this page (content unchanged server-side)", r.counts.created === 0 && r.counts.updated === 0 && r.counts.deleted === 0, JSON.stringify(r.counts));

pr = await push(platform, {});
check("Sync/push: placementReport shows the shelf POST landed", pr.placementReport.some((x) => x.path === "sources/local-move-demo.md" && x.status === "placed" && x.shelf === "history"), JSON.stringify(pr.placementReport));
check("Sync/push: counts.placed === 1, no content batch (pure move)", pr.counts.placed === 1 && pr.counts.updated === 0 && pr.counts.created === 0, JSON.stringify(pr.counts));
check("Sync/push: journal.localPath lands on the new (user-chosen) location", journal().pages["sources/local-move-demo.md"]?.localPath === "sources/history/local-move-demo.md", JSON.stringify(journal().pages["sources/local-move-demo.md"]));

const shelfAfter = await frontmatterAt("sources/local-move-demo.md");
check("Sync/push: web-side shelf (frontmatter.shelf, verified via service-role read) now equals the new folder", shelfAfter?.shelf === "history", JSON.stringify(shelfAfter));
const localMoveRow = await pageAt("sources/local-move-demo.md");
check("Sync/push: the physical-identity row still holds the correct (unchanged) bytes", localMoveRow?.body === localMoveBody && localMoveRow?.file_sha === sha256(localMoveBody), JSON.stringify(localMoveRow));
check("Sync/push: no duplicate page was ever created at either virtual shelf path", (await pageAt("sources/ai agents/local-move-demo.md")) === undefined && (await pageAt("sources/history/local-move-demo.md")) === undefined, "");

// ---------- resync-orphan hold: an untracked file sharing a TRACKED page's
// basename must never be auto-pushed as a duplicate new page (tick10
// CONCERN#1 — e.g. a stale copy left behind by a prior `kb resync`) ----------
const orphanTargetBody = "# Orphan Target\n\ntracked, present, unremarkable.";
r = await upload(token, [{ path: "sources/orphan-target.md", body: orphanTargetBody }]);
check("orphan-hold seed: orphan-target page uploaded", r.status === 200 && r.data?.written === 1, JSON.stringify(r.data));
r = await reconcile(platform, {});
check("orphan-hold seed: materialized at its physical path (no shelf)", read("sources/orphan-target.md") === orphanTargetBody, "");

// simulate a stale leftover copy: an untracked file at a DIFFERENT sources/
// subfolder, sharing the tracked page's basename — the resync-orphan shape.
mkdirSync(vfile("sources/stale-shelf"), { recursive: true });
writeFileSync(vfile("sources/stale-shelf/orphan-target.md"), "STALE — an orphaned copy, unrelated bytes");

pr = await push(platform, {});
check("orphan-hold: the orphan is held, not pushed as a new page", pr.placementHolds.some((h) => h.path === "sources/stale-shelf/orphan-target.md" && /duplicate/.test(h.reason)), JSON.stringify(pr.placementHolds));
check("orphan-hold: counts.held includes it", pr.counts.held >= 1, JSON.stringify(pr.counts));
check("orphan-hold: no page was ever created at the orphan's path", (await pageAt("sources/stale-shelf/orphan-target.md")) === undefined, "");
check("orphan-hold: the real tracked page is unaffected", (await pageAt("sources/orphan-target.md"))?.body === orphanTargetBody, "");
unlinkSync(vfile("sources/stale-shelf/orphan-target.md")); // clean up so it doesn't pollute later state
rmdirSync(vfile("sources/stale-shelf"));

// ============================================================
// sync-loop T9.2.1 — pendingShelf: a COLLISION (remote content edit racing
// a still-pending local move) must not drop the shelf POST obligation, and
// must not snap the file back to its OLD location on a later pull (tick11
// CONCERN#1, advisor-escalated). This is the money assertion of the tick.
// ============================================================

const collisionBody1 = "# Collision Demo\n\noriginal body, before the remote edit.";
r = await upload(token, [{ path: "sources/collision-demo.md", body: collisionBody1 }]);
check("T9.2.1 seed: collision-demo page uploaded", r.status === 200 && r.data?.written === 1, JSON.stringify(r.data));
r = await shelfSet(token, "sources/collision-demo.md", "ai agents");
check("T9.2.1 seed: shelf set on collision-demo (ai agents)", r.status === 200, JSON.stringify(r.data));
r = await reconcile(platform, {});
check("T9.2.1 seed: materialized at the shelved location", read("sources/ai agents/collision-demo.md") === collisionBody1, "");

// the user renames the containing folder locally — a pending move the sync
// tool hasn't seen yet — WITHOUT syncing right away.
mkdirSync(vfile("sources/research-notes"), { recursive: true });
renameSync(vfile("sources/ai agents/collision-demo.md"), vfile("sources/research-notes/collision-demo.md"));
check("T9.2.1: local rename happened, sync tool unaware yet", !existsSync(vfile("sources/ai agents/collision-demo.md")) && read("sources/research-notes/collision-demo.md") === collisionBody1, "");

// BEFORE the user syncs, the remote content ALSO changes (e.g. edited on
// the web) — the collision: local move pending + remote content changed.
const collisionBody2 = "# Collision Demo\n\nremote edit landed while the local move was still pending.";
r = await upload(token, [{ path: "sources/collision-demo.md", body: collisionBody2 }]);
check("T9.2.1: remote content edited while the local move is still pending", r.status === 200, JSON.stringify(r.data).slice(0, 160));

// pull: tier-4 lands the NEW remote content AT the user's new location
// (content follows the file — I-P2/T9.2), and stamps a pendingShelf DEBT
// instead of silently treating the journal as settled (the tick11 bug).
r = await reconcile(platform, {});
check("T9.2.1 pull: new remote content lands AT the user's moved-to location", read("sources/research-notes/collision-demo.md") === collisionBody2, "");
check("T9.2.1 pull: nothing resurrected at the old shelved location", !existsSync(vfile("sources/ai agents/collision-demo.md")), "");
check("T9.2.1 pull: journal.localPath records the moved-to location", journal().pages["sources/collision-demo.md"]?.localPath === "sources/research-notes/collision-demo.md", JSON.stringify(journal().pages["sources/collision-demo.md"]));
check("T9.2.1 pull: journal records the OWED shelf debt (pendingShelf)", journal().pages["sources/collision-demo.md"]?.pendingShelf === "research-notes", JSON.stringify(journal().pages["sources/collision-demo.md"]));
const shelfStillOld = await frontmatterAt("sources/collision-demo.md");
check("T9.2.1 pull: web-side shelf is STILL the old value — pull never POSTs shelf", shelfStillOld?.shelf === "ai agents", JSON.stringify(shelfStillOld));

// push: settles the debt — detects the pendingShelf journal entry even
// though the file is NOT missing (the ORIGINAL T9.2 missing-based detector
// alone would never have caught this — the whole point of the fix).
pr = await push(platform, {});
check("T9.2.1 push: placementReport shows the shelf POST landed", pr.placementReport.some((x) => x.path === "sources/collision-demo.md" && x.status === "placed" && x.shelf === "research-notes"), JSON.stringify(pr.placementReport));
check("T9.2.1 push: counts.placed === 1", pr.counts.placed === 1, JSON.stringify(pr.counts));
check("T9.2.1 push: journal no longer carries a pendingShelf debt", !("pendingShelf" in (journal().pages["sources/collision-demo.md"] ?? {})), JSON.stringify(journal().pages["sources/collision-demo.md"]));
check("T9.2.1 push: journal.localPath still the moved-to location", journal().pages["sources/collision-demo.md"]?.localPath === "sources/research-notes/collision-demo.md", JSON.stringify(journal().pages["sources/collision-demo.md"]));

const shelfAfterSettle = await frontmatterAt("sources/collision-demo.md");
check("T9.2.1 push: web-side shelf now equals the user's chosen location", shelfAfterSettle?.shelf === "research-notes", JSON.stringify(shelfAfterSettle));

// THE MONEY ASSERTION: a SECOND pull must NOT snap the file back to the
// old shelved location — the tick11 regression this whole tick exists to fix.
r = await reconcile(platform, {});
check("T9.2.1 MONEY ASSERTION: second pull does NOT move the file back", read("sources/research-notes/collision-demo.md") === collisionBody2 && !existsSync(vfile("sources/ai agents/collision-demo.md")), "");
check("T9.2.1 MONEY ASSERTION: second pull is a clean no-op for this page", r.counts.created === 0 && r.counts.updated === 0 && r.counts.deleted === 0 && r.counts.moved === 0, JSON.stringify(r.counts));
check("T9.2.1: no duplicate page was ever created at either virtual shelf path", (await pageAt("sources/ai agents/collision-demo.md")) === undefined && (await pageAt("sources/research-notes/collision-demo.md")) === undefined, "");

// ============================================================
// sync-loop T10.3 — status glyph state + activity panel "undo": bak.mjs's
// pure parsing/planning driven through platform.ts's NEW listBakFiles()/
// restoreBak() against a REAL overwrite-conflict this reconcile() call
// produces (not a synthetic bak file dropped in by the test) — proves the
// whole chain end to end: engine writes the bak → bak.mjs reads the REAL
// layout → platform.ts restores from it.
// ============================================================

const bakDemoV1 = "# Bak Demo\n\noriginal, before the conflict.";
r = await upload(token, [{ path: "docs/bak-demo.md", body: bakDemoV1 }]);
check("T10.3 seed: bak-demo page uploaded", r.status === 200 && r.data?.written === 1, JSON.stringify(r.data));
r = await reconcile(platform, {});
check("T10.3 seed: materialized locally", read("docs/bak-demo.md") === bakDemoV1, "");

// ① engineer a real overwrite-conflict: edit local AND cloud edits the same
// page, then pull — server wins on disk, the local edit is stashed for real
// by materialize.mjs's own stash(), not fabricated by this test.
const bakDemoLocalEdit = "# Bak Demo\n\nLOCAL EDIT — must survive as a bak file, then be restorable.";
writeFileSync(vfile("docs/bak-demo.md"), bakDemoLocalEdit);
const bakDemoCloudV2 = "# Bak Demo\n\nedited on the CLOUD side too — this wins on disk.";
r = await upload(token, [{ path: "docs/bak-demo.md", body: bakDemoCloudV2 }]);
check("T10.3: cloud edited out from under the local edit (real overwrite-conflict setup)", r.status === 200, JSON.stringify(r.data).slice(0, 160));
r = await reconcile(platform, {});
check("T10.3: cloud version wins on disk", read("docs/bak-demo.md") === bakDemoCloudV2, "");
check("T10.3: local edit preserved in .kb/bak/ (the engine's real stash)", bakHas("bak-demo"), "");

const bakPaths = await platform.listBakFiles();
check("T10.3: listBakFiles() finds the real bak path the engine just produced", bakPaths.some((p) => p.includes("bak-demo")), JSON.stringify(bakPaths.filter((p) => p.includes("bak-demo"))));
const bakDemoEntries = parseBakListing(bakPaths).filter((e) => e.originalPath === "docs/bak-demo.md");
check("T10.3: parseBakListing reconstructs the original path from the REAL layout the engine produced", bakDemoEntries.length >= 1, JSON.stringify(bakDemoEntries));
const newestBakDemo = bakDemoEntries[0];
check("T10.3: parseBakListing gives a real, well-formed stamp", Boolean(newestBakDemo?.stamp), JSON.stringify(newestBakDemo));

const restorePlan = planRestore(newestBakDemo, { mode: "copy" });
check("T10.3: planRestore('copy') never targets the original path", restorePlan.writeTo !== "docs/bak-demo.md" && restorePlan.overwrite === false, JSON.stringify(restorePlan));

const restoredPath = await platform.restoreBak(newestBakDemo, "copy");
check("T10.3: restoreBak('copy') writes a NEW file, doesn't touch the current one", restoredPath !== "docs/bak-demo.md" && read("docs/bak-demo.md") === bakDemoCloudV2, restoredPath);
check("T10.3: the restored copy's content matches the PRE-OVERWRITE local edit exactly", read(restoredPath) === bakDemoLocalEdit, read(restoredPath));

// ② the restored-as-copy file is untracked (push would treat it as new) —
// just assert it shows up in an ordinary scan with no journal entry, not
// that push actually sends it (that's an unrelated, already-proven path).
const scannedAfterRestore = deps.app.vault.getFiles().map((f) => f.path);
check(
  "T10.3: the restored copy is an ordinary untracked file (present in a scan, no journal entry)",
  scannedAfterRestore.includes(restoredPath) && !journal().pages[restoredPath],
  JSON.stringify({ inScan: scannedAfterRestore.includes(restoredPath), journalEntry: journal().pages[restoredPath] }),
);

// mode "over" ("Keep mine"): restores exactly at the original path, on purpose.
const restoredOverPath = await platform.restoreBak(newestBakDemo, "over");
check("T10.3: restoreBak('over') writes exactly at the original path", restoredOverPath === "docs/bak-demo.md", restoredOverPath);
check("T10.3: restoreBak('over') content now matches the pre-overwrite local edit (the cloud-won copy was replaced on purpose)", read("docs/bak-demo.md") === bakDemoLocalEdit, "");

// collision-safe dedup: restoring the SAME entry as a copy a second time
// must not clobber the first restored copy — platform.ts's freeName() picks
// a fresh "-2" name.
const restoredPathAgain = await platform.restoreBak(newestBakDemo, "copy");
check("T10.3: a second 'copy' restore of the SAME entry doesn't clobber the first restored copy", restoredPathAgain !== restoredPath && existsSync(vfile(restoredPath)) && existsSync(vfile(restoredPathAgain)), JSON.stringify({ restoredPath, restoredPathAgain }));

// ============================================================
// sync-loop T7.1 — transient auth failure ≠ revocation. A 429/5xx from the
// refresh grant must NOT clear the stored token (pre-T7.1 it forcibly
// signed the user out over a rate-limit blip); only a definitive 400/401/403
// rejection may. Runs while the secret is still VALID (before the
// garbage-token scenario below replaces + clears it).
// ============================================================

// Contract lock: the "garbage refresh token → signedOut + cleared" scenario
// below only proves revocation handling IF Supabase actually answers garbage
// with a revoked-class status. Assert that assumption explicitly so a future
// Supabase behavior change breaks HERE with a readable message, not by
// silently turning the scenario below into a transient-path test.
{
  const res = await fetch(`${BASE}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { apikey: ANON, "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: "garbage-not-a-real-refresh-token" }),
  });
  check("contract: Supabase answers a garbage refresh token with a revoked-class status (400/401/403)", [400, 401, 403].includes(res.status), `status ${res.status}`);
  check("contract: classifyRefreshFailure classifies that status as revoked", classifyRefreshFailure(res.status) === "revoked", `status ${res.status} → ${classifyRefreshFailure(res.status)}`);
}

// Behavioral: transient statuses on the refresh grant throw a plain retry
// error (NOT signedOut) and leave the stored token in place. The transient
// response is injected via a wrapping requestUrl (only the refresh-grant URL
// is intercepted; /api/config etc. still hit the real network), sharing the
// same mock app so hasCredentials() reads the same (valid) secret.
for (const transientStatus of [429, 503]) {
  const intercepting = async (param) =>
    String(param.url).includes("grant_type=refresh_token")
      ? { status: transientStatus, headers: {}, text: "", json: null, arrayBuffer: new ArrayBuffer(0) }
      : mockRequestUrl(param);
  const pTransient = new ObsidianPlatform({ ...deps, requestUrl: intercepting }, { server: APP, slug: SLUG });
  let tThrew = false, tSignedOut = false, tMsg = "";
  try { await pTransient.getToken(); } catch (e) { tThrew = true; tSignedOut = e.signedOut === true; tMsg = e?.message ?? String(e); }
  check(`transient ${transientStatus} on refresh → throws a plain error, NOT signedOut`, tThrew && !tSignedOut, tMsg);
  check(`transient ${transientStatus} on refresh → message says session is fine / try again (no re-login ask)`, /session is fine|try again/i.test(tMsg) && !/sign in again/i.test(tMsg), tMsg);
  check(`transient ${transientStatus} on refresh → stored token NOT cleared (hasCredentials still true)`, pTransient.hasCredentials() === true, "");
}
// ...and the untouched token still works: the ORIGINAL platform can still sync.
{
  const r2 = await reconcile(platform, { dryRun: true });
  check("after transient failures: the preserved token still syncs (dry-run pull succeeds)", Boolean(r2?.manifest), "");
}

// expired/revoked refresh token → reconcile flags signedOut AND clears the
// dead token, so the UI stops claiming "signed in" (the 2026-06-15 UX fix)
const sid = deps.app.secretStorage.listSecrets()[0];
deps.app.secretStorage.setSecret(sid, "garbage-not-a-real-refresh-token");
let expiredThrew = false, expiredFlagged = false;
try { await reconcile(platform, {}); } catch (e) { expiredThrew = /expired|sign/i.test(e.message); expiredFlagged = e.signedOut === true; }
check("invalid refresh token → reconcile throws a signedOut error", expiredThrew && expiredFlagged, "");
check("invalid refresh token is cleared (hasCredentials now false)", platform.hasCredentials() === false, "");

// signed-out surface
platform.logout();
check("logout clears secretStorage", deps.app.secretStorage.listSecrets().length === 0, "");
let threw = false;
try { await reconcile(platform, {}); } catch (e) { threw = /sign/i.test(e.message); }
check("pull after logout throws a sign-in hint", threw, "");

// ============================================================
// sync-loop T10.4 — subfolder mode: sync into a folder INSIDE the vault
// ("Twins KB/") instead of the vault root. A SECOND, independent mock vault
// + ObsidianPlatform (baseFolder: "Twins KB"), same tenant (SLUG) — proves
// the toDisk/fromDisk seam end to end: the shared engine, the journal, and
// push's server-identity paths all stay exactly as prefix-free as they are
// in root mode; only platform.ts's adapter calls ever see "Twins KB/".
// ============================================================

const vault2 = join(tmp, "vault2"); mkdirSync(vault2, { recursive: true });
const vfile2 = (rel) => join(vault2, "Twins KB", ...rel.split("/"));
const read2 = (rel) => readFileSync(vfile2(rel), "utf8");
const journal2 = () => JSON.parse(readFileSync(join(vault2, "Twins KB", ".kb", "state.json"), "utf8"));
const bakFileList2 = () => { const d = join(vault2, "Twins KB", ".kb", "bak"); const f = []; const w = (x) => { for (const e of readdirSync(x, { withFileTypes: true })) { const p = join(x, e.name); e.isDirectory() ? w(p) : f.push(p); } }; try { w(d); } catch { /* none */ } return f; };
const bakHas2 = (needle) => bakFileList2().some((p) => p.includes(needle));

// Captures the raw JSON body of every POST /api/sync/push call so assertion
// ③ below can inspect exactly what went over the wire — a server-side
// pageAt() check alone would only prove the EFFECT was right, not that the
// REQUEST itself never leaked the local "Twins KB/" prefix.
let capturedPushBody = null;
const capturingRequestUrl = async (param) => {
  if (String(param.url).includes("/api/sync/push") && param.method === "POST") capturedPushBody = JSON.parse(param.body);
  return mockRequestUrl(param);
};
const deps2 = { app: mockApp(vault2), requestUrl: capturingRequestUrl, requireApiVersion: () => true };
const platform2 = new ObsidianPlatform(deps2, { server: APP, slug: SLUG, baseFolder: "Twins KB" });
await platform2.login(EMAIL, PASSWORD);

// a decoy file sitting at the mock-vault ROOT, OUTSIDE the base folder —
// must never enter scan/push/pull's view at all.
const outsideBody = "# Outside\n\nlives at the vault root, outside the sync folder.";
writeFileSync(join(vault2, "outside.md"), outsideBody);

// ---------- ① first pull materializes everything under Twins KB/ ----------
r = await reconcile(platform2, {});
check("T10.4 ①: first pull materializes existing content under the base folder", read2("docs/alpha.md") === bodyA3, "");
check("T10.4 ①: a system page (CLAUDE.md) also materializes under the base folder", existsSync(vfile2("CLAUDE.md")), "");
check("T10.4 ①: .kb state lives at <base>/.kb/state.json", existsSync(join(vault2, "Twins KB", ".kb", "state.json")) && journal2().cursor > 0, "");
check("T10.4 ①: nothing landed at the vault root (no .kb directly under vault2/)", !existsSync(join(vault2, ".kb")), "");

// ---------- ② decoy at the vault root: never touched ----------
check("T10.4 ②: the decoy file is untouched on disk after a pull", readFileSync(join(vault2, "outside.md"), "utf8") === outsideBody, "");
pr = await push(platform2, {});
check("T10.4 ②: the decoy was never pushed (no cloud page created for it)", (await pageAt("outside.md")) === undefined, "");
check("T10.4 ②: the decoy is STILL untouched after a push", readFileSync(join(vault2, "outside.md"), "utf8") === outsideBody, "");

// ---------- ③ edit under the folder → push lands at the prefix-FREE server path ----------
const subPushBody = "---\nvisibility: guest\n---\n# Subfolder Push\n\na file created and edited entirely under the base folder.";
writeFileSync(vfile2("docs/subfolder-push.md"), subPushBody);
capturedPushBody = null;
pr = await push(platform2, {});
check("T10.4 ③: push reports the new file", pr.counts.created === 1, JSON.stringify(pr.counts));
check("T10.4 ③: the raw HTTP request body carries the server path with NO \"Twins KB/\" prefix", Boolean(capturedPushBody) && capturedPushBody.files.some((f) => f.path === "docs/subfolder-push.md"), JSON.stringify(capturedPushBody?.files));
check("T10.4 ③: no file path in the request body ever contains the base folder name", Boolean(capturedPushBody) && capturedPushBody.files.every((f) => !f.path.includes("Twins KB")), JSON.stringify(capturedPushBody?.files?.map((f) => f.path)));
row = await pageAt("docs/subfolder-push.md");
check("T10.4 ③: the file landed server-side at the prefix-free path with matching bytes", row?.body === subPushBody && row?.file_sha === sha256(subPushBody), JSON.stringify(row));

// ---------- ④ shelved placement + a pure regroup (move) still work under the prefix ----------
const subShelfBody = "# Subfolder Shelf\n\nlives virtually under sources/, shelved, materializes under the base folder.";
r = await upload(token, [{ path: "sources/subfolder-shelf.md", body: subShelfBody }]);
check("T10.4 ④ seed: subfolder-shelf page uploaded", r.status === 200 && r.data?.written === 1, JSON.stringify(r.data));
r = await shelfSet(token, "sources/subfolder-shelf.md", "ai agents");
check("T10.4 ④ seed: shelf set on subfolder-shelf (ai agents)", r.status === 200, JSON.stringify(r.data));
r = await reconcile(platform2, {});
check("T10.4 ④: shelved row materializes under Twins KB/sources/<shelf>/", read2("sources/ai agents/subfolder-shelf.md") === subShelfBody, "");
check("T10.4 ④: nothing landed at the physical (unshelved) path under the base folder", !existsSync(vfile2("sources/subfolder-shelf.md")), "");
check("T10.4 ④: journal.localPath (prefix-free) records the shelved location", journal2().pages["sources/subfolder-shelf.md"]?.localPath === "sources/ai agents/subfolder-shelf.md", JSON.stringify(journal2().pages["sources/subfolder-shelf.md"]));

// A pure regroup (T9.4: shelf changes now bump seq, so an ordinary
// incremental pull already sees it) exercises apply()'s "move" action — the
// highest-risk toDisk call site, since `adapter.rename()` needs BOTH `from`
// and `to` correctly prefixed in the SAME call.
r = await shelfSet(token, "sources/subfolder-shelf.md", "research");
check("T10.4 ④: shelf changed (ai agents → research)", r.status === 200, JSON.stringify(r.data));
r = await reconcile(platform2, {});
check("T10.4 ④: a pure regroup MOVES the file within the base folder (Twins KB/sources/research/...)", read2("sources/research/subfolder-shelf.md") === subShelfBody, "");
check("T10.4 ④: the old shelved location under the base folder is gone (renamed, not duplicated)", !existsSync(vfile2("sources/ai agents/subfolder-shelf.md")), "");
check("T10.4 ④: journal.localPath (prefix-free) follows the move", journal2().pages["sources/subfolder-shelf.md"]?.localPath === "sources/research/subfolder-shelf.md", JSON.stringify(journal2().pages["sources/subfolder-shelf.md"]));

// ---------- ⑤ bak stash lands under Twins KB/.kb/bak/ ----------
const subBakBody = "# Subfolder Bak\n\noriginal.";
r = await upload(token, [{ path: "docs/subfolder-bak.md", body: subBakBody }]);
check("T10.4 ⑤ seed: subfolder-bak page uploaded", r.status === 200 && r.data?.written === 1, JSON.stringify(r.data));
r = await reconcile(platform2, {});
check("T10.4 ⑤ seed: materialized under the base folder", read2("docs/subfolder-bak.md") === subBakBody, "");

const subBakLocalEdit = "# Subfolder Bak\n\nLOCAL EDIT under the base folder, must be stashed.";
writeFileSync(vfile2("docs/subfolder-bak.md"), subBakLocalEdit);
const subBakCloudV2 = "# Subfolder Bak\n\nedited on the CLOUD side too.";
r = await upload(token, [{ path: "docs/subfolder-bak.md", body: subBakCloudV2 }]);
check("T10.4 ⑤: cloud edited out from under the local edit (real overwrite-conflict setup)", r.status === 200, JSON.stringify(r.data).slice(0, 160));
r = await reconcile(platform2, {});
check("T10.4 ⑤: cloud version wins on disk under the base folder", read2("docs/subfolder-bak.md") === subBakCloudV2, "");
check("T10.4 ⑤: the bak file is physically under Twins KB/.kb/bak/", existsSync(join(vault2, "Twins KB", ".kb", "bak")) && bakHas2("subfolder-bak"), "");

const bakPaths2 = await platform2.listBakFiles();
check(
  "T10.4 ⑤: listBakFiles() returns PREFIX-FREE entries (start with \".kb/bak/\", never \"Twins KB/\")",
  bakPaths2.some((p) => p.startsWith(".kb/bak/") && p.includes("subfolder-bak")) && bakPaths2.every((p) => !p.includes("Twins KB")),
  JSON.stringify(bakPaths2.filter((p) => p.includes("subfolder-bak"))),
);

await cleanup();
rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
if (failed) { console.error("PLUGIN ADAPTER SMOKE FAILED"); process.exit(1); }
console.log("Obsidian plugin adapter holds ✓");
