/**
 * Checks a goal names in its own words. When doneWhen (or the task) says
 * "`pytest -q` passes", "`python tools/check.py` prints OK" or "`npm run build`
 * refuses with a message naming X", Amadeus runs exactly those commands in the
 * isolated workspace before it accepts "complete", and compares each outcome
 * with what the goal says it should be. A worker's claim that they passed is
 * not enough.
 *
 * Only the project's own tools and interpreters are accepted, in a fixed shape:
 * no shell operators, no paths outside the project, no inline code, no package
 * downloads. Anything else is listed as skipped with its reason, so the owner
 * can correct the wording before work starts.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type NamedCheckExpectation = { kind: "passes" | "prints" | "refuses"; text?: string };
export type NamedCheck = { command: string; program: string; args: string[]; expectation: NamedCheckExpectation };
export type SkippedCommand = { command: string; reason: string };

const SHELL_OPERATORS = /[|&;<>$`()]|\b2>/;
const PYTHON = new Set(["python", "python3"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn"]);
const SUBCOMMANDS: Record<string, Set<string>> = {
  go: new Set(["test", "vet", "build"]),
  dotnet: new Set(["test", "build"]),
  cargo: new Set(["test", "build", "check"]),
};
const PYTHON_MODULES = new Set(["pytest", "unittest"]);
const SCRIPT_EXTENSIONS: Record<string, RegExp> = { python: /\.py$/i, node: /\.(?:mjs|cjs|js|ts)$/i };
// Words that end a command written plainly in a sentence.
const STOP_WORDS = new Set(["passes", "pass", "passed", "succeeds", "succeed", "prints", "print", "outputs", "output", "shows",
  "refuses", "refuse", "rejects", "fails", "fail", "and", "then", "with", "returns", "return", "exits", "exit", "should", "must",
  "is", "are", "when", "to", "that", "without", "so", "or", "but", "both", "all", "each", "also", "cleanly", "successfully"]);
// A program word must be followed by this shape to count as a plain-prose command (so "go to the page" is prose).
const PLAIN_START = /\b(?:python3?\s+(?:-m\s+[\w.]+|[\w./\\-]+\.py\b)|pytest\b|(?:npm|pnpm|yarn)\s+(?:test|t|run|run-script)\b|node\s+(?:--test\b|[\w./\\-]+\.(?:mjs|cjs|js|ts)\b)|go\s+(?:test|vet|build)\b|dotnet\s+(?:test|build)\b|cargo\s+(?:test|build|check)\b)/g;

/** Split a command into words, keeping simple quoted arguments together. */
function words(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3]);
}

function packageScripts(projectRoot: string | undefined): Record<string, string> | null {
  if (!projectRoot) return null;
  try { return JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")).scripts ?? {}; } catch { return {}; }
}

/** Why a command may not run, or null when it is one of the project's own tools in an accepted shape. */
export function namedCommandProblem(command: string, projectRoot?: string): string | null {
  if (SHELL_OPERATORS.test(command)) return "uses shell operators; only a single project tool command is run";
  const [program, ...args] = words(command);
  const outside = args.find((arg) => /^[\\/]/.test(arg) || /^[A-Za-z]:[\\/]/.test(arg) || arg.replaceAll("\\", "/").split("/").includes("..")
    || /^https?:/i.test(arg));
  if (outside) return `points outside the project (${outside})`;
  const scriptInProject = (path: string, kind: "python" | "node") => {
    if (!SCRIPT_EXTENSIONS[kind].test(path)) return `${path} is not a ${kind} script`;
    if (projectRoot && !existsSync(join(projectRoot, ...path.replaceAll("\\", "/").split("/")))) return `${path} is not in the project`;
    return null;
  };
  if (PYTHON.has(program)) {
    if (args[0] === "-c") return "inline code is not run";
    if (args[0] === "-m") return PYTHON_MODULES.has(args[1] ?? "") ? null : `python -m ${args[1] ?? ""} is not a test runner Amadeus runs`;
    return args[0] ? scriptInProject(args[0], "python") : "no script named";
  }
  if (program === "pytest") return null;
  if (program === "node") return args[0] === "--test" ? null : args[0] ? scriptInProject(args[0], "node") : "no script named";
  if (PACKAGE_MANAGERS.has(program)) {
    const scripts = packageScripts(projectRoot);
    const script = args[0] === "test" || args[0] === "t" ? "test" : args[0] === "run" || args[0] === "run-script" ? args[1] : null;
    if (!script) return `${program} ${args[0] ?? ""} is not a project script`;
    if (scripts && !scripts[script]) return `package.json has no "${script}" script`;
    if (scripts && script === "test" && /no test specified/i.test(scripts.test)) return "package.json has only the placeholder test script";
    return null;
  }
  if (SUBCOMMANDS[program]) return SUBCOMMANDS[program].has(args[0] ?? "") ? null : `${program} ${args[0] ?? ""} is not a check Amadeus runs`;
  return `${program} is not one of the project's own test tools or interpreters`;
}

/** What the words after a command say it must do. */
function expectationIn(text: string): NamedCheckExpectation {
  const named = /\b(?:naming|names|mentioning|mentions|containing|contains|saying|says)\s+["'`“]?([^\s"'`”,;]+?)["'`”]?(?=[\s,;.]|$)/i.exec(text)?.[1];
  if (/\b(?:refuses?|rejects?|fails?|errors?|exits?\s+(?:non-?zero|with an error))\b/i.test(text)) {
    return named ? { kind: "refuses", text: named } : { kind: "refuses" };
  }
  const printed = /\b(?:prints?|outputs?|shows?|reports?)\s+["'`“]?([^\s"'`”,;]+?)["'`”]?(?=[\s,;.]|$)/i.exec(text)?.[1];
  return printed ? { kind: "prints", text: printed } : { kind: "passes" };
}

export function describeExpectation(expectation: NamedCheckExpectation): string {
  return expectation.kind === "prints" ? `prints ${expectation.text}`
    : expectation.kind === "refuses" ? (expectation.text ? `refuses with a message naming ${expectation.text}` : "refuses")
    : "passes";
}

/** Runnable commands the goal names, each with what it must do, plus commands that will not be run and why. */
export function extractNamedChecks(text: string | null | undefined, options: { projectRoot?: string } = {}): { checks: NamedCheck[]; skipped: SkippedCommand[] } {
  const source = String(text ?? "");
  const found: Array<{ command: string; start: number; end: number; fromCodeSpan: boolean }> = [];
  // Code spans first; blank them out so the plain-prose scan does not see them twice.
  let prose = source.replace(/`([^`\n]+)`/g, (match, inner: string, offset: number) => {
    if (/\s/.test(inner.trim())) found.push({ command: inner.trim(), start: offset, end: offset + match.length, fromCodeSpan: true });
    return " ".repeat(match.length);
  });
  for (const match of prose.matchAll(PLAIN_START)) {
    const start = match.index!;
    const tokens: string[] = [];
    let end = start;
    for (const token of prose.slice(start).matchAll(/\S+/g)) {
      const raw = token[0];
      const clean = raw.replace(/[,;:]+$/, "").replace(/\.$/, (dot) => (/\.\.\.$/.test(raw) ? dot : ""));
      if (tokens.length && STOP_WORDS.has(clean.toLowerCase())) break;
      tokens.push(clean);
      end = start + token.index! + raw.length;
      if (clean !== raw) break;
    }
    if (tokens.length) found.push({ command: tokens.join(" "), start, end, fromCodeSpan: false });
  }
  prose = "";
  found.sort((left, right) => left.start - right.start);
  const checks: NamedCheck[] = [];
  const skipped: SkippedCommand[] = [];
  const seen = new Set<string>();
  found.forEach((entry, index) => {
    if (seen.has(entry.command)) return;
    seen.add(entry.command);
    const problem = namedCommandProblem(entry.command, options.projectRoot);
    if (problem) {
      // Plain prose that only looked like a command is not worth reporting; a code span is.
      if (entry.fromCodeSpan) skipped.push({ command: entry.command, reason: problem });
      return;
    }
    // The expectation is read from the words after the command, up to the next command or the end of the clause.
    const until = Math.min(found[index + 1]?.start ?? source.length, ...[";", ". ", ".\n"]
      .map((stop) => source.indexOf(stop, entry.end)).filter((position) => position >= 0), source.length);
    const [program, ...args] = words(entry.command);
    checks.push({ command: entry.command, program, args, expectation: expectationIn(source.slice(entry.end, until)) });
  });
  return { checks, skipped };
}

export type NamedCheckResult = { passed: boolean; reason: string; firstErrorLine: string | null; couldNotRun: boolean };

/** Compare one command's outcome with what the goal says it should be. */
export function evaluateNamedCheck(expectation: NamedCheckExpectation, execution: { exitCode: number | null; stdout?: string; stderr?: string;
  timedOut?: boolean; signal?: string | null; error?: string }): NamedCheckResult {
  const output = `${execution.stdout ?? ""}\n${execution.stderr ?? ""}`;
  const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const firstErrorLine = lines.find((line) => /error|exception|fail|not ok|assert|refus|denied|missing/i.test(line)) ?? lines[0] ?? null;
  if (execution.timedOut || execution.error || execution.signal || execution.exitCode === null) {
    const why = execution.timedOut ? "timed out" : execution.error ? execution.error.split(/\r?\n/)[0] : `ended by ${execution.signal ?? "an unknown cause"}`;
    return { passed: false, reason: `could not run (${why})`, firstErrorLine: firstErrorLine ?? why, couldNotRun: true };
  }
  const contains = (text?: string) => !text || output.toLowerCase().includes(text.toLowerCase());
  if (expectation.kind === "refuses") {
    if (execution.exitCode === 0) return { passed: false, reason: "did not refuse (exited 0)", firstErrorLine: lines[0] ?? null, couldNotRun: false };
    return contains(expectation.text)
      ? { passed: true, reason: `refused (exit ${execution.exitCode})`, firstErrorLine, couldNotRun: false }
      : { passed: false, reason: `refused, but did not name ${expectation.text}`, firstErrorLine, couldNotRun: false };
  }
  if (execution.exitCode !== 0) return { passed: false, reason: `exited ${execution.exitCode}`, firstErrorLine, couldNotRun: false };
  if (expectation.kind === "prints" && !contains(expectation.text)) {
    return { passed: false, reason: `did not print ${expectation.text}`, firstErrorLine: lines.at(-1) ?? null, couldNotRun: false };
  }
  return { passed: true, reason: expectation.kind === "prints" ? `printed ${expectation.text}` : "passed", firstErrorLine: null, couldNotRun: false };
}

const MISSING_DATA = /\b(?:no data|missing data|data (?:is |was |were )?(?:missing|unavailable)|not available|unavailable|no measurements?|not measured|could not be measured|n\/a)\b/i;

/** A worker's statements that a measure had no data: each is a claim the owner should see as unverified. */
export function missingDataClaims(decision: { summary?: string | null; evidence?: string[] | null }): string[] {
  const statements = [...String(decision.summary ?? "").split(/(?<=[.!?])\s+/), ...(decision.evidence ?? [])]
    .map((statement) => statement.trim()).filter(Boolean);
  return [...new Set(statements.filter((statement) => MISSING_DATA.test(statement)))];
}
