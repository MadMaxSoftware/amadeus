/**
 * A goal's stated path limits, read from its constraints in the owner's own
 * words ("Only files under docs/rebuild/ and their tests."). Only sentences
 * that say "only" about files or folders count, and only project-relative
 * paths in them; anything else states no path limit. No limit means every
 * changed path is within limits.
 */

const LIMIT_SENTENCE = /\bonly\b[^.;\n]*\b(?:files?|paths?|folders?|director(?:y|ies)|under|within|inside|in)\b/i;
// A project-relative path: at least one folder separator, no drive, no scheme.
const RELATIVE_PATH = /(?:^|[\s"'`(\[])((?:\.?[\w@+-][\w.@+-]*\/)+(?:[\w.@+-]+)?)(?=$|[\s"'`)\],;:]|\.(?:\s|$))/g;

function normalize(path: string): string | null {
  const value = path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!value || value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.includes("://")) return null;
  if (value.split("/").some((part) => part === ".." || part === "." || part === "")) return null;
  return value;
}

/** The project-relative folders or files a goal's constraints limit it to; null when it states none. */
export function statedPathLimits(constraintsText: string | null | undefined): string[] | null {
  const limits = new Set<string>();
  for (const sentence of String(constraintsText ?? "").split(/(?<=[.;])\s+|\r?\n/)) {
    if (!LIMIT_SENTENCE.test(sentence)) continue;
    // Look only at what follows "only": "Only files under X" limits to X.
    const afterOnly = sentence.slice(sentence.search(/\bonly\b/i));
    for (const match of afterOnly.matchAll(RELATIVE_PATH)) {
      const path = normalize(match[1]);
      if (path && !/^(?:https?|www)\b/i.test(path)) limits.add(path);
    }
  }
  return limits.size ? [...limits].sort() : null;
}

/** Changed paths outside the stated limits (case-insensitive on Windows-style projects). */
export function pathsOutsideLimits(changedPaths: string[], limits: string[] | null): string[] {
  if (!limits?.length) return [];
  const folded = limits.map((limit) => limit.toLowerCase());
  return changedPaths.filter((path) => {
    const value = path.replaceAll("\\", "/").toLowerCase();
    return !folded.some((limit) => value === limit || value.startsWith(`${limit}/`));
  }).sort();
}
