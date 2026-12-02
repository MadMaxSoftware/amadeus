/**
 * A goal's stated path limits, read from its boundaries in the owner's own
 * words ("Only files under docs/rebuild/ and their tests.", "write only the
 * single new file docs/x/report.md."). Only sentences that say "only" count,
 * and only project-relative paths in them. Sentence punctuation around a path
 * (a full stop after it, a comma in a list, brackets, quotes, backticks) is
 * not part of it, unless that exact path, punctuation included, exists in the
 * project. No limit means every changed path is within limits. An explicit
 * list of writable paths, when given, replaces the prose entirely.
 */

const LIMIT_SENTENCE = /\bonly\b/i;
// Opening and closing marks that wrap a path in prose.
const OPENING = /^[("'`\[{<«“‘]+/;
const CLOSING_PUNCTUATION = /[.,;:!?)"'`\]}>»”’]+$/;
// A file name without a folder: a leading-dot name (".gitignore") or a name with a letter extension ("README.md").
const BARE_FILE = /^(?:\.[\w-][\w.-]*|[\w@+-][\w.@+-]*\.[A-Za-z][A-Za-z0-9]{0,9})$/;
const PATH_CHARACTERS = /^[\w.@+\-/]+$/;
// Abbreviations that look like file names.
const NOT_FILES = new Set(["e.g", "i.e", "a.m", "p.m", "etc", "vs", "n.b", "cf"]);

function normalize(path: string): string | null {
  const value = path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!value || value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.includes("://")) return null;
  if (value.split("/").some((part) => part === ".." || part === "." || part === "")) return null;
  if (!PATH_CHARACTERS.test(value)) return null;
  return value;
}

function looksLikePath(value: string, writtenAsFolder: boolean): boolean {
  if (/^(?:https?|www)\b/i.test(value) || NOT_FILES.has(value.toLowerCase())) return false;
  // Folder paths need a letter somewhere ("1.2/3" is not a path); bare names must look like files.
  return value.includes("/") || writtenAsFolder ? /[A-Za-z]/.test(value) : BARE_FILE.test(value);
}

/** Candidate path tokens in prose: quoted or backticked spans first, then words split on spaces and commas. */
function candidates(text: string): string[] {
  const found: string[] = [];
  const rest = text.replace(/`([^`]+)`|"([^"]+)"|“([^”]+)”|'([^'\s]+)'/g, (_match, ...groups: Array<string | undefined>) => {
    const inner = groups.slice(0, 4).find((group) => group !== undefined);
    if (inner) found.push(inner.trim());
    return " ";
  });
  for (const word of rest.split(/[\s,]+/)) if (word) found.push(word);
  return found;
}

/** The project-relative folders or files a goal's boundaries limit it to; null when they state none. */
export function statedPathLimits(constraintsText: string | null | undefined,
  options: { exists?: (relativePath: string) => boolean } = {}): string[] | null {
  const limits = new Set<string>();
  // Split sentences only where punctuation is followed by space, so "report.md." keeps its path together.
  for (const sentence of String(constraintsText ?? "").split(/(?<=[.;!?])\s+|\r?\n/)) {
    if (!LIMIT_SENTENCE.test(sentence)) continue;
    // Look only at what follows "only": "Only files under X" limits to X.
    const afterOnly = sentence.slice(sentence.search(/\bonly\b/i));
    for (const raw of candidates(afterOnly)) {
      const opened = raw.replace(OPENING, "");
      const exact = normalize(opened);
      // Punctuation that belongs to the name is kept only if that exact path exists.
      const trimmed = opened.replace(CLOSING_PUNCTUATION, "").replace(OPENING, "");
      const value = exact && options.exists?.(exact) ? exact : normalize(trimmed);
      // "src/" names a folder even with no other separator.
      if (value && looksLikePath(value, /[\\/]$/.test(trimmed))) limits.add(value);
    }
  }
  return limits.size ? [...limits].sort() : null;
}

function fold(path: string, caseInsensitive: boolean): string {
  const value = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return caseInsensitive ? value.toLowerCase() : value;
}

/** Changed paths outside the stated limits. Letter case is ignored only on a case-insensitive file system (the default). */
export function pathsOutsideLimits(changedPaths: string[], limits: string[] | null, options: { caseInsensitive?: boolean } = {}): string[] {
  if (!limits?.length) return [];
  const caseInsensitive = options.caseInsensitive ?? true;
  const folded = limits.map((limit) => fold(limit, caseInsensitive));
  return changedPaths.filter((path) => {
    const value = fold(path, caseInsensitive);
    return !folded.some((limit) => value === limit || value.startsWith(`${limit}/`));
  }).sort();
}

export type NearMiss = { limit: string; kind: "trailing punctuation" | "letter case" | "path separator" };

/**
 * A held path that differs from a stated limit only by trailing punctuation,
 * the path separator, or (on a case-insensitive file system) letter case is
 * most likely a misread limit, not an out-of-scope write.
 */
export function nearMissLimit(path: string, limits: string[], options: { caseInsensitive?: boolean } = {}): NearMiss | null {
  const within = (value: string, limit: string) => value === limit || value.startsWith(`${limit}/`);
  for (const limit of limits) {
    if (/\\/.test(limit) && within(path, limit.replaceAll("\\", "/").replace(/\/+$/, ""))) return { limit, kind: "path separator" };
    const trimmed = limit.replace(CLOSING_PUNCTUATION, "").replace(OPENING, "");
    if (trimmed !== limit && within(path.replaceAll("\\", "/"), trimmed.replaceAll("\\", "/"))) return { limit, kind: "trailing punctuation" };
    if (options.caseInsensitive && within(path.toLowerCase(), limit.toLowerCase()) && !within(path, limit)) return { limit, kind: "letter case" };
  }
  return null;
}

export type PathLimitsView = { source: "explicit" | "boundaries" | "none"; paths: string[]; message: string };

/** The write limits a goal will be held to, said back to the owner before any work runs. */
export function pathLimitsView(input: { constraintsText?: string | null; writableWorkspacePaths?: string[] | null;
  exists?: (relativePath: string) => boolean }): PathLimitsView {
  const explicit = (input.writableWorkspacePaths ?? []).filter((path) => path && path !== ".");
  if (explicit.length) {
    return { source: "explicit", paths: explicit, message: `Workers may change only: ${explicit.join(", ")} (from writableWorkspacePaths).` };
  }
  const stated = statedPathLimits(input.constraintsText, { exists: input.exists });
  if (stated) {
    return { source: "boundaries", paths: stated, message: `Amadeus read these write limits from the goal's boundaries: ${stated.join(", ")}. If that is wrong, pass writableWorkspacePaths explicitly or reword the boundaries before work runs.` };
  }
  return { source: "none", paths: [], message: "No write limits were stated; workers may change any project file their task needs." };
}
