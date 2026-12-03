/**
 * New code that only its own tests reach. When a patch adds a source file and the
 * only files that import it are test files, the program's behaviour did not change
 * however many tests now pass. This is a report check, never a gate: the completion
 * audit names such files and marks the claims about them unverified.
 *
 * The importer scan is light and per language: JavaScript/TypeScript (import,
 * export-from, require, dynamic import with relative paths), Python (import and
 * from-import, absolute and relative) and Go (packages imported by directory).
 * Other languages are reported as "not checked", never as passing.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

type Language = "js" | "python" | "go";

const LANGUAGE_BY_EXTENSION: Record<string, Language> = {
  ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "js", ".ts": "js", ".mts": "js", ".cts": "js", ".tsx": "js",
  ".py": "python", ".go": "go",
};
// Code the scan does not follow, named so the report can say which language was not checked.
const UNSUPPORTED: Record<string, string> = {
  ".cs": "C#", ".fs": "F#", ".vb": "Visual Basic", ".java": "Java", ".kt": "Kotlin", ".scala": "Scala", ".rb": "Ruby",
  ".rs": "Rust", ".php": "PHP", ".swift": "Swift", ".c": "C", ".h": "C", ".cc": "C++", ".cpp": "C++", ".hpp": "C++",
  ".m": "Objective-C", ".dart": "Dart", ".ex": "Elixir", ".exs": "Elixir", ".lua": "Lua", ".pl": "Perl", ".r": "R",
};
const SKIPPED_FOLDERS = new Set([".git", "node_modules", ".venv", "venv", "env", "__pycache__", "dist", "build", "out", "target",
  "coverage", ".tox", ".mypy_cache", ".pytest_cache", "vendor", "bin", "obj", ".next", ".cache"]);
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 1_000_000;

const normalize = (path: string) => path.replaceAll("\\", "/").replace(/^\.\//, "");
const extensionOf = (path: string) => /(\.[^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";

/** Test files by the common conventions of each language. */
export function isTestFile(path: string): boolean {
  const normalized = normalize(path);
  const parts = normalized.split("/");
  const name = parts.at(-1) ?? "";
  const folders = parts.slice(0, -1).map((part) => part.toLowerCase());
  if (folders.some((folder) => ["test", "tests", "__tests__", "spec", "specs", "testing", "testdata"].includes(folder))) return true;
  if (parts.slice(0, -1).some((folder) => /[.]Tests?$|Tests$/.test(folder))) return true;
  return /^test_.*\.py$|_test\.py$|^conftest\.py$/i.test(name)
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(name)
    || /_test\.go$/.test(name)
    || /(?:Tests?|Spec)\.(?:cs|fs|vb|java|kt|scala|swift)$/.test(name)
    || /_spec\.rb$|_test\.rb$|^test_.*\.rb$/.test(name)
    || /_test\.(?:exs|dart)$|Test\.php$/.test(name);
}

/** Files a unified Git patch creates. */
export function newPathsFromPatch(patchText: string): string[] {
  const added: string[] = [];
  let current: string | null = null;
  for (const line of patchText.split(/\r?\n/)) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) { current = header[2]; continue; }
    if (current && /^new file mode /.test(line)) { added.push(current); current = null; }
  }
  return [...new Set(added)];
}

function listSourceFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (folder: string, relative: string) => {
    if (files.length >= MAX_FILES) return;
    let entries: string[];
    try { entries = readdirSync(folder); } catch { return; }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return;
      const path = join(folder, entry);
      const rel = relative ? `${relative}/${entry}` : entry;
      let stats;
      try { stats = statSync(path); } catch { continue; }
      if (stats.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry)) walk(path, rel);
      } else if (LANGUAGE_BY_EXTENSION[extensionOf(entry)] && stats.size <= MAX_FILE_BYTES) {
        files.push(rel);
      }
    }
  };
  walk(root, "");
  return files;
}

const stripExtension = (path: string) => path.replace(/\.[cm]?[jt]sx?$/i, "");

/** Relative specifiers a JavaScript/TypeScript file imports. */
function jsSpecifiers(text: string): string[] {
  const found: string[] = [];
  for (const pattern of [/\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of text.matchAll(pattern)) found.push(match[1]);
  }
  return found.filter((specifier) => specifier.startsWith("."));
}

function jsImports(importer: string, text: string, target: string): boolean {
  const base = posix.dirname(importer);
  const wanted = stripExtension(target);
  return jsSpecifiers(text).some((specifier) => {
    const resolved = posix.normalize(posix.join(base, specifier));
    return stripExtension(resolved) === wanted || `${resolved}/index` === wanted;
  });
}

/** Dotted names a Python file imports, with relative imports resolved against its own package. */
function pythonModules(importer: string, text: string): string[] {
  const modules: string[] = [];
  const packageParts = posix.dirname(importer).split("/").filter((part) => part && part !== ".");
  const resolveRelative = (dots: number, rest: string) => {
    const parts = packageParts.slice(0, Math.max(0, packageParts.length - (dots - 1)));
    return [...parts, ...(rest ? rest.split(".") : [])].join(".");
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "");
    const plain = /^\s*import\s+(.+)$/.exec(line);
    if (plain) {
      for (const item of plain[1].split(",")) {
        const name = item.trim().split(/\s+as\s+/)[0].trim();
        if (/^[\w.]+$/.test(name)) modules.push(name);
      }
      continue;
    }
    const from = /^\s*from\s+(\.*)([\w.]*)\s+import\s+\(?\s*([^)]*)/.exec(line);
    if (!from) continue;
    const dots = from[1].length;
    const module = dots ? resolveRelative(dots, from[2]) : from[2];
    if (module) modules.push(module);
    for (const item of from[3].split(",")) {
      const name = item.trim().split(/\s+as\s+/)[0].trim();
      if (/^\w+$/.test(name)) modules.push(module ? `${module}.${name}` : name);
    }
  }
  return modules;
}

/** Every dotted name a Python file can be imported by: its full path and each shorter tail (for src layouts and sys.path setups). */
function pythonNames(target: string): string[] {
  const parts = target.replace(/\.py$/i, "").split("/");
  if (parts.at(-1) === "__init__") parts.pop();
  const names: string[] = [];
  for (let start = 0; start < parts.length; start += 1) names.push(parts.slice(start).join("."));
  return names.filter(Boolean);
}

/** Import paths a Go file names. */
function goImports(text: string): string[] {
  const found: string[] = [];
  for (const block of text.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
    for (const match of block[1].matchAll(/"([^"]+)"/g)) found.push(match[1]);
  }
  for (const match of text.matchAll(/\bimport\s+(?:[\w.]+\s+)?"([^"]+)"/g)) found.push(match[1]);
  return found;
}

export type ReachEntry = { path: string; importers: string[] };
export type TestOnlyReach = { reachedOnlyByTests: ReachEntry[]; reached: ReachEntry[]; notChecked: Array<{ path: string; reason: string }> };

/** For each new source file, which files import it, and whether those are only tests. */
export function checkTestOnlyReach(root: string, newPaths: string[]): TestOnlyReach {
  const result: TestOnlyReach = { reachedOnlyByTests: [], reached: [], notChecked: [] };
  const added = newPaths.map(normalize);
  const addedSet = new Set(added);
  const targets: Array<{ path: string; language: Language }> = [];
  for (const path of added) {
    if (isTestFile(path)) continue;
    const extension = extensionOf(path);
    const language = LANGUAGE_BY_EXTENSION[extension];
    if (language) targets.push({ path, language });
    else if (UNSUPPORTED[extension]) result.notChecked.push({ path, reason: `not checked: ${UNSUPPORTED[extension]} imports are not scanned` });
  }
  if (!targets.length) return result;
  const files = listSourceFiles(root);
  const texts = new Map<string, string>();
  const text = (path: string) => {
    if (!texts.has(path)) { try { texts.set(path, readFileSync(join(root, path), "utf8")); } catch { texts.set(path, ""); } }
    return texts.get(path)!;
  };
  for (const target of targets) {
    let importers: string[];
    if (target.language === "go") {
      const folder = posix.dirname(target.path);
      const samePackage = files.filter((file) => file !== target.path && posix.dirname(file) === folder && file.endsWith(".go") && !isTestFile(file));
      // A file added to an existing package is used without any import; an import scan cannot tell.
      if (samePackage.some((file) => !addedSet.has(file))) {
        result.notChecked.push({ path: target.path, reason: "not checked: a Go file in an existing package is used without an import" });
        continue;
      }
      importers = files.filter((file) => file.endsWith(".go") && posix.dirname(file) !== folder
        && goImports(text(file)).some((path) => path === folder || path.endsWith(`/${folder}`)));
      importers.push(...files.filter((file) => posix.dirname(file) === folder && isTestFile(file)));
    } else if (target.language === "python") {
      const names = new Set(pythonNames(target.path));
      importers = files.filter((file) => file !== target.path && file.endsWith(".py") && pythonModules(file, text(file)).some((module) => names.has(module)));
    } else {
      importers = files.filter((file) => file !== target.path && LANGUAGE_BY_EXTENSION[extensionOf(file)] === "js" && jsImports(file, text(file), target.path));
    }
    importers = [...new Set(importers)].sort();
    if (importers.length && importers.every(isTestFile)) result.reachedOnlyByTests.push({ path: target.path, importers });
    else if (importers.length) result.reached.push({ path: target.path, importers });
  }
  return result;
}

/** A worker's statements that name one of these files: unverified when the file is reached only by tests. */
export function relatedClaims(decision: { summary?: string | null; evidence?: string[] | null }, paths: string[]): string[] {
  if (!paths.length) return [];
  const statements = [...String(decision.summary ?? "").split(/(?<=[.!?])\s+/), ...(decision.evidence ?? [])]
    .map((statement) => statement.trim()).filter(Boolean);
  const names = paths.flatMap((path) => {
    const file = posix.basename(normalize(path));
    const stem = file.replace(/\.[^.]+$/, "");
    return [normalize(path), file, ...(stem.length >= 4 ? [stem] : [])];
  }).map((name) => name.toLowerCase());
  return [...new Set(statements.filter((statement) => names.some((name) => statement.toLowerCase().includes(name))))];
}
