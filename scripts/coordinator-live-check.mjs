/**
 * Live end-to-end check of one small goal through the whole Amadeus coordinator
 * (delegate_work -> run_goal -> routed worker -> isolation acceptance -> model
 * call -> verified patch), using this checkout's packaged runtime and a
 * throwaway state folder, so the owner's real Amadeus state is never touched.
 * Makes real subscription model calls (one small task). Deletes its scratch
 * folders afterwards (set LIVE_KEEP=1 to keep them).
 * Usage: npm run coordinator:live-check
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = process.cwd();
const scratch = process.env.LIVE_SCRATCH || join(repo, "..", "amadeus-coordinator-live-check");
const state = mkdtempSync(join(tmpdir(), "amadeus-live-state-"));
process.env.AMADEUS_HOME = state;
const scripts = (name) => pathToFileURL(join(repo, "plugins", "amadeus", "scripts", name)).href;
const runtime = await import(scripts("server-runtime.mjs"));
await runtime.ensureRuntime();
const { callTool } = await import(scripts("tool-dispatch.mjs"));
const { Coordinator } = runtime;

rmSync(scratch, { recursive: true, force: true });
const project = join(scratch, "live-project");
mkdirSync(project, { recursive: true });
writeFileSync(join(project, "README.md"), "fixture\n");
const git = (...args) => execFileSync("git", ["-C", project, ...args], { encoding: "utf8" });
git("init", "-q"); git("add", "."); git("-c", "user.email=fixture@example.invalid", "-c", "user.name=fixture", "commit", "-qm", "init");

// Amadeus's own layout, rooted in the throwaway AMADEUS_HOME (the background run rebuilds the same paths).
const paths = runtime.productionPaths;
const configRoot = join(paths.operations, "..");
mkdirSync(configRoot, { recursive: true });
for (const name of ["operations-review.json", "worker-config.json", "cursor-worker-config.json"]) {
  writeFileSync(join(configRoot, name), readFileSync(join(repo, "plugins", "amadeus", "runtime", "config-templates", name)));
}
if (!paths.stateRoot.startsWith(state)) throw new Error("The live check must not use the owner's real Amadeus state");
const limits = new Coordinator(paths.database);
limits.configureSpendingLimit(100);
limits.configureCreditLimits({ perJob: 5, daily: 20, weekly: 50 });
limits.close();

const started = Date.now();
let goalId = null;
try {
  const created = await callTool("delegate_work", {
    task: "Create a file named hello.txt in the project root containing exactly the text: hi from amadeus",
    doneWhen: "hello.txt exists in the project root and contains exactly: hi from amadeus",
    boundaries: "Change only hello.txt.", idempotencyKey: `coordinator-live-${Date.now()}`, projectRoot: project,
  }, paths);
  goalId = String(created.workId);
  const run = await callTool("run_goal", { goalId }, paths);
  await new Promise((resolve) => setTimeout(resolve, 15_000));
  let status = await callTool("work_status", { goalId }, paths);
  while (!status.done && !/blocked|failed|stopped|needs|paused/i.test(String(status.stateLabel)) && Date.now() - started < 20 * 60_000) {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    status = await callTool("work_status", { goalId }, paths);
  }
  const events = (await callTool("goal_events", { goalId }, paths));
  const routes = (Array.isArray(events) ? events : events.events ?? []).filter((event) => event.kind === "route_selected")
    .map((event) => { try { const detail = JSON.parse(JSON.parse(event.detail).detail); return { provider: detail.provider, cursorAvailability: detail.cursorAvailability }; } catch { return null; } });
  const hello = join(project, "hello.txt");
  console.log(JSON.stringify({ goalId, seconds: Math.round((Date.now() - started) / 1000), runStarted: Boolean(run), done: status.done,
    stateLabel: status.stateLabel, routes, helloApplied: existsSync(hello) ? readFileSync(hello, "utf8") : null }, null, 2));
  if (!status.done) process.exitCode = 1;
} catch (error) {
  console.log(JSON.stringify({ ok: false, goalId, error: String(error?.stack ?? error).slice(0, 3000) }, null, 2));
  process.exitCode = 1;
} finally {
  if (!process.env.LIVE_KEEP) { rmSync(scratch, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); }
  else console.log(JSON.stringify({ kept: { scratch, state } }));
}
