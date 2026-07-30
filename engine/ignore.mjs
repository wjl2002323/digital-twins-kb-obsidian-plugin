/**
 * .kbignore matcher — a deliberately small gitignore subset (v0.4 §4 R2):
 * one pattern per line, # comments, `dir/` prefixes, `*` within a segment,
 * `**` across segments; patterns without `/` also match basenames. A leading
 * `!` negates (re-includes) and, as in gitignore, the LAST matching line wins
 * — so deny-all-then-allow files (`*` then `!keep/` lines) work. `\!` / `\#`
 * at the start of a line escape a literal `!` / `#`. DEFAULT_IGNORES are a
 * structural floor: they always apply and can NOT be negated (`!.git/` never
 * re-includes `.git/`), so conflict copies and app folders can never enter
 * sync no matter what a user writes.
 *
 * Directory prune-probes: scanners ask about directories with a trailing `/`
 * (`isIgnored(rel + "/")`). When the file contains negations, a denied
 * directory must still be walked — a later `!pattern` may re-include a
 * descendant (our per-file matcher CAN re-include below an excluded dir,
 * unlike git's traversal) — so dir probes answer false for user-rule denials
 * and only prune on the un-negatable defaults. Deny-only files keep the
 * pre-negation any-match behavior bit-for-bit (the dir probe folds in the
 * old bare-path check, so `scan.mjs` needs only the `/` form).
 *
 * PURE (no node:fs) so both frontends share it: the CLI reads the file and
 * passes its lines; the Obsidian plugin reads via the vault adapter and does
 * the same.
 */

export const DEFAULT_IGNORES = [
  ".kb/",
  ".kbignore", // CLI metadata, not KB content — never sync it
  ".obsidian/",
  ".git/",
  ".trash/",
  "node_modules/",
  ".DS_Store",
  "*.sync-conflict-*",
];

export const DEFAULT_KBIGNORE_FILE = `# twins-kb sync — paths listed here are invisible to sync (one glob per line)
# A leading ! re-includes (gitignore-style; the last matching line wins).
# Built-in defaults (always on, never negatable): ${DEFAULT_IGNORES.join("  ")}
`;

function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
      } else {
        out += "[^/]*";
      }
    } else if ("\\^$.|?+()[]{}".includes(c)) {
      out += "\\" + c;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * One .kbignore line → { re, negated } | null (comment/blank).
 *
 * ⚠️ THESE PATTERNS ARE ROOT-ANCHORED, and that is deliberately NOT what
 * `desktop/lib/folder-watch.js`'s `NEVER_WAKE_SEGMENTS` does (it matches those
 * directory names at any depth). The two look like they should agree and must
 * not, so the reason is recorded on both sides.
 *
 * Here the patterns are USER-AUTHORED and gitignore-shaped: `.git/` compiles to
 * `^\.git(/.*)?$` because that is what a `.kbignore` line means to someone who
 * has ever written a `.gitignore` — the repo root, not "anything called .git
 * anywhere". Silently promoting every bare directory pattern to any-depth would
 * change the meaning of files users have already written, and the failure it
 * would prevent (a nested `.git/` getting pushed) is noisy, visible and
 * recoverable. Anyone who wants any-depth can already say so explicitly with a
 * leading double-star pattern.
 *
 * For the WATCHER the same miss is a silent, total, indefinite outage — see its
 * docstring — so it takes the opposite default. Different consequence,
 * different anchoring.
 */
function compile(line) {
  let p = line.trim();
  if (!p || p.startsWith("#")) return null;
  let negated = false;
  if (p.startsWith("!")) {
    negated = true;
    p = p.slice(1).trim();
  } else if (p.startsWith("\\!") || p.startsWith("\\#")) {
    p = p.slice(1); // gitignore escape: pattern literally starts with ! or #
  }
  if (!p) return null;
  let re;
  if (p.endsWith("/")) {
    re = new RegExp(`^${globToRegExp(p.slice(0, -1))}(/.*)?$`);
  } else if (p.includes("/")) {
    re = new RegExp(`^${globToRegExp(p)}$`);
  } else {
    re = new RegExp(`(^|/)${globToRegExp(p)}$`);
  }
  return { re, negated };
}

/**
 * Build a `(relPath) => boolean` matcher from extra pattern lines (the
 * .kbignore file's contents, split on newlines). Defaults are always merged
 * in and always win. A trailing `/` on the query marks a directory
 * prune-probe (see header).
 */
export function buildMatcher(extraLines = []) {
  const floor = DEFAULT_IGNORES.map((p) => compile(p).re);
  const rules = extraLines.map(compile).filter(Boolean);
  const hasNegation = rules.some((r) => r.negated);

  return (relPath) => {
    const isDirProbe = relPath.endsWith("/");
    const base = isDirProbe ? relPath.slice(0, -1) : relPath;

    if (!hasNegation) {
      // Deny-only fast path — any-match, bit-identical to the pre-negation
      // matcher. Dir probes also try the bare path so callers no longer need
      // a separate `isIgnored(rel)` arm for directories.
      const anyHit = (q) => floor.some((re) => re.test(q)) || rules.some((r) => r.re.test(q));
      return anyHit(relPath) || (isDirProbe && anyHit(base));
    }

    if (floor.some((re) => re.test(base))) return true; // structural floor — un-negatable

    let verdict = null; // last matching rule wins
    for (const r of rules) if (r.re.test(base)) verdict = r.negated ? "keep" : "ignore";
    if (verdict !== "ignore") return false;
    // A denied dir can't be pruned when negations exist: a `!` line anywhere
    // may re-include a descendant, so the scanner must walk in and ask per file.
    return !isDirProbe;
  };
}
