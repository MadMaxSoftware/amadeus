/** MCP tool dispatch. */

import { dependencyHealth } from "./dependency-health.mjs";
import { deleteInventory, discoveryPreview, runDiscovery, viewInventory } from "./capability-discovery.mjs";
import { configureRuntime, onboardingStatus, recordDiscoveryChoice, setupPackagedRuntime } from "./privacy-onboarding.mjs";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { guardInstalledPluginTarget, writeLocalRepairArtifact } from "./self-repair-boundary.mjs";
import {
  activeRun,
  activeRunForGoal,
  cancelPending,
  executeSupervisor,
  lastRun,
  launchBackground,
  queuedGoalState,
  startUnblockedPending,
} from "./background-run.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveStateRoot } from "./amadeus-runtime.mjs";
import {
  approveProvider,
  checkForUpdate,
  declineUpdateConsent,
  defaultRegistryPath,
  defaultUpdatePaths,
  enableProvider,
  grantUpdateConsent,
  loadRegistry,
  marketplaceUpgradeCommandFor,
  readPluginVersion,
  runLifecycleStatus,
  saveRegistry,
  stableChannelLocalRoutingStatus,
} from "./amadeus-lifecycle.mjs";
import {
  Coordinator,
  ensureRuntime,
  goalPackagePath,
  inspectGoalExecutionPackage,
  productionPaths,
  refreshRepeatGoalPackage,
  writeDevelopmentManifest,
} from "./server-runtime.mjs";
import {
  cursorRoutePreflightProblem,
  jsonFile,
  normalizeRouteModel,
  object,
  optionalJsonFile,
  sha256,
  text,
  uuid,
  validateRoutePin,
  withCoordinator,
  writableWorkspacePaths,
} from "./server-common.mjs";
import { attemptDeterministicRecoveryForGoal, routedModelForJob, verifyJobReceipt } from "./receipt-recovery.mjs";
import {
  FULL_DETAIL_HINT,
  firstLineWithPointer,
  goalSummary,
  isMeaningfulProgressEvent,
  liveProgressSummary,
  oneLineWorkSummary,
  ownerWorkView,
  progressCursor,
  progressEventDelta,
  progressView,
  trimErrorText,
  withBackgroundHostState,
} from "./work-views.mjs";
import { completionAudit } from "./completion-report.mjs";

export async function createDefaultGoalPackage(goalId, paths, options = {}) {
  const packagePath = goalPackagePath(paths.packagesRoot, goalId);
  if (existsSync(packagePath)) {
    const existing = await jsonFile(packagePath);
    if (existing.mode !== "repeat" || existing.stages?.[0]?.role !== "development") {
      throw new Error("Existing idempotent goal uses a different execution profile");
    }
    if (options.projectRoot && resolve((await jsonFile(join(dirname(packagePath), existing.stages[0].manifest))).source.projectRoot) !== resolve(options.projectRoot)) throw new Error("This goal already belongs to a different project");
    return packagePath;
  }
  const packageRoot = dirname(packagePath);
  await mkdir(packageRoot, { recursive: true });
  const manifestPath = join(packageRoot, "source.manifest.json");
  if (typeof options.projectRoot !== "string" || !options.projectRoot.trim()) {
    throw new Error("Absolute projectRoot is required for new ordinary development goals");
  }
  const projectRoot = resolve(options.projectRoot);
  if (!isAbsolute(projectRoot)) throw new Error("projectRoot must be an absolute folder path");
  writeDevelopmentManifest(projectRoot, manifestPath);
  const manifestBytes = await readFile(manifestPath);
  const operations = await jsonFile(paths.operations);
  const descriptor = {
    schemaVersion: 1,
    goalId,
    mode: "repeat",
    developmentMode: true,
    routingMode: options.provider !== undefined || options.model !== undefined ? "pinned" : "automatic",
    provider: options.provider ?? operations.dispatch.provider,
    model: normalizeRouteModel(options.model ?? (options.provider === "cursor-browser-login" ? null : operations.dispatch.model), { pinned: options.provider !== undefined || options.model !== undefined }),
    reasoningEffort: options.reasoningEffort ?? operations.dispatch.reasoningEffort,
    stages: [{
      iteration: 1,
      name: "development",
      role: "development",
      manifest: "source.manifest.json",
      manifestSha256: sha256(manifestBytes),
      objectiveMode: "coordinator",
      allowedWritableWorkspacePaths: "caller-bounded",
      patchPolicy: "apply",
      maximumChangedFiles: null,
      maximumChangedLines: null,
    }],
  };
  await writeFile(packagePath, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8");
  return packagePath;
}

/** Worker checkpoints that do not change the goal's stage: a wait reports them as a compact delta. */
const PROGRESS_ONLY_KINDS = new Set(["worker_progress", "route_step_started", "route_step_completed"]);
/** Progress-only checkpoints are collected for this long before a wait returns them. */
const PROGRESS_BATCH_MS = 20_000;

/** Compact results stay under this many characters (terminal results, which carry the completion audit, are exempt). */
export const COMPACT_BUDGET = 2048;
const COMPACT_POINTER = "Cut to fit a compact update; work_status with includeTechnical:true has the full record.";
/** Per goal: the hashes of the large fields as last sent at each returned cursor (a few cursors are kept). */
const SENT_AT_CURSOR = new Map();
const valueHash = (value) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 12);

/**
 * Compact mode sends the goal text at most once: the caller has the task from
 * delegate_work/start_work, so task and doneWhen are replaced by a hash, and what
 * remains is sent only when it changed since the caller's cursor, without the
 * task text inside it. Economics, usage and work allocation are left out unless
 * they changed since that cursor.
 */
function withoutRepeats(result, goalId, afterCursor, taskText) {
  const out = { ...result };
  const previous = SENT_AT_CURSOR.get(goalId)?.get(afterCursor) ?? null;
  const remainingText = out.remaining ?? out.whatRemains ?? out.liveProgress?.remaining ?? null;
  if (out.task !== undefined || out.doneWhen !== undefined) out.goalTextHash = valueHash([taskText, out.doneWhen ?? null]);
  delete out.task; delete out.doneWhen; delete out.whatRemains;
  if (out.routing) { const { objective: _objective, ...routing } = out.routing; out.routing = routing; }
  const liveProgress = out.liveProgress ? { ...out.liveProgress } : null;
  if (liveProgress) delete liveProgress.remaining;
  const hashes = { remaining: valueHash(remainingText), economics: valueHash(out.economics ?? null), usage: valueHash(out.usage ?? null),
    workAllocation: valueHash(liveProgress?.workAllocation ?? null) };
  const carriesRemaining = ["remaining", "whatRemains"].some((key) => key in result) || (result.liveProgress && "remaining" in result.liveProgress);
  if (!carriesRemaining) { /* a compact delta never carried it: nothing to mark */ }
  else if (remainingText === null || remainingText === undefined) out.remaining = null;
  else if (taskText && String(remainingText).trim() === String(taskText).trim()) out.remaining = "same as task";
  else if (previous && previous.remaining === hashes.remaining) out.remaining = "unchanged";
  else {
    // Only the new text: any copy of the goal text inside it is replaced by a marker.
    out.remaining = taskText ? String(remainingText).split(String(taskText)).join("[task]") : String(remainingText);
    if (previous) out.remainingChanged = true;
  }
  out.remainingHash = hashes.remaining;
  for (const field of ["economics", "usage"]) if (out[field] !== undefined && previous && previous[field] === hashes[field]) delete out[field];
  if (liveProgress?.workAllocation !== undefined && previous && previous.workAllocation === hashes.workAllocation) delete liveProgress.workAllocation;
  if (liveProgress) out.liveProgress = liveProgress;
  // Anywhere else the goal text is quoted (the completion audit, a summary), it becomes a marker.
  if (taskText && taskText.trim().length >= 80) {
    const marked = (node) => typeof node === "string" ? node.split(taskText).join("[task]")
      : Array.isArray(node) ? node.map(marked)
      : node && typeof node === "object" ? Object.fromEntries(Object.entries(node).map(([key, value]) => [key, marked(value)])) : node;
    Object.assign(out, marked(out));
  }
  const returnedCursor = Number(out.progressCursor ?? afterCursor);
  const sent = SENT_AT_CURSOR.get(goalId) ?? new Map();
  sent.set(returnedCursor, hashes);
  while (sent.size > 16) sent.delete(sent.keys().next().value);
  SENT_AT_CURSOR.set(goalId, sent);
  return out;
}

/** Keep a compact result under budget: cut the longest strings to their first line (and 160 characters) until it fits. */
export function fitCompactBudget(result, budget = COMPACT_BUDGET) {
  let out = structuredClone(result);
  const size = () => JSON.stringify(out).length;
  if (size() <= budget) return out;
  out.moreDetail = COMPACT_POINTER;
  const leaves = [];
  const collect = (node, path) => {
    if (typeof node === "string") leaves.push(path);
    else if (node && typeof node === "object") for (const [key, value] of Object.entries(node)) collect(value, [...path, key]);
  };
  collect(out, []);
  const read = (path) => path.reduce((node, key) => node?.[key], out);
  const write = (path, value) => { path.slice(0, -1).reduce((node, key) => node[key], out)[path.at(-1)] = value; };
  const cuttable = leaves.filter((path) => path[0] !== "moreDetail").sort((left, right) => String(read(right)).length - String(read(left)).length);
  for (const path of cuttable) {
    if (size() <= budget) break;
    const value = String(read(path));
    const firstLine = value.split(/\r?\n/)[0];
    const cut = firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine;
    if (cut.length < value.length) write(path, cut === value ? value : `${cut}${cut.endsWith("…") ? "" : " …"}`);
  }
  // Still over: leave out the optional blocks, largest first, and say which.
  const optional = [["economics"], ["liveProgress", "workAllocation"], ["usage"], ["gitMilestone"], ["liveProgress"], ["routing"]];
  const omitted = [];
  for (const path of optional.sort((left, right) => JSON.stringify(read(right) ?? "").length - JSON.stringify(read(left) ?? "").length)) {
    if (size() <= budget) break;
    if (read(path) === undefined) continue;
    delete path.slice(0, -1).reduce((node, key) => node?.[key], out)?.[path.at(-1)];
    omitted.push(path.join("."));
  }
  if (omitted.length) out.omitted = omitted;
  if (size() > budget && Array.isArray(out.progressEvents) && out.progressEvents.length > 3) {
    out.progressEventsOmitted = out.progressEvents.length - 3;
    out.progressEvents = out.progressEvents.slice(-3);
  }
  return out;
}

/** Everything a compact (default) wait returns goes through here. */
function compactResult(result, goalId, afterCursor, taskText) {
  const deduplicated = withoutRepeats(result, goalId, afterCursor, taskText);
  const terminal = deduplicated.done === true || deduplicated.completionAudit !== undefined;
  return terminal ? deduplicated : fitCompactBudget(deduplicated);
}

/** A small update for the host chat: what moved since the cursor, not the whole goal record. */
function compactWorkUpdate(snapshot, cursor, events, message) {
  return {
    goalId: snapshot.goalId, compact: true, state: snapshot.state, stateLabel: snapshot.stateLabel ?? null,
    stage: snapshot.stage ?? null, route: snapshot.route ?? null, done: false,
    currentAction: snapshot.currentAction ?? null, lastProgressAt: snapshot.lastProgressAt ?? null,
    livenessAt: snapshot.livenessAt ?? null, possiblyStalled: snapshot.possiblyStalled === true, warning: snapshot.warning ?? null,
    changed: events.length > 0, progressCursor: cursor,
    progressEvents: progressEventDelta(events),
    summary: snapshot.summary ?? oneLineWorkSummary(snapshot),
    nextAction: "wait_for_work_update", keepOriginatingTurnOpen: true, doNotFinalize: true,
    message: events.length ? `${message} Only worker checkpoints changed, so this is a compact update; work_status has the full record.` : message,
  };
}

const SERVER_SCRIPT = fileURLToPath(new URL("./server.mjs", import.meta.url));

/**
 * Whether the project declares test commands for verification, and if not, the policy Amadeus
 * would suggest for the test setup it finds (exact JSON; nothing is written). The verifier
 * dry-runs the suggestion on an unchanged copy and reports the result in its receipt.
 */
export async function verificationPolicyView(projectRoot, coordinatorRoot = productionPaths?.coordinatorRoot) {
  if (!projectRoot || !coordinatorRoot) return null;
  try {
    const checks = await import(pathToFileURL(join(coordinatorRoot, "src", "verification-checks.mjs")).href);
    if (typeof checks.suggestVerifyPolicy !== "function") return null;
    if (checks.verifyPolicyDeclared(projectRoot)) return { declared: true, suggestion: null };
    const suggestion = checks.suggestVerifyPolicy(projectRoot);
    return { declared: false, suggestion,
      message: suggestion
        ? "No test policy is declared, so patches get integrity checks only. The suggested policy is dry-run on an unchanged copy of the project during verification; declaring it is the owner's choice."
        : "No test policy is declared and no runnable test setup was found, so patches get integrity checks only." };
  } catch { return null; }
}

/**
 * The write limits a goal will be held to, said back before any work runs: the
 * explicit writableWorkspacePaths when given, otherwise the paths read from the
 * goal's boundaries, so a misreading can be caught before it costs a run.
 */
export async function goalPathLimitsView(paths, goalId, writableWorkspacePaths, coordinatorRoot = paths?.coordinatorRoot ?? productionPaths?.coordinatorRoot) {
  if (!coordinatorRoot) return null;
  try {
    const limits = await import(pathToFileURL(join(coordinatorRoot, "src", "goal-path-limits.ts")).href);
    const goal = withCoordinator(paths.database, (c) => c.getGoal(goalId));
    const projectRoot = goal.project_root ? String(goal.project_root) : null;
    return limits.pathLimitsView({ constraintsText: goal.constraints_text, writableWorkspacePaths,
      exists: projectRoot ? (relativePath) => existsSync(join(projectRoot, ...relativePath.split("/"))) : undefined });
  } catch { return null; }
}

/**
 * The commands the goal names in doneWhen or the task, which Amadeus will run
 * before it accepts "complete", and any it will not run, with the reason. Shown
 * when work is delegated, so the owner can correct the wording first.
 */
export async function goalNamedChecksView(paths, goalId, coordinatorRoot = paths?.coordinatorRoot ?? productionPaths?.coordinatorRoot) {
  if (!coordinatorRoot) return null;
  try {
    const named = await import(pathToFileURL(join(coordinatorRoot, "src", "named-checks.ts")).href);
    const goal = withCoordinator(paths.database, (c) => c.getGoal(goalId));
    const { checks, skipped } = named.extractNamedChecks(`${goal.success_criteria ?? ""}
${goal.objective ?? ""}`,
      { projectRoot: goal.project_root ? String(goal.project_root) : undefined });
    const run = checks.map((check) => ({ command: check.command, mustDo: named.describeExpectation(check.expectation) }));
    return { run, skipped,
      message: run.length
        ? `Before accepting "complete", Amadeus will run: ${run.map((check) => `${check.command} (${check.mustDo})`).join("; ")}.${skipped.length ? ` Not run: ${skipped.map((entry) => `${entry.command} (${entry.reason})`).join("; ")}.` : ""} Correct doneWhen now if this is wrong.`
        : skipped.length ? `No named command will be run: ${skipped.map((entry) => `${entry.command} (${entry.reason})`).join("; ")}.`
        : "doneWhen names no runnable command; completion is judged on the worker's evidence and Amadeus's own checks." };
  } catch { return null; }
}

/** Starts queued goals that no live run is ahead of any more; a status read must never fail because of it. */
async function startUnblockedQueue(paths) {
  try { await startUnblockedPending(paths.database, SERVER_SCRIPT); } catch { /* the next status read retries */ }
}

/** Owner view of a goal waiting in the queue, saying plainly whether it will start by itself. */
function queuedView(result, queued) {
  if (queued.startsAutomatically) {
    return { ...result, state: "queued", startsAutomatically: true, waitingForGoalId: queued.ahead?.goalId ?? null,
      message: "Authorized work is queued and will start automatically when the current worker finishes." };
  }
  return { ...result, state: "queued", startsAutomatically: false, waitingForGoalId: queued.ahead?.goalId ?? null,
    message: `Queued work cannot start by itself: the run ahead of it in this project (goal ${queued.ahead?.goalId ?? "unknown"}) stopped unexpectedly and must be checked first. Check that goal with work_status; once it is resolved, call start_work for this goal.` };
}

export async function waitForWorkUpdate(goalId, afterCursor, timeoutSeconds, paths, options = {}) {
  const technical = options.includeTechnical === true || options.full === true;
  const result = await waitForWorkUpdateView(goalId, afterCursor, timeoutSeconds, paths, technical);
  if (technical) return result;
  const taskText = withCoordinator(paths.database, (coordinator) => String(coordinator.getGoal(goalId).objective ?? ""));
  return compactResult(result, goalId, afterCursor, taskText);
}

async function waitForWorkUpdateView(goalId, afterCursor, timeoutSeconds, paths, technical) {
  // Full history, raw event rows and untrimmed error text only when asked for.
  const eventList = (events) => technical ? events : progressEventDelta(events);
  const started = Date.now();
  const deadline = started + timeoutSeconds * 1000;
  let snapshot;
  let cursor = afterCursor;
  let gathered = [];
  await startUnblockedQueue(paths);
  do {
    // An unattended goal paused by a provider usage limit restarts itself once the window resets.
    if (withCoordinator(paths.database, (coordinator) => coordinator.resumeAfterUsageLimit(goalId))) {
      await callTool("start_work", { goalId }, paths);
    }
    const result = withCoordinator(paths.database, (coordinator) => {
      const next = progressView(coordinator, goalId, paths, technical);
      const events = coordinator.goalEvents(goalId);
      const latest = events.length ? Number(events.at(-1).sequence) : 0;
      return {
        snapshot: next,
        cursor: latest,
        events: events.filter((event) => Number(event.sequence) > afterCursor
          && isMeaningfulProgressEvent(event)),
      };
    });
    snapshot = withBackgroundHostState(result.snapshot, activeRunForGoal(paths.database, goalId));
    cursor = result.cursor;
    const originHostHandoff = snapshot.state === "waiting_on_origin_host";
    const terminal = snapshot.done || originHostHandoff || ["stopped_by_problem", "checking_what_happened", "needs_your_decision", "paused"].includes(snapshot.state);
    const progressOnly = result.events.length > 0 && result.events.every((event) => PROGRESS_ONLY_KINDS.has(String(event.kind)));
    gathered = progressOnly ? result.events : [];
    if (progressOnly && !terminal && !technical) {
      // Gather a few checkpoints into one update instead of returning on every worker command.
      if (Date.now() - started < PROGRESS_BATCH_MS && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(750, deadline - Date.now())));
        continue;
      }
      return compactWorkUpdate(snapshot, cursor, result.events, "The worker made progress.");
    }
    if (result.events.length > 0 || terminal) {
      const audit = terminal ? await completionAudit(goalId, paths) : undefined;
      return { ...snapshot, changed: result.events.length > 0, progressCursor: cursor, progressEvents: eventList(result.events),
        liveProgress: liveProgressSummary(snapshot),
        ...(audit ? { completionAudit: audit } : {}),
        ...(originHostHandoff ? { nextAction: "execute_origin_host_handoff_and_continue", keepOriginatingTurnOpen: true, doNotFinalize: true } : {}) };
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(750, deadline - Date.now())));
  } while (Date.now() < deadline);
  const originHostHandoff = snapshot?.state === "waiting_on_origin_host";
  const stillActive = snapshot?.state === "working" || snapshot?.state === "continuing" || snapshot?.state === "running"
    || snapshot?.state === "waiting_for_usage_reset";
  if (stillActive && !originHostHandoff && !technical) {
    if (gathered.length) return compactWorkUpdate(snapshot, cursor, gathered, "The worker made progress.");
    return compactWorkUpdate(snapshot, cursor, [], snapshot?.possiblyStalled
      ? `${snapshot.message} Last concrete checkpoint: ${snapshot.currentAction}.`
      : `No new work checkpoint arrived in this wait. Current action: ${snapshot?.currentAction ?? "continuing the bounded step"}.`);
  }
  return { ...snapshot, changed: gathered.length > 0, progressCursor: cursor, progressEvents: eventList(gathered),
    liveProgress: liveProgressSummary(snapshot),
    keepOriginatingTurnOpen: stillActive || originHostHandoff,
    nextAction: originHostHandoff ? "execute_origin_host_handoff_and_continue" : stillActive ? "wait_for_work_update" : undefined,
    doNotFinalize: stillActive || originHostHandoff,
    message: originHostHandoff
      ? "A saved host-side step is ready. Execute it from this originating turn, then record evidence and continue; do not enqueue another model worker."
      : stillActive
      ? snapshot?.possiblyStalled
        ? `${snapshot.message} Last concrete checkpoint: ${snapshot.currentAction}`
        : `No new work checkpoint arrived in this wait. Current action: ${snapshot?.currentAction ?? "continuing the bounded step"}. The worker last proved liveness at ${snapshot?.livenessAt ?? "an unknown time"}.`
      : (snapshot?.message ?? "No meaningful stage change was recorded during this wait.") };
}

/** The subscription provider the host chat runs on, from this plugin package's manifest. */
export function hostProvider() {
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  if (existsSync(join(pluginRoot, ".claude-plugin", "plugin.json"))) return "claude-subscription-signin";
  if (existsSync(join(pluginRoot, ".codex-plugin", "plugin.json"))) return "codex-chatgpt-signin";
  return "unknown";
}

export async function callTool(name, rawArguments, paths = productionPaths, backgroundOwner = null) {
  const args = object(rawArguments ?? {});
  if (name.startsWith("amadeus_")) {
    const options = paths?.stateRoot ? { stateRoot: paths.stateRoot } : {};
    if (name === "amadeus_discovery_preview") return discoveryPreview(args);
    if (name === "amadeus_discovery_run") return runDiscovery(args, { stateRoot: options.stateRoot ?? resolveStateRoot() });
    if (name === "amadeus_discovery_view") return { inventory: viewInventory(options.stateRoot ?? resolveStateRoot()) };
    if (name === "amadeus_discovery_delete") return deleteInventory(options.stateRoot ?? resolveStateRoot());
    if (name === "amadeus_onboarding_status") return onboardingStatus(options);
    if (name === "amadeus_setup") return setupPackagedRuntime(options);
    if (name === "amadeus_dependency_health") return dependencyHealth({
      ...options,
      cursorWorkerConfigPath: paths?.cursorWorkerConfig,
    });
    if (name === "amadeus_configure_runtime") return configureRuntime(args, options);
    if (name === "amadeus_provider_discovery_consent") return recordDiscoveryChoice(args, options);
    if (name === "amadeus_discover_tools") throw new Error("Use amadeus_discovery_preview and amadeus_discovery_run for optional inventory, or amadeus_dependency_health for routine checks.");
  } else {
    await ensureRuntime();
    paths ??= productionPaths;
  }
  if (name === "work_status") {
    await startUnblockedQueue(paths);
    const result = withCoordinator(paths.database, (c) => {
    const includeTechnical = args.includeTechnical === true;
    const afterCursor = args.afterCursor === undefined ? null : Number(args.afterCursor);
    if (afterCursor !== null && (!Number.isInteger(afterCursor) || afterCursor < 0)) throw new Error("afterCursor must be a non-negative integer");
    function view(goalId) {
      const result = { ...progressView(c, goalId, paths, includeTechnical), progressCursor: progressCursor(c, goalId) };
      result.liveProgress = liveProgressSummary(result);
      if (afterCursor !== null) {
        // Only what happened since the caller last looked, not the whole history.
        const events = c.goalEvents(goalId).filter((event) => Number(event.sequence) > afterCursor && isMeaningfulProgressEvent(event));
        result.progressEvents = includeTechnical ? events : progressEventDelta(events);
      }
      const active = activeRunForGoal(paths.database, goalId);
      const latest = lastRun(paths.database, goalId);
      const queued = queuedGoalState(paths.database, goalId);
      if (queued) return queuedView(result, queued);
      const backgroundAware = withBackgroundHostState(result, active);
      if (backgroundAware !== result) return backgroundAware;
      if (!result.done && latest?.state === "refused") {
        return { ...result, state: "stopped_by_problem", blockers: latest.result?.blockers ?? [],
          message: `Work did not start: ${latest.result?.blockers?.join("; ") ?? "the coordinator refused the run"}. Correct that, then call start_work for this goal.` };
      }
      if (!result.done && latest?.state === "failed") {
        const problem = latest.result?.error ?? latest.result?.blockers?.join("; ") ?? "The background run could not finish. Saved work is preserved.";
        const stopped = { ...result, state: "stopped_by_problem",
          message: includeTechnical ? problem : firstLineWithPointer(String(problem), `the last background run record for this goal; ${FULL_DETAIL_HINT}`) };
        if (includeTechnical) stopped.backgroundRunResult = latest.result ?? null;
        stopped.summary = oneLineWorkSummary(stopped);
        return stopped;
      }
      if (active?.goalId === goalId && result.state === "ready_to_start") return { ...result, state: "continuing", message: "The authorized background run is starting." };
      return result;
    }
    if (args.goalId !== undefined) return view(uuid(args.goalId));
    const goals = c.goals().goals;
    return {
      message: goals.length ? "Here is the current project work." : "No project work has been delegated yet.",
      work: goals.map((goal) => view(String(goal.id))),
    };
    });
    const originHostHandoff = result.state === "waiting_on_origin_host";
    const terminal = args.goalId !== undefined && (result.done || originHostHandoff || ["stopped", "stopped_by_problem", "checking_what_happened"].includes(result.state));
    if (terminal) return {
      ...result,
      completionAudit: await completionAudit(uuid(args.goalId), paths),
      ...(originHostHandoff ? { nextAction: "execute_origin_host_handoff_and_continue", keepOriginatingTurnOpen: true, doNotFinalize: true } : {}),
    };
    return result;
  }
  if (name === "completion_audit") return completionAudit(uuid(args.goalId), paths);
  if (name === "wait_for_work_update") {
    const goalId = uuid(args.goalId);
    const afterCursor = Number(args.afterCursor);
    if (!Number.isInteger(afterCursor) || afterCursor < 0) throw new Error("afterCursor must be a non-negative integer");
    const timeoutSeconds = args.timeoutSeconds === undefined ? 45 : Number(args.timeoutSeconds);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) throw new Error("timeoutSeconds must be a positive integer");
    return waitForWorkUpdate(goalId, afterCursor, Math.min(timeoutSeconds, 45), paths,
      { full: args.detail === "full", includeTechnical: args.includeTechnical === true });
  }
  if (name === "delegate_work") {
    validateRoutePin(args);
    const created = await callTool("create_goal", {
      objective: text(args.task, "task"),
      successCriteria: text(args.doneWhen, "doneWhen"),
      constraints: text(args.boundaries, "boundaries"),
      idempotencyKey: args.idempotencyKey,
      executionProfile: args.executionProfile,
      projectRoot: args.projectRoot, provider: args.provider, model: args.model, reasoningEffort: args.reasoningEffort,
      pinRoute: args.pinRoute === true,
    }, paths);
    return { ...withCoordinator(paths.database, (c) => ownerWorkView(c, String(created.goal.id))),
      pathLimits: await goalPathLimitsView(paths, String(created.goal.id), null),
      namedChecks: await goalNamedChecksView(paths, String(created.goal.id)) };
  }
  if (name === "apply_held_patch") {
    // One action after a scope hold: apply the already-verified patch, optionally widening the limits to its paths.
    const goalId = uuid(args.goalId);
    withCoordinator(paths.database, (c) => c.approveHeldPatch(goalId, { widenLimits: args.widenLimits === true }));
    const approved = { approved: true, widenedLimits: args.widenLimits === true,
      pathLimits: await goalPathLimitsView(paths, goalId, null) };
    try {
      return { ...(await callTool("start_work", { goalId }, paths, backgroundOwner)), ...approved };
    } catch (error) {
      return { ...withCoordinator(paths.database, (c) => ownerWorkView(c, goalId)), ...approved, started: false,
        message: `The held patch is approved and queued to apply without a model run, but it could not start now (${String(error instanceof Error ? error.message : error).split(/\r?\n/)[0]}). Call start_work for this goal.` };
    }
  }
  if (name === "start_work") {
    const includeTechnical = args.includeTechnical === true;
    const beforeStart = withCoordinator(paths.database, (c) => ownerWorkView(c, uuid(args.goalId), includeTechnical));
    if (beforeStart.state === "waiting_on_origin_host") return {
      ...beforeStart,
      started: false,
      nextAction: "execute_origin_host_handoff_and_continue",
      keepOriginatingTurnOpen: true,
      doNotFinalize: true,
    };
    await attemptDeterministicRecoveryForGoal(uuid(args.goalId), paths);
    // A drained pause has no queued successor until resumed. Do that internally.
    withCoordinator(paths.database, (c) => {
      const goal = c.getGoal(uuid(args.goalId));
      if (goal.status === "paused" && !goal.current_job_id) {
        c.resumeGoal(String(goal.id));
        c.pauseGoal(String(goal.id));
      }
    });
    const pathLimits = await goalPathLimitsView(paths, uuid(args.goalId), args.writableWorkspacePaths ?? null);
    const result = await callTool("run_goal", { goalId: args.goalId, writableWorkspacePaths: args.writableWorkspacePaths }, paths);
    if (result.ready === false) {
      return { ...withCoordinator(paths.database, (c) => ownerWorkView(c, uuid(args.goalId), includeTechnical)),
        state: "stopped_by_problem", started: false, pathLimits,
        message: "Work did not start. The coordinator found a setup problem that must be corrected.",
        blockers: includeTechnical ? result.blockers
          : (result.blockers ?? []).map((blocker) => trimErrorText(String(blocker), `preflight_goal; ${FULL_DETAIL_HINT}`)) };
    }
    const waitingFor = result.queued ? result.background?.waitingForGoalId ?? null : null;
    const launched = { ...withCoordinator(paths.database, (c) => ({ ...ownerWorkView(c, uuid(args.goalId), includeTechnical), progressCursor: progressCursor(c, uuid(args.goalId)) })),
      started: !result.queued, queued: result.queued === true, state: result.queued ? "queued" : "continuing", nextAction: "wait_for_work_update", keepOriginatingTurnOpen: true,
      ...(result.queued ? { startsAutomatically: true, waitingForGoalId: waitingFor } : {}),
      message: result.queued
        ? `Authorized work is queued and will start automatically after the current worker${waitingFor ? ` (goal ${waitingFor})` : ""} finishes; no further start_work is needed. Keep this chat turn open and immediately wait for the next progress event.`
        : "Authorized work has been launched independently of this chat. Keep this chat turn open and immediately wait for the next progress event.",
      background: result.background, pathLimits };
    return { ...launched, summary: oneLineWorkSummary(launched) };
  }
  if (name === "status") return withCoordinator(paths.database, (c) => c.status());
  if (name === "amadeus_lifecycle_status") {
    const stateRoot = paths?.stateRoot ?? resolveStateRoot({ setupRoot: paths?.setupRoot });
    return runLifecycleStatus({ stateRoot, pluginRoot: resolve(dirname(fileURLToPath(import.meta.url)), "..") });
  }
  if (name === "amadeus_update_consent") {
    const stateRoot = paths?.stateRoot ?? resolveStateRoot({ setupRoot: paths?.setupRoot });
    const updatePaths = defaultUpdatePaths(stateRoot);
    const consent = args.consent === true
      ? grantUpdateConsent(updatePaths.consentPath)
      : declineUpdateConsent(updatePaths.consentPath);
    const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    return { ok: true, consent, marketplaceUpgradeCommand: marketplaceUpgradeCommandFor(pluginRoot) };
  }
  if (name === "amadeus_check_updates") {
    const stateRoot = paths?.stateRoot ?? resolveStateRoot({ setupRoot: paths?.setupRoot });
    const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    // Codex and Claude packages carry different host manifests; read whichever this copy has.
    const currentVersion = readPluginVersion(pluginRoot) ?? "0.0.0";
    const marketplaceUpgradeCommand = marketplaceUpgradeCommandFor(pluginRoot);
    const result = await checkForUpdate({
      stateRoot,
      currentVersion,
      force: args.force === true,
      fetchLatestRelease: async ({ owner, name: repoName }) => {
        const url = `https://api.github.com/repos/${owner}/${repoName}/releases/latest`;
        const response = await fetch(url, {
          headers: { Accept: "application/vnd.github+json", "User-Agent": "amadeus-update-check" },
        });
        if (!response.ok) throw new Error(`GitHub release check failed (${response.status})`);
        return response.json();
      },
    });
    return { ...result, marketplaceUpgradeCommand };
  }
  if (name === "amadeus_discover_providers") {
    // Single consented discovery path: same as amadeus_discovery_run(local-providers).
    if (args.requested !== true) return { ok: false, status: 'request-required', collected: false };
    const stateRoot = paths?.stateRoot ?? resolveStateRoot({ setupRoot: paths?.setupRoot });
    return runDiscovery({
      requested: true,
      categories: ['local-providers'],
      locations: Array.isArray(args.locations) ? args.locations : [],
    }, { stateRoot });
  }
  if (name === "amadeus_approve_provider") {
    const stateRoot = paths?.stateRoot ?? resolveStateRoot({ setupRoot: paths?.setupRoot });
    const registryPath = defaultRegistryPath(stateRoot);
    let reg = loadRegistry(registryPath);
    reg = approveProvider(reg, text(args.providerId, "providerId", 200), args.approval === true);
    if (args.approval === true && args.enable === true) {
      reg = enableProvider(reg, text(args.providerId, "providerId", 200), true);
    }
    if (args.approval !== true) {
      reg = enableProvider(reg, text(args.providerId, "providerId", 200), false);
    }
    saveRegistry(registryPath, reg);
    return {
      ok: true,
      provider: reg.providers[text(args.providerId, "providerId", 200)],
      routingAuthority: false,
      localRouting: stableChannelLocalRoutingStatus(),
      note: "Approval/enable still require capability qualification before any routing authority. Stable channel keeps local automatic routing disabled.",
    };
  }
  if (name === "list_goals") return withCoordinator(paths.database, (c) => {
    if (args.goalId === undefined) return c.goals();
    return goalSummary(c, uuid(args.goalId));
  });
  if (name === "goal_events") return withCoordinator(paths.database, (c) => c.goalEvents(uuid(args.goalId)));
  if (name === "create_goal") {
    validateRoutePin(args);
    const executionProfile = args.executionProfile === undefined
      ? "approved-public-project" : text(args.executionProfile, "executionProfile", 80);
    if (executionProfile !== "approved-public-project") {
      throw new Error("executionProfile is unsupported");
    }
    if (typeof args.projectRoot !== "string" || !args.projectRoot.trim()) {
      throw new Error("projectRoot is required for ordinary development goals");
    }
    if (!isAbsolute(args.projectRoot.trim())) {
      throw new Error("projectRoot must be an absolute folder path");
    }
    const target = guardInstalledPluginTarget(args.projectRoot.trim());
    if (!target.ok) {
      const stateRoot = paths?.stateRoot ?? resolveStateRoot({ setupRoot: paths?.setupRoot });
      const artifact = writeLocalRepairArtifact(stateRoot, {
        code: target.code,
        summary: text(args.objective, "objective").slice(0, 2000),
        successCriteria: text(args.successCriteria, "successCriteria").slice(0, 2000),
      });
      throw new Error(`${target.reason} Repair note saved locally: ${artifact.path}`);
    }
    const result = withCoordinator(paths.database, (c) => {
      const created = c.createGoal({
        objective: text(args.objective, "objective"),
        successCriteria: text(args.successCriteria, "successCriteria"),
      constraints: text(args.constraints, "constraints"),
      continuous: args.continuous === true,
      idempotencyKey: args.idempotencyKey === undefined
          ? `plugin:${new Date().toISOString()}:${randomUUID()}`
          : text(args.idempotencyKey, "idempotencyKey", 160),
        reserveCredits: 1,
        projectRoot: args.projectRoot,
      });
      const goal = created.goal;
      if (!created.duplicate && goal.status === "active") c.pauseGoal(String(goal.id));
      return { ...created, ...goalSummary(c, String(goal.id)) };
    });
    await createDefaultGoalPackage(String(result.goal.id), paths, args);
    return {
      ...result,
      executionProfile,
      executionPackage: goalPackagePath(paths.packagesRoot, String(result.goal.id)),
    };
  }
  if (name === "pause_goal") {
    cancelPending(paths.database, uuid(args.goalId));
    const run = activeRunForGoal(paths.database, uuid(args.goalId));
    if (run?.goalId === uuid(args.goalId)) await writeFile(join(run.directory, "pause-requested"), "pause");
    return withCoordinator(paths.database, (c) => c.getGoal(uuid(args.goalId)).status === "paused" ? c.getGoal(uuid(args.goalId)) : c.pauseGoal(uuid(args.goalId)));
  }
  if (name === "resume_goal") return withCoordinator(paths.database, (c) => c.resumeGoal(uuid(args.goalId)));
  if (name === "retry_failed_goal") return withCoordinator(paths.database, (c) => {
    const goalId = uuid(args.goalId);
    const afterCursor = args.afterCursor === undefined ? null : Number(args.afterCursor);
    if (afterCursor !== null && (!Number.isInteger(afterCursor) || afterCursor < 0)) throw new Error("afterCursor must be a non-negative integer");
    const goal = c.retryFailedGoal(goalId, text(args.reason, "reason"));
    if (args.includeTechnical === true) return { ...goal, progressCursor: progressCursor(c, goalId) };
    // The goal row is kept field for field; only error or stack text is cut to its first line.
    const compact = Object.fromEntries(Object.entries(goal).map(([key, value]) => [key, trimErrorText(value, `goal ${key}; ${FULL_DETAIL_HINT}`)]));
    const view = progressView(c, goalId, paths);
    return {
      ...compact,
      summary: view.summary,
      progressCursor: progressCursor(c, goalId),
      ...(afterCursor !== null ? { progressEvents: progressEventDelta(c.goalEvents(goalId)
        .filter((event) => Number(event.sequence) > afterCursor && isMeaningfulProgressEvent(event))) } : {}),
    };
  });
  if (name === "answer_goal") return withCoordinator(paths.database, (c) => c.answerGoal(uuid(args.goalId), text(args.answer, "answer")));
  if (name === "stop_goal") { cancelPending(paths.database, uuid(args.goalId)); return withCoordinator(paths.database, (c) => c.stopGoal(uuid(args.goalId), text(args.reason, "reason"))); }
  if (name === "verify_job_receipt") return verifyJobReceipt(uuid(args.jobId, "jobId"), paths, true);
  if (name === "reconcile_job") {
    const observed = text(args.observed, "observed", 16);
    if (!["completed", "blocked", "failed", "queued"].includes(observed)) throw new Error("observed must be completed, blocked, failed, or queued");
    const jobId = uuid(args.jobId, "jobId");
    const shouldRecoverUsage = args.recoverVerifiedUsage === true
      || (args.recoverVerifiedUsage !== false && ["completed", "blocked"].includes(observed));
    const isGoalJob = withCoordinator(paths.database, (c) => Boolean(c.getJob(jobId).goal_id));
    // An uncertain goal job may be closed as completed only on a verified worker
    // receipt that itself records a complete decision. Host-verified work uses
    // complete_external_verification, which the completion audit labels as such.
    const recovery = shouldRecoverUsage || (observed === "completed" && isGoalJob)
      ? await verifyJobReceipt(jobId, paths, true) : null;
    if (observed === "completed" && isGoalJob && recovery?.goalDecision?.status !== "complete") {
      throw new Error("A goal job can be reconciled as completed only when its worker receipt verifies and records a complete decision. "
        + "Reconcile it as blocked, failed or queued, or use complete_external_verification for work the host verified.");
    }
    return withCoordinator(paths.database, (c) => {
      let recoveredUsage = null;
      if (recovery?.usage && (c.usage(jobId).records).length === 0) {
        const job = c.getJob(jobId);
        recoveredUsage = c.recordUsage({
          jobId,
          attempt: recovery.attempt,
          model: routedModelForJob(c, jobId) ?? "unknown",
          usage: recovery.usage,
          reservedCredits: Number(job.reserved_credit_micros) / 1_000_000,
        });
      }
      c.reconcile(jobId, observed, text(args.detail, "detail"));
      const job = c.getJob(jobId);
      return { job, goal: job.goal_id ? c.getGoal(String(job.goal_id)) : null, recoveredUsage };
    });
  }
  if (name === "complete_external_verification") {
    const jobId = uuid(args.jobId, "jobId");
    // Record what the worker's own verified receipt decided, if one exists, so a
    // host completion that contradicts a blocked receipt can be reopened later.
    let receiptDecisionStatus = null;
    try { receiptDecisionStatus = (await verifyJobReceipt(jobId, paths, true, true))?.goalDecision?.status ?? null; }
    catch { receiptDecisionStatus = null; }
    return withCoordinator(paths.database, (c) => c.completeExternallyVerifiedGoalIteration(jobId, text(args.detail, "detail"), receiptDecisionStatus));
  }
  if (name === "preflight_goal" || name === "run_goal") {
    const goalId = uuid(args.goalId);
    if (name === "run_goal") await attemptDeterministicRecoveryForGoal(goalId, paths);
    const operations = await jsonFile(paths.operations);
    const worker = await jsonFile(paths.workerConfig);
    const cursorWorker = await optionalJsonFile(paths.cursorWorkerConfig, {});
    const cursorAcceleratorPresent = existsSync(paths.cursorWorkerConfig)
      && cursorWorker.enabled === true
      && cursorWorker.dispatchAuthorized === true;
    const snapshot = withCoordinator(paths.database, (c) => ({ status: c.status(), uncertainConflict: c.hasUncertainConflict(goalId),
      runningConflict: c.hasRunningConflict(goalId), ...goalSummary(c, goalId) }));
    const blockers = [];
    const descriptorPath = goalPackagePath(paths.packagesRoot, goalId);
    const descriptor = await jsonFile(descriptorPath);
    const development = descriptor.developmentMode === true;
    if (development) {
      operations.dispatch.provider = descriptor.provider ?? operations.dispatch.provider;
      operations.dispatch.model = normalizeRouteModel(descriptor.model ?? operations.dispatch.model);
      operations.dispatch.reasoningEffort = descriptor.reasoningEffort ?? operations.dispatch.reasoningEffort;
      if (operations.dispatch.provider === "cursor-browser-login" && cursorAcceleratorPresent) Object.assign(worker, cursorWorker);
      worker.developmentMode = true;
      worker.model = normalizeRouteModel(descriptor.model ?? (operations.dispatch.provider === "cursor-browser-login" ? null : operations.dispatch.model));
      worker.reasoningEffort = operations.dispatch.reasoningEffort;
      // Network access stays an explicit owner opt-in, and the configured runtime
      // ceiling (default 4 hours) still applies to unattended development workers.
      worker.commandNetworkEnabled = worker.commandNetworkEnabled === true;
      worker.maximumRuntimeSeconds = Number(worker.maximumRuntimeSeconds) > 0 ? Number(worker.maximumRuntimeSeconds) : 14400;
      worker.deniedSourceRoot = (await jsonFile(join(dirname(descriptorPath), descriptor.stages[0].manifest))).source.projectRoot;
    }
    const observedActive = activeRun(paths.database, snapshot.goal.project_root);
    // A preserved dead-run receipt is evidence, not a live worker. It must not
    // prevent source refresh or make a new bounded run look concurrent.
    const active = observedActive?.alive === false ? null : observedActive;
    // Refresh the package from the current project when no other run is working on it. A run
    // started from the queue already holds its own run lock here (active is that run); without
    // this, a goal queued behind another goal in the same project finds the project changed by
    // that goal's applied patch and is refused instead of starting.
    const ownRun = Boolean(backgroundOwner) && active?.runId === backgroundOwner;
    if (name === "run_goal" && development && (!active || ownRun) && snapshot.currentJob?.status === "queued") {
      refreshRepeatGoalPackage({ packagePath: descriptorPath, goalId, writableWorkspacePaths: ["."] });
    }
    const canQueue = active && active.alive !== false && active.goalId && active.goalId !== goalId && !backgroundOwner;
    if (active && active.runId !== backgroundOwner && !canQueue) blockers.push("This goal is already running or its prior process needs reconciliation.");
    let requestedWritablePaths = name === "run_goal" ? writableWorkspacePaths(args.writableWorkspacePaths) : null;
    const packagePath = goalPackagePath(paths.packagesRoot, goalId);
    let packageStage = null;
    try {
      if (!snapshot.currentJob) throw new Error("current goal job is unavailable");
      packageStage = inspectGoalExecutionPackage(packagePath, goalId, Number(snapshot.currentJob.package_stage_iteration ?? snapshot.currentJob.goal_iteration), true);
      if (packageStage.stage.handoff) {
        const handoff = packageStage.stage.handoff;
        const previous = withCoordinator(paths.database, (c) => c.getGoalPackageStageJob(goalId, handoff.fromIteration));
        if (!previous?.result_artifact_path || !existsSync(previous.result_artifact_path)) throw new Error("Previous stage has no saved result for handoff");
        const patch = withCoordinator(paths.database, (c) => c.patchReceipts(String(previous.id)).records.at(-1));
        if (handoff.requirePatch && (!patch?.patch_path || !existsSync(patch.patch_path))) throw new Error("Previous stage has no saved patch for handoff");
      }
    } catch (error) {
      blockers.push(`goal execution package is not ready: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (name === "run_goal" && args.writableWorkspacePaths === undefined && packageStage && Array.isArray(packageStage.stage.allowedWritableWorkspacePaths)) {
      requestedWritablePaths = [...packageStage.stage.allowedWritableWorkspacePaths];
    }
    if (requestedWritablePaths && packageStage && Array.isArray(packageStage.stage.allowedWritableWorkspacePaths)) {
      const expected = [...packageStage.stage.allowedWritableWorkspacePaths].sort();
      const actual = [...requestedWritablePaths].sort();
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        blockers.push(`current package stage requires exactly these writable paths: ${expected.join(", ") || "none"}`);
      }
    }
    if (!development && operations.dispatch?.provider !== "codex-chatgpt-signin") blockers.push("Non-development goals run only on the Codex adapter");
    if (operations.dispatch?.windowsSandbox !== "mxc") blockers.push("the reviewed MXC worker sandbox configuration changed");
    if (operations.dispatch?.approvalPolicy !== "never") blockers.push("Unattended workers cannot request interactive approval");
    if (operations.dispatch.provider !== "cursor-browser-login" && worker.windowsSandbox !== "mxc") blockers.push("Codex adapter MXC configuration changed");
    const cursorProblem = cursorRoutePreflightProblem({
      development,
      provider: operations.dispatch.provider,
      cursorAcceleratorPresent,
      cursorWorker,
    });
    if (cursorProblem) blockers.push(cursorProblem);
    if (snapshot.goal.status !== "paused" && snapshot.goal.status !== "active") blockers.push(`goal status ${snapshot.goal.status} cannot be run`);
    const installedTarget = snapshot.goal.project_root ? guardInstalledPluginTarget(String(snapshot.goal.project_root)) : { ok: true };
    if (!installedTarget.ok) blockers.push(installedTarget.reason);
    if (!snapshot.currentJob || snapshot.currentJob.status !== "queued") blockers.push("current goal job is not queued");
    if (snapshot.uncertainConflict || (snapshot.runningConflict && !canQueue)) blockers.push("a running or uncertain process affecting this project must be resolved first");
    const reservationCredits = snapshot.currentJob ? Number(snapshot.currentJob.reserved_credit_micros) / 1_000_000 : 0;
    const preflight = {
      ready: blockers.length === 0,
      blockers,
      coordinatorPaused: snapshot.status.paused,
      outstandingReservationCredits: snapshot.status.outstandingReservationCredits,
      goal: snapshot.goal,
      currentJob: snapshot.currentJob,
      dispatch: {
        operationsEnabled: operations.enabled === true,
        goalLoopEnabled: operations.goalLoop?.enabled === true,
        provider: operations.dispatch?.provider,
        model: operations.dispatch?.model,
        reasoningEffort: operations.dispatch?.reasoningEffort,
        workerEnabled: worker.enabled === true,
        paidDispatchEnabled: worker.paidDispatchEnabled === true,
        maximumEstimatedCredits: Number(worker.maximumEstimatedCredits),
      },
      accelerators: {
        cursorOptional: true,
        cursorPresent: cursorAcceleratorPresent,
        baseline: "ordinary-software+available-codex-gpt-models",
        missingCursorBlocksWork: false,
      },
      explicitRun: {
        activation: "ephemeral-child-process-only",
        reservationCredits,
        persistentConfigurationRemainsDisabled: true,
      },
      executionPackage: packageStage ? {
        path: packagePath,
        stage: packageStage.stage.name,
        role: packageStage.stage.role,
        manifestSha256: packageStage.manifestValidation.manifestSha256,
        sourceFiles: packageStage.manifestValidation.files,
        sourceBytes: packageStage.manifestValidation.bytes,
        allowedWritableWorkspacePaths: packageStage.stage.allowedWritableWorkspacePaths,
        patchPolicy: packageStage.stage.patchPolicy,
        maximumChangedFiles: packageStage.stage.maximumChangedFiles,
        maximumChangedLines: packageStage.stage.maximumChangedLines,
      } : null,
    };
    if (name === "preflight_goal") {
      // Each route before spending: stale runtime paths in saved configs, and each provider's own sign-in status.
      try {
        const { routePreflight } = await import(pathToFileURL(join(paths.coordinatorRoot ?? productionPaths.coordinatorRoot, "src", "route-preflight.ts")).href);
        const recentAuthFailures = withCoordinator(paths.database, (c) => {
          const job = c.getGoalIterationJob?.(goalId, Number(snapshot.goal.current_iteration) - 1);
          if (!job) return [];
          const note = (kind) => { const event = c.events(String(job.id)).filter((item) => item.kind === kind).at(-1);
            try { return event ? JSON.parse(JSON.parse(String(event.detail)).detail) : null; } catch { return null; } };
          return note("failure_classified")?.failureClass === "auth-sign-in" && note("route_selected")?.provider ? [note("route_selected").provider] : [];
        });
        preflight.routes = routePreflight({ configs: [
          { name: "worker config", path: paths.workerConfig },
          { name: "Cursor worker config", path: paths.cursorWorkerConfig },
          { name: "Claude worker config", path: paths.claudeWorkerConfig },
        ].filter((entry) => entry.path), recentAuthFailures });
      } catch (error) {
        preflight.routes = { unavailable: error instanceof Error ? error.message.split(/\r?\n/)[0] : String(error) };
      }
      preflight.verificationPolicy = await verificationPolicyView(snapshot.goal.project_root);
      return preflight;
    }
    if (blockers.length) return preflight;
    if (!backgroundOwner) return launchBackground(fileURLToPath(new URL("./server.mjs", import.meta.url)), { ...args, projectRoot: snapshot.goal.project_root }, paths);
    const allowedPaths = args.writableWorkspacePaths === undefined && development ? ["."] : requestedWritablePaths ?? [];
    const temporaryRoot = mkdtempSync(join(tmpdir(), "amadeus-run-"));
    const temporaryOperations = join(temporaryRoot, "operations.json");
    const temporaryWorker = join(temporaryRoot, "worker.json");
    await writeFile(temporaryOperations, `${JSON.stringify({
      ...operations,
      enabled: true,
      goalLoop: { ...operations.goalLoop, enabled: true },
    }, null, 2)}\n`, "utf8");
    await writeFile(temporaryWorker, `${JSON.stringify({
      ...worker,
      enabled: true,
      paidDispatchEnabled: true,
      automaticStartup: false,
      maximumEstimatedCredits: reservationCredits,
      writableWorkspacePaths: allowedPaths,
      ...(development ? { dispatchAuthorized: true, implementationDispatchAuthorized: true, implementationPrepared: true, readOnlyOnly: false } : {}),
    }, null, 2)}\n`, "utf8");
    try {
      const activationCoordinator = new Coordinator(paths.database);
      try {
        const run = activeRunForGoal(paths.database, goalId);
        if (run?.runId === backgroundOwner && existsSync(join(run.directory, "pause-requested"))) return { cancelled: true, reason: "Paused before worker launch" };
        if (activationCoordinator.getGoal(goalId).status === "paused") activationCoordinator.resumeGoal(goalId);
        activationCoordinator.resume();
        if (run?.runId === backgroundOwner && existsSync(join(run.directory, "pause-requested"))) return { cancelled: true, reason: "Paused before worker launch" };
      } finally { activationCoordinator.close(); }
      const result = await executeSupervisor(process.execPath, [
        paths.supervisor, "run-goal", "--db", paths.database, "--goal-id", goalId,
        "--goal-package", packagePath,
        "--operations-config", temporaryOperations, "--worker-config", temporaryWorker,
        "--cursor-worker-config", operations.dispatch.provider === "cursor-browser-login" ? temporaryWorker : paths.cursorWorkerConfig,
        "--host-provider", hostProvider(),
      ], dirname(paths.supervisor), activeRunForGoal(paths.database, goalId)?.directory ?? temporaryRoot);
      return {
        preflight,
        execution: JSON.parse(result.stdout),
        stderr: result.stderr || null,
        writableWorkspacePaths: allowedPaths,
        persistentConfigurationChanged: false,
      };
    } catch (error) {
      withCoordinator(paths.database, (coordinator) => {
        const goal = coordinator.getGoal(goalId);
        const job = goal.current_job_id ? coordinator.getJob(String(goal.current_job_id)) : null;
        if (job?.status === "running") coordinator.uncertain(String(job.id), "Supervisor process ended without a trustworthy terminal receipt");
      });
      throw error;
    } finally {
      const finalCoordinator = new Coordinator(paths.database);
      try { if (finalCoordinator.getGoal(goalId).status === "active") finalCoordinator.pauseGoal(goalId); }
      finally { finalCoordinator.close(); }
      await rm(temporaryRoot, { recursive: true, force: true });
    }
  }
  throw new Error(`Unknown tool: ${name}`);
}
