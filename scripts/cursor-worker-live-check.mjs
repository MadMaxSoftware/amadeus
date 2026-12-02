/**
 * Live check of a Cursor development worker: no Cursor configuration (the
 * installed, signed-in Cursor agent CLI is detected), the Codex MXC sandbox,
 * file edits and one shell command. Makes ONE real Cursor subscription call on
 * a throwaway git project next to this repository, then deletes it (set
 * LIVE_KEEP=1 to keep it).
 * Usage: npm run cursor:worker-live-check
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = process.cwd();
const scratch = process.env.LIVE_SCRATCH || join(repo, "..", "amadeus-cursor-worker-live-check");
const src = (name) => pathToFileURL(join(repo, "src", name)).href;
const { CursorWorkerDriver } = await import(src("cursor-worker-driver.ts"));
const { writeDevelopmentManifest } = await import(src("development-project.ts"));
const { resolveWorkerWorkspaceRoot } = await import(src("worker-workspace-root.ts"));

const project = join(scratch, "live-cursor-project");
const stateRoot = join(scratch, "live-cursor-state");
for (const old of [project, stateRoot, join(scratch, ".amadeus-worker-workspaces")]) rmSync(old, { recursive: true, force: true });
mkdirSync(project, { recursive: true });
mkdirSync(stateRoot, { recursive: true });
writeFileSync(join(project, "README.md"), "fixture\n");
writeFileSync(join(project, "package.json"), JSON.stringify({ name: "fixture", private: true }) + "\n");
const git = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" });
git("init", "-q"); git("add", "."); git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-qm", "init");

const manifest = join(stateRoot, "manifest.json");
writeDevelopmentManifest(project, manifest);
const config = join(stateRoot, "stage-worker.json");
// The same shape the supervisor hands a routed Cursor development step.
writeFileSync(config, JSON.stringify({ developmentMode: true, deniedSourceRoot: project, writableWorkspacePaths: ["."],
  model: null, maximumRuntimeSeconds: 600, maximumIdleSeconds: 180, enabled: true, dispatchAuthorized: true,
  implementationPrepared: true, implementationDispatchAuthorized: true, readOnlyOnly: false }, null, 2));

const driver = new CursorWorkerDriver({ config, manifest, workspaceRoot: resolveWorkerWorkspaceRoot(project, stateRoot),
  artifactRoot: join(stateRoot, "patches"), heartbeatSeconds: 30 });
const progress = [];
const started = Date.now();
try {
  const result = await driver.run({
    jobId: "live-cursor-check", attempt: 1, reservedCredits: 0, goalId: null, goalIteration: null,
    objective: "Create a file named hello.txt containing exactly the text: hi from cursor. Then run the shell command `git status --short` and include its output in a one-sentence reply. Do not change any other file.",
    signal: new AbortController().signal, heartbeat: () => {}, progress: (p) => progress.push(p.summary),
  });
  const patch = result.patch ? readFileSync(result.patch.path, "utf8") : null;
  const ok = Boolean(patch?.includes("hello.txt"));
  if (!ok) process.exitCode = 1;
  console.log(JSON.stringify({ ok, seconds: Math.round((Date.now() - started) / 1000), outcome: result.outcome.slice(0, 300),
    changedFiles: result.patch?.changedFiles ?? 0, patchMentionsHello: Boolean(patch?.includes("hello.txt")), progress }, null, 2));
} catch (error) {
  const artifacts = join(stateRoot, "patches");
  const tail = (name) => existsSync(join(artifacts, name)) ? readFileSync(join(artifacts, name), "utf8").slice(-2500) : null;
  console.log(JSON.stringify({ ok: false, seconds: Math.round((Date.now() - started) / 1000),
    error: String(error?.message ?? error).slice(0, 2000), progress,
    acceptance: tail("live-cursor-check-a1.cursor-isolation.acceptance.jsonl"),
    stderr: tail("live-cursor-check-a1.cursor-stderr.txt") }, null, 2));
  process.exitCode = 1;
}

process.on("exit", () => { if (!process.env.LIVE_KEEP) rmSync(scratch, { recursive: true, force: true }); });
