import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildCodexInvocation, buildCodexSandboxCommand, runWorkerCommand } from "./codex-adapter.ts";
import { developmentManifest } from "./development-project.ts";
import type { VerificationDriver, VerificationReceipt, WorkerContext, WorkerResult } from "./orchestrator.ts";
import { portableWorkerConfig } from "./portable-runtime.ts";
import { resolveMaximumIdleSeconds } from "./worker-timeouts.ts";
import { prepareWorkspaceIsolationAcceptance } from "./workspace-isolation-acceptance.ts";
import {
  buildSandboxPipeCheck,
  changedLanguages,
  discoverVerificationChecks,
  isDirectWorkspaceIntegrityCheck,
  npmCliPath,
  POLICY_RUNNER_TOOLS,
  readBuildStep,
  resolveSandboxTestRunner,
  suggestedPolicyChecks,
  suggestionSummary,
  suggestVerifyPolicy,
  verificationToolEnvironment,
  VERIFY_POLICY_PATH,
  withShortTemp,
} from "./verification-checks.mjs";
import { captureWorkerPatch } from "./worker-patch.ts";
import { describeExpectation, evaluateNamedCheck, namedCommandProblem, type NamedCheck } from "./named-checks.ts";
import { WORKER_RUNTIME_DIRECTORY } from "./worker-runtime-layout.ts";

type Check = ReturnType<typeof discoverVerificationChecks>[number];
type CheckOutcome = VerificationReceipt["checks"][number];

/**
 * The workspace's git-ignored runtime folder: the one place every worker sandbox (Windows,
 * macOS, Linux) lets a check write, outside the project and kept out of the patch.
 */
function workspaceRuntimeFolder(workspace: string): string {
  const folder = join(workspace, WORKER_RUNTIME_DIRECTORY);
  mkdirSync(folder, { recursive: true });
  const exclude = join(workspace, ".git", "info", "exclude");
  const rule = `${WORKER_RUNTIME_DIRECTORY}/`;
  const existing = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (!existing.split(/\r?\n/).includes(rule)) {
    mkdirSync(join(workspace, ".git", "info"), { recursive: true });
    appendFileSync(exclude, `${existing && !existing.endsWith("\n") ? "\n" : ""}${rule}\n`, "utf8");
  }
  return folder;
}

/** A fresh, short temp folder for one check (`<workspace>/.amadeus-runtime/t<n>`). */
function freshFolder(path: string): string {
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
  return path;
}

export {
  buildSandboxPipeCheck,
  discoverVerificationChecks,
  isDirectWorkspaceIntegrityCheck,
  resolveSandboxTestRunner,
};

/** Says plainly that only patch integrity was checked, and which changed code went untested. */
export function integrityOnlySummary(changedPaths: string[] = []): string {
  const languages = changedLanguages(changedPaths);
  return "Integrity check only: the patch passed whitespace and integrity checks, but no project tests ran."
    + (languages.length ? ` Changed ${languages.join(", ")} code was not tested. Declare test commands in ${VERIFY_POLICY_PATH} (Python, Go, .NET) or package.json coordinator.verify (npm).` : "");
}

/** The last lines a failed check printed, so a recovery worker can see why it failed. */
export function failureOutputTail(execution: { stdout?: string; stderr?: string; error?: string; timedOut?: boolean;
  timeoutKind?: string; signal?: string | null }, maximumLines = 40, maximumCharacters = 3000): string {
  const lines = [execution.stdout, execution.stderr].map((text) => String(text ?? "").replace(/\x1b\[[0-9;]*m/g, "").trimEnd())
    .filter(Boolean).join("\n").split(/\r?\n/).filter((line) => line.trim());
  if (execution.timedOut) lines.push(`(stopped after the ${execution.timeoutKind ?? "time"} limit)`);
  else if (execution.signal) lines.push(`(ended by signal ${execution.signal})`);
  if (execution.error) lines.push(`(${execution.error})`);
  const tail = lines.slice(-maximumLines).join("\n");
  return tail.length > maximumCharacters ? `…${tail.slice(-maximumCharacters)}` : tail;
}

/** A named command as a check the sandbox runs: the project's own interpreter or tool, never a shell. */
function namedRunnable(named: NamedCheck): Check {
  const pytest = named.program === "pytest" || (["python", "python3"].includes(named.program) && named.args[0] === "-m" && named.args[1] === "pytest");
  const args = named.program === "pytest" ? ["-m", "pytest", ...named.args] : named.args;
  const executable = pytest ? "python"
    : named.program === "node" ? process.execPath
    : named.program === "npm" ? process.execPath
    : named.program;
  return { tool: pytest ? "pytest" : named.program === "go" || named.program === "dotnet" ? named.program : "named-check",
    kind: "named-check", command: named.command, executable,
    args: named.program === "npm" ? [npmCliPath(), ...args] : args } as unknown as Check;
}

export class DeterministicVerifier implements VerificationDriver {
  private readonly options: { config: string; artifactRoot: string; runtimeHomeRoot: string; projectRoot: string;
    maximumRuntimeSeconds?: number; maximumIdleSeconds?: number };
  private readonly execute: typeof runWorkerCommand;

  constructor(options: DeterministicVerifier["options"], execute = runWorkerCommand) {
    this.options = options;
    this.execute = execute;
  }

  async verify(result: WorkerResult, context: WorkerContext): Promise<VerificationReceipt> {
    if (!result.workspacePath) throw new Error("Worker did not disclose its isolated workspace for independent verification");
    context.signal.throwIfAborted();
    const workspace = result.workspacePath;
    let config = JSON.parse(readFileSync(this.options.config, "utf8"));
    if (config.developmentMode) {
      config = portableWorkerConfig(config, this.options.projectRoot);
      const workspaceId = `${context.jobId}-a${context.attempt}`;
      const workerReceipt = join(this.options.artifactRoot, `${workspaceId}.codex-isolation.receipt.json`);
      config = existsSync(workerReceipt)
        ? { ...config, isolationVerified: true, isolationReceipt: workerReceipt }
        : prepareWorkspaceIsolationAcceptance({
          adapter: "codex",
          config,
          workspace,
          artifactRoot: this.options.artifactRoot,
          workspaceId,
          expectedWorkingDiffSha256: result.patch?.sha256 ?? null,
        });
    }
    // Verification intentionally runs after the worker has produced a patch, so
    // the isolated checkout must be allowed to contain those pending changes.
    // Isolation/history/remote checks still run in verifyWorkspace.
    const permissions = buildCodexInvocation(config, workspace, "No model call", { allowWorkingChanges: true })
      .find((arg) => typeof arg === "string" && arg.startsWith("permissions."));
    if (!permissions) throw new Error("Independent verification could not derive the worker permission definition");
    const runtimeHome = join(this.options.runtimeHomeRoot, `${context.jobId}-a${context.attempt}-verify`);
    mkdirSync(runtimeHome, { recursive: true });
    mkdirSync(this.options.artifactRoot, { recursive: true });
    const evidencePath = join(this.options.artifactRoot, `${context.jobId}-a${context.attempt}.verification.json`);
    const outcomes: VerificationReceipt["checks"] = [];
    const raw: Array<Record<string, unknown>> = [];
    let patch = result.patch;
    try {
      // The declared build step and opt-in test commands come from the authoritative project, not the patched copy.
      const buildStep = readBuildStep(this.options.projectRoot, workspace);
      let checkNumber = 0;
      /** Runs one check in `cwd` (the workspace, or an unchanged copy inside it for a dry run). */
      const executeCheck = async (original: Check, cwd: string): Promise<{ outcome: CheckOutcome; execution: Record<string, unknown> }> => {
        context.signal.throwIfAborted();
        context.heartbeat();
        // Policy runners (pytest, go, dotnet) get a short, fresh temp folder per check.
        const namedCheck = (original as { kind?: string }).kind === "named-check";
        const temporary = POLICY_RUNNER_TOOLS.has(original.tool) || namedCheck
          ? freshFolder(join(workspaceRuntimeFolder(workspace), `t${++checkNumber}`)) : null;
        const { check, environment: temporaryEnvironment } = !temporary ? { check: original, environment: {} }
          : POLICY_RUNNER_TOOLS.has(original.tool) ? withShortTemp(original, temporary)
          : { check: original, environment: { TMP: temporary, TEMP: temporary, TMPDIR: temporary } };
        try {
          // Strip host Cursor NODE_OPTIONS (--require path-verifier under C:\) so
          // nested Node in the Codex Windows sandbox does not EPERM on lstat('C:\\').
          const environment: Record<string, string> = { CODEX_HOME: runtimeHome, NODE_OPTIONS: "",
            ...verificationToolEnvironment(check.tool, runtimeHome), ...temporaryEnvironment };
          // Fixed workspace integrity checks (`git diff --check`, workspace-diff-check)
          // run directly: nesting Codex Windows sandbox fails when the parent worker
          // already holds a restricted token. Every other repository-defined check
          // remains inside the normal Codex sandbox and fails closed if it cannot run.
          const directIntegrity = isDirectWorkspaceIntegrityCheck(check);
          const timeoutSec = this.options.maximumRuntimeSeconds ?? Math.max(60, Number(config.maximumRuntimeSeconds) || 600);
          const idleSec = this.options.maximumIdleSeconds ?? Math.max(30, resolveMaximumIdleSeconds(config, 120));
          const sandboxedArgs = directIntegrity
            ? check.args
            : buildCodexSandboxCommand(config, cwd, permissions, check.executable, check.args);
          const execution = await this.execute(directIntegrity ? check.executable : "codex", sandboxedArgs,
            cwd, timeoutSec, context.signal, environment, idleSec);
          const passed = execution.exitCode === 0 && !execution.timedOut && !execution.signal && !execution.error;
          return { outcome: { tool: check.tool, kind: check.kind, command: check.command, exitCode: execution.exitCode, passed,
            ...(passed ? {} : { outputTail: failureOutputTail(execution) }) }, execution: { ...check, ...execution } };
        } finally {
          if (temporary) rmSync(temporary, { recursive: true, force: true });
        }
      };
      const runCheck = async (check: Check): Promise<boolean> => {
        const { outcome, execution } = await executeCheck(check, workspace);
        outcomes.push(outcome);
        raw.push(execution);
        return outcome.passed;
      };
      let buildPassed = true;
      if (buildStep) {
        buildPassed = await runCheck(buildStep);
        // Re-capture so the applied patch carries the regenerated files with the sources.
        if (buildPassed) {
          patch = captureWorkerPatch(workspace, config.writableWorkspacePaths ?? [], this.options.artifactRoot,
            `${context.jobId}-a${context.attempt}-built`) ?? patch;
        }
      }
      if (buildPassed) {
        for (const check of discoverVerificationChecks(workspace, patch?.changedPaths, { policyRoot: this.options.projectRoot })) {
          if (!await runCheck(check)) break;
        }
      }
      const checksPassed = outcomes.some((check) => check.kind !== "build") && outcomes.every((check) => check.passed);
      // The commands the goal itself names, each compared with what the goal says it should do.
      const namedResults: NonNullable<VerificationReceipt["namedChecks"]> = [];
      if (checksPassed) {
        for (const named of context.namedChecks ?? []) {
          const expectation = describeExpectation(named.expectation);
          const problem = namedCommandProblem(named.command, workspace);
          if (problem) {
            namedResults.push({ command: named.command, expectation, passed: false, reason: `could not run (${problem})`, firstErrorLine: problem, couldNotRun: true });
            continue;
          }
          const { execution } = await executeCheck(namedRunnable(named), workspace);
          const outcome = evaluateNamedCheck(named.expectation, execution as Parameters<typeof evaluateNamedCheck>[1]);
          namedResults.push({ command: named.command, expectation, passed: outcome.passed, reason: outcome.reason,
            firstErrorLine: outcome.firstErrorLine, couldNotRun: outcome.couldNotRun });
          raw.push(execution);
        }
      }
      const namedFailure = namedResults.find((check) => !check.passed);
      const passed = checksPassed && !namedFailure;
      const projectTestsRan = outcomes.some((check) => check.kind === "project-tests");
      // No declared policy: suggest one for the test setup found, dry-run on an unchanged copy.
      // The suggestion only informs the owner; it never gates this patch and is never written.
      const suggestion = passed && !projectTestsRan ? suggestVerifyPolicy(this.options.projectRoot) : null;
      const suggestedPolicy = suggestion ? { ...suggestion, dryRun: await this.dryRunSuggestion(suggestion, workspace, executeCheck) } : null;
      const summary = namedFailure && checksPassed
        ? `Named check ${namedFailure.command} did not hold: it ${namedFailure.reason}${namedFailure.firstErrorLine ? ` (${namedFailure.firstErrorLine})` : ""}.`
        : !passed
        ? `${outcomes.find((check) => !check.passed)?.command ?? "Verification"} failed; the patch was not applied.`
        : projectTestsRan
          ? `${outcomes.length} independent ordinary-software check${outcomes.length === 1 ? "" : "s"} passed, including project tests.`
          : integrityOnlySummary(patch?.changedPaths) + (suggestedPolicy ? ` ${suggestionSummary(suggestedPolicy, suggestedPolicy.dryRun)}` : "");
      const rebuilt = patch !== result.patch ? patch : undefined;
      writeFileSync(evidencePath, JSON.stringify({ schemaVersion: 1, modelInvoked: false, passed, projectTestsRan, summary, checks: outcomes, namedChecks: namedResults,
        suggestedPolicy, rebuiltPatch: rebuilt ? { path: rebuilt.path, sha256: rebuilt.sha256, changedFiles: rebuilt.changedFiles } : null,
        executions: raw }, null, 2));
      return { passed, projectTestsRan, summary, evidence: [evidencePath], checks: outcomes, ...(rebuilt ? { patch: rebuilt } : {}),
        ...(namedResults.length ? { namedChecks: namedResults } : {}),
        ...(suggestedPolicy ? { suggestedPolicy } : {}) };
    } finally {
      rmSync(runtimeHome, { recursive: true, force: true });
    }
  }

  /**
   * Dry-runs a suggested policy on an unchanged copy of the project: the same manifest copy
   * a worker workspace starts from (credentials and tool caches excluded), taken from the
   * authoritative project before this patch is applied, and placed in the workspace's
   * ignored runtime folder so the same sandbox permission covers it. The result is kept per
   * project content and suggestion, so an unchanged project is not re-tested every iteration.
   */
  private async dryRunSuggestion(suggestion: NonNullable<ReturnType<typeof suggestVerifyPolicy>>, workspace: string,
    executeCheck: (check: Check, cwd: string) => Promise<{ outcome: CheckOutcome }>): Promise<SuggestedPolicyDryRun> {
    let copy: string | null = null;
    try {
      const manifest = developmentManifest(this.options.projectRoot);
      const key = createHash("sha256").update(JSON.stringify({ files: manifest.files, suggestion: suggestion.files })).digest("hex").slice(0, 24);
      const cachePath = join(this.options.artifactRoot, `verify-suggestion-${key}.json`);
      if (existsSync(cachePath)) return { ...JSON.parse(readFileSync(cachePath, "utf8")), cached: true };
      copy = freshFolder(join(workspaceRuntimeFolder(workspace), "d"));
      for (const file of manifest.files) {
        const destination = join(copy, ...file.path.split("/"));
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(join(manifest.source.projectRoot, ...file.path.split("/")), destination);
      }
      const checks: CheckOutcome[] = [];
      for (const check of suggestedPolicyChecks(suggestion, copy)) checks.push((await executeCheck(check, copy)).outcome);
      const dryRun = { passed: checks.length > 0 && checks.every((check) => check.passed), checks };
      writeFileSync(cachePath, JSON.stringify(dryRun, null, 2));
      return dryRun;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      return { passed: false, checks: [], error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (copy) rmSync(copy, { recursive: true, force: true });
    }
  }
}

type SuggestedPolicyDryRun = { passed: boolean; checks: CheckOutcome[]; error?: string; cached?: boolean };
