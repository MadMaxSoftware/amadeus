import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Workers sometimes keep their own scratch notes in a new hidden folder in the
 * project (".notes/", ".agent-scratch/" …). Those files are not the task's
 * change: new files in a dot-folder the project does not already have are
 * left out of the patch unless the task names that folder or file. Hidden
 * folders that are a tool's own project configuration stay, because they are
 * how a project configures that tool. Decided by rule, never by one project's
 * or machine's folder names.
 */
const PROJECT_CONFIGURATION_DOT_FOLDERS = new Set([".github", ".gitlab", ".gitea", ".forgejo", ".circleci", ".buildkite",
  ".azure-pipelines", ".devcontainer", ".vscode", ".idea", ".husky", ".changeset", ".storybook", ".cargo", ".mvn",
  ".gradle", ".config", ".well-known", ".docker", ".helm", ".yarn"]);

function runGit(workspace: string, args: string[]): string {
  return execFileSync("git", ["-c", `safe.directory=${workspace}`, "-C", workspace, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024,
  });
}

/** Remove new dot-folders the task did not name; returns the removed folders (Git-relative). */
export function removeUnrequestedScratch(workspace: string, taskText: string): string[] {
  const list = (args: string[]) => runGit(workspace, args).split("\0").filter(Boolean);
  const committed = list(["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
  const committedSet = new Set(committed);
  const added = [...new Set([...list(["ls-files", "--others", "--exclude-standard", "-z"]),
    ...list(["ls-files", "--cached", "-z"]).filter((path) => !committedSet.has(path))])];
  const task = taskText.replaceAll("\\", "/").toLowerCase();
  const roots = new Set<string>();
  for (const path of added) {
    const parts = path.split("/");
    const index = parts.slice(0, -1).findIndex((part) => part.startsWith(".") && part !== "." && part !== "..");
    if (index < 0) continue;
    const folder = parts.slice(0, index + 1).join("/");
    const name = parts[index].toLowerCase();
    if (PROJECT_CONFIGURATION_DOT_FOLDERS.has(name)) continue;
    if (committed.some((entry) => entry.startsWith(`${folder}/`))) continue;
    if (task.includes(name) || task.includes(path.toLowerCase())) continue;
    roots.add(folder);
  }
  for (const root of roots) {
    runGit(workspace, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", root]);
    rmSync(join(workspace, ...root.split("/")), { recursive: true, force: true });
  }
  return [...roots].sort();
}
