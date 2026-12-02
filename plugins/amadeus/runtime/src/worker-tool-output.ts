import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Test runners and language tools leave scratch output in the folder they run
 * in. A worker's job is its project change, so that output must never count
 * as a change: it is removed before the cleanliness check and before the patch
 * is captured. Only paths Git does not track are ever considered, and each is
 * recognised by the tool's own naming convention, never by a project's or a
 * machine's folder names.
 */

// Folder names the tools themselves choose for caches and reports.
const TOOL_OUTPUT_FOLDER = /^(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.hypothesis|\.tox|\.nox|htmlcov|\.nyc_output|TestResults|pytest-of-[^/]+)$/i;
// File names the tools themselves choose for coverage data and bytecode.
const TOOL_OUTPUT_FILE = /^(?:\.coverage(?:\.[^/]+)?|[^/]+\.py[co])$/i;
// pytest numbers every temporary folder it makes: a test's own folder is the
// test's name cut to 30 characters plus a counter (tmp_path / tmpdir), and
// fixtures' folders are their chosen name plus a counter (mktemp). A folder
// holding only numbered folders, at least one a test's own, is a pytest base
// temp folder, whatever the worker called it (--basetemp).
const PYTEST_NUMBERED_FOLDER = /^(?:[\w.-]+\d+|pytest-current)$/i;
const PYTEST_TEST_FOLDER = /^(?:test[\w-]{0,30}\d+|pytest-\d+)$/i;

function runGit(workspace: string, args: string[]): string {
  return execFileSync("git", ["-c", `safe.directory=${workspace}`, "-C", workspace, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024,
  });
}

function isPytestBaseTemp(directory: string): boolean {
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return false; }
  const folders = entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink());
  return folders.length > 0 && folders.length === entries.length
    && folders.every((entry) => PYTEST_NUMBERED_FOLDER.test(entry.name))
    && folders.some((entry) => PYTEST_TEST_FOLDER.test(entry.name));
}

/** The untracked tool-output roots in these untracked paths (Git-relative, forward slashes). */
export function toolOutputRoots(workspace: string, untrackedPaths: string[]): string[] {
  const roots = new Set<string>();
  const checkedFolders = new Map<string, boolean>();
  for (const path of untrackedPaths) {
    const parts = path.split("/");
    let root: string | null = null;
    for (let index = 0; index < parts.length - 1 && !root; index += 1) {
      const folder = parts.slice(0, index + 1).join("/");
      if (TOOL_OUTPUT_FOLDER.test(parts[index])) { root = folder; break; }
      if (!checkedFolders.has(folder)) checkedFolders.set(folder, isPytestBaseTemp(join(workspace, ...parts.slice(0, index + 1))));
      if (checkedFolders.get(folder)) root = folder;
    }
    if (!root && TOOL_OUTPUT_FILE.test(parts.at(-1)!)) root = path;
    if (root) roots.add(root);
  }
  // A tool-output root must hold nothing from the committed snapshot.
  return [...roots].filter((root) => !runGit(workspace, ["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", root]))
    .filter((root) => !lstatSync(join(workspace, ...root.split("/"))).isSymbolicLink()).sort();
}

/**
 * Remove untracked test-runner and tool output from a worker workspace.
 * Returns the removed roots so the job's evidence can say what was dropped.
 */
export function removeToolOutput(workspace: string): string[] {
  const list = (args: string[]) => runGit(workspace, args).split("\0").filter(Boolean);
  const committed = new Set(list(["ls-tree", "-r", "--name-only", "-z", "HEAD"]));
  // New paths: untracked files, and new files an earlier capture marked intent-to-add.
  const added = [...list(["ls-files", "--others", "--exclude-standard", "-z"]),
    ...list(["ls-files", "--cached", "-z"]).filter((path) => !committed.has(path))];
  const roots = toolOutputRoots(workspace, [...new Set(added)]);
  for (const root of roots) {
    runGit(workspace, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", root]);
    rmSync(join(workspace, ...root.split("/")), { recursive: true, force: true });
  }
  return roots;
}
