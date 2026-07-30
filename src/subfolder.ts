/**
 * Subfolder mode (sync-loop T10.4) — pure path-mapping helpers for syncing
 * into a folder INSIDE the vault (e.g. "Twins KB/") instead of the vault
 * root. Zero Obsidian imports, same discipline as freshness.ts/ambient.ts:
 * unit-testable straight from source via tsx (test/subfolder.test.mjs),
 * without bundling main.ts's UI glue or platform.ts's Vault adapter.
 *
 * Design contract (sync-loop PLAN.md T10.4, advisor-fixed):
 *   I-P1 extension — identity paths NEVER carry the prefix. The shared
 *   engine (cli/lib/*.mjs) stays byte-untouched: journal keys, CAS
 *   base_sha, server push paths, and every plan entry it produces are all
 *   relative to the SYNC ROOT, which is the vault root when `baseFolder`
 *   is "" (today's behavior, byte-identical) or the base folder when set.
 *   `src/platform.ts` is the ONLY thing that knows the difference — it
 *   calls `toDiskPath`/`fromDiskPath` below at EVERY `vault.adapter` call
 *   site to add/strip the prefix right at the IO boundary. Nothing else in
 *   the plugin (or the CLI, which has always had this via `kb init <dir>`)
 *   ever sees a prefixed path.
 */

export interface NormalizeResult {
  /** The normalized, safe base folder — "" means vault root. */
  value: string;
  /** True only when the raw input was UNSAFE (an absolute path, or a `.`/
   *  `..` segment) and got reset to "" — the caller's cue to warn the user
   *  ("that folder path isn't valid — reset to vault root"). Cosmetic
   *  cleanup alone (trimming, stray slashes) never sets this. */
  rejected: boolean;
}

/**
 * Trim → normalize slashes (backslash-to-forward, collapse `//`, strip a
 * leading/trailing slash) → reject anything still unsafe:
 *   - a `.` or `..` path segment (directory traversal)
 *   - an absolute path: a leading slash/backslash BEFORE the leading-slash
 *     strip above (i.e. the raw input itself started rooted, not just a
 *     stray "/Twins KB" a user pasted — that case is cosmetic, see below),
 *     a Windows drive letter ("C:\...", "C:/..."), or a UNC path ("\\\\srv\\share")
 *
 * A single leading/trailing slash is treated as a harmless paste artifact
 * ("/Twins KB/" almost always means the vault-relative folder "Twins KB",
 * not the OS root) and is stripped silently — `rejected` only fires for
 * genuinely unsafe input, never for someone typing "/Twins KB".
 *
 * Never throws. Unicode folder names (e.g. "笔记/AI 代理") round-trip
 * untouched — nothing here does ASCII-only matching except the drive-letter
 * check, which only looks for a leading "X:" pattern.
 */
export function normalizeBaseFolder(raw: string): NormalizeResult {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return { value: "", rejected: false };

  const isUncOrUnsafeAbsolute = trimmed.startsWith("\\\\") || /^[a-zA-Z]:[\\/]/.test(trimmed);
  const collapsed = trimmed
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (collapsed === "") return { value: "", rejected: false }; // input was all slashes

  const segs = collapsed.split("/");
  const hasDotSegment = segs.some((s) => s === "." || s === "..");
  if (isUncOrUnsafeAbsolute || hasDotSegment) return { value: "", rejected: true };

  return { value: collapsed, rejected: false };
}

/**
 * REL (sync-root-relative, prefix-free — what the engine and journal deal
 * in) → the actual vault-relative path the Vault adapter needs. `""`
 * baseFolder is the identity mapping (root mode, byte-identical to
 * pre-T10.4 behavior).
 *
 * Defense-in-depth (PLAN.md T10.4's "safeRel backstop, belt-and-braces
 * beyond pathProblems"): rejects a `rel` containing a `.`/`..` segment or a
 * leading "/" OUTRIGHT, by segment — not just a post-join `startsWith`
 * check, which a literal `"../x"` would trivially still pass (the string
 * `"<base>/../x"` DOES start with `"<base>/"`). `rel` reaching here is
 * expected to already be safe (plan.mjs's `pathProblems` server-side, and
 * platform.ts's own `safeRel` client-side, both run upstream of most call
 * sites) — this is the redundant hard stop right at the join, mirroring
 * `safeRel`'s own "kept as a hard backstop right at the IO boundary" stance.
 */
export function toDiskPath(baseFolder: string, rel: string): string {
  if (!baseFolder) return rel;
  if (rel.startsWith("/") || rel.split("/").some((s) => s === "." || s === "..")) {
    throw new Error(`refusing to map unsafe path "${rel}" into base folder "${baseFolder}"`);
  }
  const joined = `${baseFolder}/${rel}`;
  if (!joined.startsWith(`${baseFolder}/`)) {
    // Structurally unreachable given the checks above (a plain string join
    // can't escape its own prefix) — kept anyway per the same "belt AND
    // braces" doctrine as safeRel: if a future refactor ever swaps this
    // join for something that resolves ".." (e.g. a path.join), this line
    // is what catches it instead of a silent vault-root write.
    throw new Error(`refusing to map "${rel}" outside base folder "${baseFolder}"`);
  }
  return joined;
}

/**
 * The inverse of `toDiskPath` — a vault-relative disk path → REL, or `null`
 * when it falls OUTSIDE `baseFolder` entirely. `null` is the caller's cue
 * to skip the path rather than coerce it (e.g. `scan()` filtering a
 * pre-existing vault-root note out of localStats when syncing into a
 * subfolder — see platform.ts). `""` baseFolder is the identity mapping.
 */
export function fromDiskPath(baseFolder: string, diskPath: string): string | null {
  if (!baseFolder) return diskPath;
  const prefix = `${baseFolder}/`;
  return diskPath.startsWith(prefix) ? diskPath.slice(prefix.length) : null;
}
