import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Coordinator } from "./coordinator.ts";
import { nearMissLimit, pathsOutsideLimits } from "./goal-path-limits.ts";
import { extractNamedChecks, type NamedCheck } from "./named-checks.ts";
import type { CodexUsage } from "./usage-accounting.ts";
import { extractLeadingJsonObject, type GoalDecision } from "./goal-protocol.ts";
import { checkTestOnlyReach, newPathsFromPatch, relatedClaims } from "./test-only-reach.ts";
import { listDirtyPaths, type MilestoneGitResult } from "./milestone-git.ts";
import { hasPostDriftHousekeepingEvidence, requiresPostDriftHousekeeping } from "./post-drift-housekeeping.ts";

export type PatchArtifact = {
  path: string;
  sha256: string;
  bytes: number;
  changedFiles: number;
  changedLines: number;
  semanticChangedLines?: number;
  lineEndingOnlyLines?: number;
  /** Project-relative paths reported by Git for deterministic test discovery. */
  changedPaths?: string[];
  /** Untracked test-runner and tool output removed from the workspace before capture. */
  removedToolOutput?: string[];
  /** New hidden folders of worker notes the task never named; left out of the patch. */
  leftOutScratch?: string[];
};

export type WorkerResult = {
  outcome: string;
  usage?: Partial<CodexUsage>;
  providerUsage?: {
    provider: string;
    model: string | null;
    sessionId: string;
    requestId: string | null;
    durationMs: number | null;
    durationApiMs: number | null;
    tokenUsageAvailable: boolean;
    inputTokens: number | null;
    cachedInputTokens: number | null;
    cacheWriteInputTokens: number | null;
    outputTokens: number | null;
    actualProviderCredits: null;
  };
  resultArtifactPath?: string;
  patch?: PatchArtifact;
  goalDecision?: GoalDecision;
  /** Disposable isolated workspace used by the worker; never the authoritative project. */
  workspacePath?: string;
};

export type WorkerContext = {
  jobId: string;
  attempt: number;
  objective: string;
  reservedCredits: number;
  goalId: string | null;
  goalIteration: number | null;
  signal: AbortSignal;
  heartbeat: () => void;
  /** Sanitized product-work checkpoint; never a raw provider transcript. */
  progress?: (detail: WorkerProgress) => void;
  /** The previous iteration's patch that verification rejected; the recovery workspace starts with it applied. */
  seedPatch?: { path: string; sha256: string };
  /** Commands the goal names (doneWhen or the task); verification runs them before "complete" is accepted. */
  namedChecks?: NamedCheck[];
  /**
   * Call immediately before starting a model. False means the job was cancelled (for example, its goal
   * was paused) and the worker must not call the model.
   */
  beginModelCall?: () => boolean;
};

/** A worker gave up before any model call because the job was cancelled. */
export class CancelledBeforeModelCall extends Error {
  constructor() { super("Cancelled before any model call: the goal was paused or stopped."); this.name = "CancelledBeforeModelCall"; }
}

/** Use before a model call: throws when the job was cancelled first. */
export function assertModelCallAllowed(context: WorkerContext): void {
  if (context.beginModelCall && !context.beginModelCall()) throw new CancelledBeforeModelCall();
}

export type WorkerProgress = {
  phase: "preparing" | "analysis" | "command" | "edit" | "research" | "reporting";
  status: "started" | "completed" | "failed";
  summary: string;
  paths?: string[];
};

export interface WorkerDriver {
  run(context: WorkerContext): Promise<WorkerResult>;
}

export interface CheckpointDriver {
  createVerifiedCheckpoint(jobId: string): Promise<string>;
}

export interface PatchApplicator {
  apply(patch: PatchArtifact, checkpointReceipt: string): Promise<void>;
}

export type VerificationReceipt = {
  passed: boolean;
  /** False when only patch-integrity checks ran and no project test exercised the change. */
  projectTestsRan?: boolean;
  summary: string;
  evidence: string[];
  checks: Array<{ tool: string; kind?: "integrity" | "project-tests" | "build"; command: string; exitCode: number | null; passed: boolean;
    /** Last output lines of a failed check. */
    outputTail?: string }>;
  /** Re-captured after the project's declared build step; applied instead of the worker's own patch. */
  patch?: PatchArtifact;
  /** Each command the goal named, compared with what the goal says it should do. */
  namedChecks?: Array<{ command: string; expectation: string; passed: boolean; reason?: string; firstErrorLine?: string | null; couldNotRun?: boolean }>;
  /**
   * When the project declares no test policy: the policy Amadeus suggests for the test setup it
   * found, and its dry run on an unchanged copy. Informational only; never gates the patch.
   */
  suggestedPolicy?: {
    setups: Array<{ setup: string; evidence: string }>;
    files: Array<{ path: string; json?: unknown; merge?: unknown }>;
    dryRun: { passed: boolean; checks: VerificationReceipt["checks"]; error?: string; cached?: boolean };
  };
};

export interface VerificationDriver {
  verify(result: WorkerResult, context: WorkerContext): Promise<VerificationReceipt>;
}

export class DefiniteWorkerFailure extends Error {}

/** Consecutive failed stop-request polls before a running worker is aborted. */
export const STOP_POLL_FAILURE_LIMIT = 5;

export class UntrustedWorkerReceiptError extends Error {
  readonly partialResult: WorkerResult;

  constructor(message: string, partialResult: WorkerResult) {
    super(message);
    this.name = "UntrustedWorkerReceiptError";
    this.partialResult = partialResult;
  }
}

/** A held patch must still be byte-for-byte the patch that was verified. */
function assertHeldPatchIntact(patch: Record<string, any>): void {
  const bytes = readFileSync(String(patch.path));
  const actual = createHash("sha256").update(bytes).digest("hex").toUpperCase();
  if (actual !== String(patch.sha256).toUpperCase()) throw new Error("The held patch changed since it was verified; it was not applied");
}

export class Orchestrator {
  private active: { jobId: string; controller: AbortController } | null = null;
  private readonly coordinator: Coordinator;
  private readonly worker: WorkerDriver;
  private readonly checkpoint: CheckpointDriver;
  private readonly applicator: PatchApplicator;
  private readonly options: { workerName?: string; leaseSeconds?: number; maximumIdleSeconds?: number; model?: string; maximumChangedFiles?: number | null; maximumChangedLines?: number | null; patchPolicy?: "apply" | "capture-only";
    verifier?: VerificationDriver;
    /** Stop-request poll interval; tests shorten it. */
    stopPollIntervalMs?: number;
    routeStep?: { provider: string; model: string | null; reasoningEffort: string; financialBasis: string; reason: string };
    onVerifiedMilestone?: (input: {
      jobId: string;
      goalId: string;
      summary: string;
      patchSha256: string;
      changedPaths: string[];
      preDirtyPaths: string[];
      decisionStatus: GoalDecision["status"];
    }) => Promise<MilestoneGitResult | void> | MilestoneGitResult | void;
    /** Authoritative project root used only to snapshot pre-apply dirty paths for safe milestone Git. */
    milestoneProjectRoot?: string;
    /** Writable paths the owner gave explicitly; they replace limits read from prose. */
    explicitWritablePaths?: string[];
    /** Whether the project's file system ignores letter case (default true). */
    caseInsensitiveFileSystem?: boolean;
  };

  constructor(
    coordinator: Coordinator,
    worker: WorkerDriver,
    checkpoint: CheckpointDriver,
    applicator: PatchApplicator,
    options: {
      workerName?: string;
      leaseSeconds?: number;
      maximumIdleSeconds?: number;
      model?: string;
      maximumChangedFiles?: number | null;
      maximumChangedLines?: number | null;
      patchPolicy?: "apply" | "capture-only";
      verifier?: VerificationDriver;
      stopPollIntervalMs?: number;
      routeStep?: { provider: string; model: string | null; reasoningEffort: string; financialBasis: string; reason: string };
      onVerifiedMilestone?: (input: {
        jobId: string;
        goalId: string;
        summary: string;
        patchSha256: string;
        changedPaths: string[];
        preDirtyPaths: string[];
        decisionStatus: GoalDecision["status"];
      }) => Promise<MilestoneGitResult | void> | MilestoneGitResult | void;
      milestoneProjectRoot?: string;
      explicitWritablePaths?: string[];
      caseInsensitiveFileSystem?: boolean;
    } = {},
  ) {
    this.coordinator = coordinator;
    this.worker = worker;
    this.checkpoint = checkpoint;
    this.applicator = applicator;
    this.options = options;
  }

  /**
   * Report check, never a gate: new source files whose only importers are test
   * files are recorded for the completion audit, with the claims that name them.
   */
  private recordTestOnlyReach(jobId: string, result: WorkerResult, claims?: { summary?: string | null; evidence?: string[] | null }): void {
    if (!result.patch || !result.workspacePath) return;
    try {
      const added = newPathsFromPatch(readFileSync(String(result.patch.path), "utf8"));
      if (!added.length) return;
      const reach = checkTestOnlyReach(result.workspacePath, added);
      if (!reach.reached.length && !reach.reachedOnlyByTests.length && !reach.notChecked.length) return;
      this.coordinator.recordAuditNote(jobId, "test_only_reach", JSON.stringify({ schemaVersion: 1, ...reach,
        relatedClaims: claims ? relatedClaims(claims, reach.reachedOnlyByTests.map((entry) => entry.path)) : [] }));
    } catch {
      // A report check that cannot run must not change the job's outcome.
    }
  }

  /** What a rejected receipt said, read leniently, for showing as unverified. */
  private static workerClaims(raw: string): Record<string, unknown> {
    let text = String(raw ?? "").trim();
    const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fenced) text = fenced[1].trim();
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch {
      const leading = extractLeadingJsonObject(text);
      try { parsed = leading ? JSON.parse(leading.json) : null; } catch { parsed = null; }
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      return { ...(typeof record.status === "string" ? { status: record.status } : {}),
        ...(typeof record.summary === "string" ? { summary: record.summary } : {}),
        ...(Array.isArray(record.evidence) ? { evidence: record.evidence.filter((item) => typeof item === "string") } : {}) };
    }
    return text ? { text: text.slice(0, 500) } : {};
  }

  /**
   * After a rejected receipt: verify the workspace change the worker left, and when it
   * passes, hold it for the owner's approval instead of ending at uncertain. Returns
   * false when there is nothing to hold, no verifier, or the change fails verification.
   */
  private async holdRejectedReceipt(jobId: string, attempt: number, claimed: Record<string, unknown>, error: UntrustedWorkerReceiptError,
    signal: AbortSignal, heartbeat: () => void): Promise<boolean> {
    const partial = error.partialResult;
    if (!claimed.goal_id || !partial.patch || !partial.workspacePath || !this.options.verifier || this.options.patchPolicy === "capture-only") return false;
    this.coordinator.recordAuditNote(jobId, "route_step_started", JSON.stringify({
      schemaVersion: 1, step: "verify", provider: "software", model: null, financialBasis: "no-model",
      reason: "Verify the workspace change a worker left behind a rejected receipt, before holding it for approval.",
    }));
    let receipt: Awaited<ReturnType<VerificationDriver["verify"]>>;
    try {
      receipt = await this.options.verifier.verify(partial, {
      jobId, attempt, objective: String(claimed.objective), reservedCredits: Number(claimed.reserved_credit_micros) / 1_000_000,
      goalId: String(claimed.goal_id), goalIteration: claimed.goal_iteration === null || claimed.goal_iteration === undefined ? null : Number(claimed.goal_iteration),
      signal, heartbeat,
      });
    } catch (verifyError) {
      this.coordinator.recordAuditNote(jobId, "route_step_completed", JSON.stringify({ schemaVersion: 1, step: "verify", provider: "software",
        model: null, financialBasis: "no-model", passed: false, summary: verifyError instanceof Error ? verifyError.message : String(verifyError) }));
      return false;
    }
    this.coordinator.recordAuditNote(jobId, "route_step_completed", JSON.stringify({
      schemaVersion: 1, step: "verify", provider: "software", model: null, financialBasis: "no-model", passed: receipt.passed,
      projectTestsRan: receipt.projectTestsRan ?? null, summary: receipt.summary, evidence: receipt.evidence, checks: receipt.checks,
    }));
    if (!receipt.passed) return false;
    const patch = receipt.patch ?? partial.patch;
    const workerClaims = Orchestrator.workerClaims(partial.outcome);
    this.recordTestOnlyReach(jobId, { ...partial, patch }, {
      summary: typeof workerClaims.summary === "string" ? workerClaims.summary : null,
      evidence: Array.isArray(workerClaims.evidence) ? workerClaims.evidence as string[] : null });
    const files = patch.changedPaths?.length ? ` (${patch.changedPaths.slice(0, 5).join(", ")}${patch.changedPaths.length > 5 ? `, and ${patch.changedPaths.length - 5} more` : ""})` : "";
    const question = `The worker's final receipt was rejected (${error.message.split(/\r?\n/)[0].slice(0, 200)}), but its workspace change${files} passed verification and is held. Its claims are unverified. Call apply_held_patch to apply it; the goal then continues to check those claims.`;
    this.coordinator.holdInvalidReceipt(jobId, { receiptError: error.message, resultArtifactPath: partial.resultArtifactPath,
      patch: { ...patch, sha256: patch.sha256.toUpperCase() }, workerClaims, question });
    return true;
  }

  /** Sign-in must never inherit a previously resumed state. */
  initializeAfterSignIn(): void {
    this.coordinator.pause();
  }

  async runOnce(goalId?: string): Promise<Record<string, unknown> | null> {
    if (this.active) return null;
    const workerName = this.options.workerName ?? "amadeus-worker-1";
    const leaseSeconds = this.options.leaseSeconds ?? 600;
    const claimed = this.coordinator.claim(workerName, leaseSeconds, goalId);
    if (!claimed) return null;
    const jobId = String(claimed.id);
    const attempt = Number(claimed.attempt_count);
    const controller = new AbortController();
    this.active = { jobId, controller };
    // The provider adapters own idle detection and refresh their timers when
    // productive output arrives. A second orchestration-level timer measures
    // wall-clock duration instead, so it can abort a healthy long-running
    // provider at exactly the configured idle threshold.
    // A single failed poll (for example a briefly locked database) must not kill
    // a healthy worker; only a run of consecutive failures stops it.
    let failedStopPolls = 0;
    const stopMonitor = setInterval(() => {
      try {
        if (this.coordinator.stopRequested(jobId, workerName)) controller.abort();
        failedStopPolls = 0;
      } catch {
        if (++failedStopPolls >= STOP_POLL_FAILURE_LIMIT) controller.abort();
      }
    }, this.options.stopPollIntervalMs ?? 1000);
    let primaryStepRecorded = false;
    let verificationStepStarted = false;
    let verificationStepRecorded = false;
    let patchApplied = false;
    let preDirtyPaths: string[] = [];
    let pendingGitBrief: MilestoneGitResult | null = null;
    try {
      if (this.options.routeStep) {
        this.coordinator.recordAuditNote(jobId, "route_step_started", JSON.stringify({
          schemaVersion: 1, step: "execute", ...this.options.routeStep,
          summary: `Implementation started with ${this.options.routeStep.provider}${this.options.routeStep.model ? ` (${this.options.routeStep.model})` : ""}.`,
        }));
      }
      const goalIteration = claimed.goal_iteration === null || claimed.goal_iteration === undefined ? null : Number(claimed.goal_iteration);
      // A recovery after failed verification starts from the rejected change instead of redoing it.
      const seedPatch = claimed.goal_id && goalIteration ? this.coordinator.recoverySeedPatch(String(claimed.goal_id), goalIteration) : null;
      // An owner-approved scope hold applies its already-verified patch: no model runs.
      const heldApproval = claimed.goal_id ? this.coordinator.approvedHeldPatch(jobId) : null;
      if (heldApproval) assertHeldPatchIntact(heldApproval.patch);
      const result: WorkerResult = heldApproval
        ? { outcome: heldApproval.outcome, patch: heldApproval.patch as PatchArtifact, goalDecision: heldApproval.decision }
        : await this.worker.run({
        jobId,
        attempt,
        objective: String(claimed.objective),
        reservedCredits: Number(claimed.reserved_credit_micros) / 1_000_000,
        goalId: claimed.goal_id ? String(claimed.goal_id) : null,
        goalIteration,
        ...(seedPatch ? { seedPatch } : {}),
        beginModelCall: () => this.coordinator.beginModelCall(jobId),
        signal: controller.signal,
        heartbeat: () => { this.coordinator.heartbeat(jobId, workerName, leaseSeconds); },
        progress: (detail) => {
          this.coordinator.recordAuditNote(jobId, "worker_progress", JSON.stringify({ schemaVersion: 1, ...detail }));
        },
      });
      // An idle watchdog aborts the controller without creating an emergency
      // stop request. Only acknowledgeStopped when the coordinator actually
      // recorded an explicit stop request; otherwise preserve the real worker
      // failure/timeout outcome for reconciliation.
      if (this.coordinator.stopRequested(jobId, workerName)) {
        // Nothing is applied yet here; a job that never reached a model needs no reconciliation.
        if (!this.coordinator.settleStopBeforeModelCall(jobId)) {
          this.coordinator.acknowledgeStopped(jobId, "Emergency termination acknowledged; outcome requires reconciliation.");
        }
        return this.coordinator.getJob(jobId);
      }
      if (!heldApproval && result.usage && result.providerUsage) throw new Error("Worker returned conflicting usage receipts");
      if (heldApproval) {
        // Nothing ran, so there is no usage to account for.
      } else if (result.usage) {
        this.coordinator.recordUsage({
          jobId,
          attempt,
          model: this.options.model ?? "codex-default",
          usage: result.usage,
          reservedCredits: Number(claimed.reserved_credit_micros) / 1_000_000,
        });
      } else if (result.providerUsage) {
        this.coordinator.recordProviderUsage({
          jobId,
          attempt,
          reservedCredits: Number(claimed.reserved_credit_micros) / 1_000_000,
          ...result.providerUsage,
        });
      } else {
        throw new Error("Worker returned no usage receipt");
      }
      if (this.options.routeStep) {
        this.coordinator.recordAuditNote(jobId, "route_step_completed", JSON.stringify({
          schemaVersion: 1, step: "execute", ...this.options.routeStep, passed: true,
        }));
        primaryStepRecorded = true;
      }
      // A goal iteration without a structured decision is untrustworthy: refuse it
      // before anything is applied to the authoritative project.
      if (claimed.goal_id && !result.goalDecision) throw new Error("Goal iteration returned no trustworthy structured decision");
      if (result.goalDecision?.normalizations?.length) {
        this.coordinator.recordAuditNote(jobId, "goal_decision_normalized", JSON.stringify({
          schemaVersion: 1,
          normalizations: result.goalDecision.normalizations,
          // Unknown nested receipt fields: kept as notes, never acted on.
          ...(result.goalDecision.extraFields ? { extraFields: result.goalDecision.extraFields,
            warning: `The receipt carried fields outside the schema (${Object.keys(result.goalDecision.extraFields).join(", ")}); they were kept as notes and not acted on.` } : {}),
          status: result.goalDecision.status,
          resultArtifactPath: result.resultArtifactPath ?? null,
        }));
      }
      if (result.patch) {
        const goalObjective = claimed.goal_id
          ? String(this.coordinator.getGoal(String(claimed.goal_id)).objective)
          : String(claimed.objective);
        if (claimed.goal_id
          && requiresPostDriftHousekeeping(goalObjective, result.patch.changedPaths ?? [])
          && !hasPostDriftHousekeepingEvidence(result.goalDecision)) {
          const detail = "Post-drift housekeeping evidence is missing. The milestone must inspect active source/configuration/workflows/scripts/tests/docs for remnants made obsolete by the repair, remove or quarantine them, preserve historical evidence and unrelated dirty paths, then rerun focused verification.";
          const decision: GoalDecision = {
            status: "blocked",
            summary: detail,
            evidence: [
              `Changed paths requiring housekeeping review: ${(result.patch.changedPaths ?? []).join(", ") || "not reported"}`,
            ],
            nextObjective: null,
            question: null,
            recovery: {
              diagnosis: "A repair or direction-changing milestone returned without the required post-drift housekeeping disposition.",
              nextObjective: "Audit the changed implementation and adjacent active surfaces for redundant or obsolete remnants, remove or quarantine only those remnants, preserve historical evidence and unrelated dirty paths, add the required Housekeeping evidence item, and rerun focused verification before resuming the original outcome.",
              scope: "same-approved-scope",
            },
          };
          this.coordinator.recordAuditNote(jobId, "post_drift_housekeeping_required", JSON.stringify({
            schemaVersion: 1,
            changedPaths: result.patch.changedPaths ?? [],
            authoritativeWorkspaceModified: false,
          }));
          this.coordinator.finishGoalIteration(jobId, detail, result.resultArtifactPath, decision);
          return this.coordinator.getJob(jobId);
        }
        if ((result.patch.lineEndingOnlyLines ?? 0) >= 100
          && (result.patch.lineEndingOnlyLines ?? 0) > (result.patch.semanticChangedLines ?? result.patch.changedLines)) {
          const detail = `Patch rejected before checkpoint or apply: ${result.patch.lineEndingOnlyLines} line-ending-only changes exceed ${result.patch.semanticChangedLines ?? "unknown"} substantive changed lines.`;
          this.coordinator.recordAuditNote(jobId, "line_ending_churn_rejected", detail);
          this.coordinator.finish(jobId, "failed", detail, result.resultArtifactPath);
          return this.coordinator.getJob(jobId);
        }
        if (result.patch.leftOutScratch?.length) {
          // Flagged, and kept out of the patch: hidden scratch folders the task never named.
          this.coordinator.recordAuditNote(jobId, "patch_files_left_out", JSON.stringify({ schemaVersion: 1,
            reason: "new hidden folders the task did not name (worker scratch notes)", folders: result.patch.leftOutScratch }));
        }
        if (result.patch.changedFiles > (this.options.maximumChangedFiles ?? Infinity)
          || result.patch.changedLines > (this.options.maximumChangedLines ?? Infinity)) {
          const detail = {
            schemaVersion: 1,
            reasonCode: "patch-envelope",
            patchPolicy: this.options.patchPolicy ?? "apply",
            resultArtifactPath: result.resultArtifactPath ?? null,
            patch: {
              path: result.patch.path,
              sha256: result.patch.sha256.toUpperCase(),
              bytes: result.patch.bytes,
              changedFiles: result.patch.changedFiles,
              changedLines: result.patch.changedLines,
            },
            configuredEnvelope: {
              maximumChangedFiles: this.options.maximumChangedFiles ?? null,
              maximumChangedLines: this.options.maximumChangedLines ?? null,
            },
            authoritativeWorkspaceModified: false,
          };
          if (this.options.patchPolicy === "capture-only") this.coordinator.recordAuditNote(jobId, "recoverable_failure", JSON.stringify({
            ...detail,
            failureClass: "policy-rejection",
            recoveryStrategy: "promote-preserved-capture",
          }));
          this.coordinator.finish(jobId, "failed", "Capture was preserved but exceeded the current changed-file or changed-line policy; nothing was applied.", result.resultArtifactPath);
          return this.coordinator.getJob(jobId);
        }
        if (this.options.patchPolicy === "capture-only") {
          this.coordinator.recordPatchReceipt({
            jobId,
            attempt,
            patchPath: result.patch.path,
            patchSha256: result.patch.sha256,
            patchBytes: result.patch.bytes,
            changedFiles: result.patch.changedFiles,
            changedLines: result.patch.changedLines,
            checkpointReceipt: "capture-only: authoritative workspace was not modified",
            applied: false,
          });
        } else {
        if (this.options.verifier && !heldApproval) {
          this.coordinator.recordAuditNote(jobId, "route_step_started", JSON.stringify({
            schemaVersion: 1, step: "verify", provider: "software", model: null,
            financialBasis: "no-model", reason: "Independently verify the isolated change before authoritative apply.",
          }));
          verificationStepStarted = true;
          // A worker's "complete" is checked against the commands the goal itself names.
          const namedGoal = claimed.goal_id && result.goalDecision?.status === "complete" ? this.coordinator.getGoal(String(claimed.goal_id)) : null;
          const namedChecks = namedGoal ? extractNamedChecks(`${String(namedGoal.success_criteria ?? "")}\n${String(namedGoal.objective ?? "")}`,
            { projectRoot: namedGoal.project_root ? String(namedGoal.project_root) : undefined }).checks : [];
          const receipt = await this.options.verifier.verify(result, {
            ...(namedChecks.length ? { namedChecks } : {}),
            jobId, attempt, objective: String(claimed.objective),
            reservedCredits: Number(claimed.reserved_credit_micros) / 1_000_000,
            goalId: claimed.goal_id ? String(claimed.goal_id) : null,
            goalIteration: claimed.goal_iteration === null || claimed.goal_iteration === undefined ? null : Number(claimed.goal_iteration),
            signal: controller.signal,
            heartbeat: () => { this.coordinator.heartbeat(jobId, workerName, leaseSeconds); },
          });
          this.coordinator.recordAuditNote(jobId, "route_step_completed", JSON.stringify({
            schemaVersion: 1, step: "verify", provider: "software", model: null,
            financialBasis: "no-model", passed: receipt.passed, projectTestsRan: receipt.projectTestsRan ?? null, summary: receipt.summary,
            evidence: receipt.evidence, checks: receipt.checks,
            ...(receipt.patch ? { rebuiltPatch: { sha256: receipt.patch.sha256.toUpperCase(), changedFiles: receipt.patch.changedFiles } } : {}),
          }));
          verificationStepRecorded = true;
          if (receipt.namedChecks?.length) {
            this.coordinator.recordAuditNote(jobId, "named_checks", JSON.stringify({ schemaVersion: 1, checks: receipt.namedChecks }));
          }
          // A named check that does not hold means the goal is not complete: keep it open, starting from this change.
          const namedFailure = receipt.namedChecks?.find((check) => !check.passed);
          if (namedFailure && claimed.goal_id && receipt.checks.every((check) => check.passed)) {
            const said = `\`${namedFailure.command}\` must ${namedFailure.expectation}, but it ${namedFailure.reason ?? "did not"}${namedFailure.firstErrorLine ? `: ${namedFailure.firstErrorLine}` : ""}`;
            this.coordinator.recordAuditNote(jobId, "verification_recovery_required", JSON.stringify({
              schemaVersion: 1, summary: receipt.summary, evidence: receipt.evidence, checks: receipt.checks, namedChecks: receipt.namedChecks,
              patch: { path: result.patch.path, sha256: result.patch.sha256.toUpperCase() }, authoritativeWorkspaceModified: false,
            }));
            const decision: GoalDecision = {
              status: "continue",
              summary: `"Complete" was not accepted: a check the goal names did not hold. ${said}.`,
              evidence: receipt.namedChecks!.map((check) => `${check.command}: ${check.passed ? "held" : check.reason ?? "failed"}`),
              nextObjective: `The goal is not complete yet: ${said}. Your workspace starts with your last change already applied: do not redo it. Make that check hold, keep every other check the goal names holding, run them all, then report complete.`,
              remainingCriterion: `${namedFailure.command} ${namedFailure.expectation}`,
              question: null,
            };
            this.coordinator.finishGoalIteration(jobId, decision.summary, result.resultArtifactPath, decision);
            return this.coordinator.getJob(jobId);
          }
          // The declared build step regenerated derived files; apply them with the sources.
          if (receipt.passed && receipt.patch) result.patch = receipt.patch;
          if (!receipt.passed) {
            const detail = `Independent ordinary-software verification failed before apply: ${receipt.summary}`;
            const failedOutput = receipt.checks.find((check) => !check.passed)?.outputTail?.trim();
            if (claimed.goal_id) {
              const decision: GoalDecision = {
                status: "blocked",
                summary: detail,
                evidence: [...receipt.evidence, ...receipt.checks.map((check) => `${check.command}: exit ${check.exitCode}`)],
                nextObjective: null,
                question: null,
                recovery: {
                  diagnosis: failedOutput ? `${receipt.summary}\nLast output of the failed check:\n${failedOutput}` : receipt.summary,
                  nextObjective: "Your workspace starts with the rejected change already applied: do not redo it. Correct the verified failure, perform post-drift housekeeping for any redundant artifacts exposed by the correction, rerun the failed check and focused tests, then resume the original milestone without repeating the failed operation unchanged.",
                  scope: "same-approved-scope",
                },
              };
              this.coordinator.recordAuditNote(jobId, "verification_recovery_required", JSON.stringify({
                schemaVersion: 1,
                summary: receipt.summary,
                evidence: receipt.evidence,
                checks: receipt.checks,
                // The recovery iteration's workspace is seeded with this patch.
                patch: { path: result.patch.path, sha256: result.patch.sha256.toUpperCase() },
                authoritativeWorkspaceModified: false,
              }));
              this.coordinator.finishGoalIteration(jobId, detail, result.resultArtifactPath, decision);
            } else {
              this.coordinator.finish(jobId, "failed", detail, result.resultArtifactPath);
            }
            return this.coordinator.getJob(jobId);
          }
        }
        if (claimed.goal_id && !heldApproval) this.recordTestOnlyReach(jobId, result, result.goalDecision);
        // Verified work that reaches outside the stated limits is a scope mismatch, not a
        // model failure: keep the patch, run no model again, and ask the owner once.
        if (claimed.goal_id && !heldApproval) {
          const explicit = (this.options.explicitWritablePaths ?? []).filter((path) => path && path !== ".");
          const limits = explicit.length ? explicit : this.coordinator.goalPathLimits(String(claimed.goal_id)) ?? [];
          const outsideLimits = pathsOutsideLimits(result.patch.changedPaths ?? [], limits,
            { caseInsensitive: this.options.caseInsensitiveFileSystem ?? true });
          if (outsideLimits.length) {
            const nearMisses = outsideLimits.map((path) => ({ path, nearMiss: nearMissLimit(path, limits, { caseInsensitive: true }) }));
            const limitText = `${limits.length === 1 ? "limit" : "limits"} ${limits.join(", ")}`;
            const differences = nearMisses.slice(0, 10).map(({ path, nearMiss }) => nearMiss
              ? `${path} differs from the stated limit ${nearMiss.limit} only by ${nearMiss.kind}, likely a parsing error (${nearMiss.kind}) rather than an out-of-scope write`
              : `${path} is outside the stated ${limitText}`).join("; ") + (outsideLimits.length > 10 ? `; and ${outsideLimits.length - 10} more` : "");
            const question = `Verified patch held: ${differences}. Call apply_held_patch to apply it as is, or apply_held_patch with widenLimits:true to also widen the limit to ${outsideLimits.length === 1 ? "this path" : "these paths"}.`;
            this.coordinator.holdScopeMismatch(jobId, { outcome: result.outcome, resultArtifactPath: result.resultArtifactPath,
              decision: result.goalDecision!, patch: { ...result.patch, sha256: result.patch.sha256.toUpperCase() },
              limits, outsideLimits, question, nearMisses });
            return this.coordinator.getJob(jobId);
          }
        }
        let checkpointReceipt: string;
        try {
          checkpointReceipt = await this.checkpoint.createVerifiedCheckpoint(jobId);
        } catch (error) {
          this.coordinator.finish(jobId, "failed", `Verified pre-apply checkpoint failed: ${error instanceof Error ? error.message : String(error)}`);
          return this.coordinator.getJob(jobId);
        }
        if (this.options.onVerifiedMilestone && this.options.milestoneProjectRoot) {
          preDirtyPaths = listDirtyPaths(this.options.milestoneProjectRoot);
        }
        try {
          await this.applicator.apply(result.patch, checkpointReceipt);
        } catch (error) {
          this.coordinator.uncertain(jobId, `Patch application outcome is uncertain: ${error instanceof Error ? error.message : String(error)}`);
          return this.coordinator.getJob(jobId);
        }
        this.coordinator.recordPatchReceipt({
          jobId,
          attempt,
          patchPath: result.patch.path,
          patchSha256: result.patch.sha256,
          patchBytes: result.patch.bytes,
          changedFiles: result.patch.changedFiles,
          changedLines: result.patch.changedLines,
          checkpointReceipt,
          applied: true,
        });
        patchApplied = true;
        }
      }
      if (claimed.goal_id) {
        if (!result.goalDecision) throw new Error("Goal iteration returned no trustworthy structured decision");
        const decision = result.goalDecision;
        const shouldGit = Boolean(this.options.onVerifiedMilestone)
          && patchApplied
          && decision.status === "complete";
        // Commit/push after authoritative apply and before successor dispatch so the
        // push-status event is durable first; Git failures never block finish.
        if (shouldGit) {
          try {
            const gitResult = await this.options.onVerifiedMilestone!({
              jobId,
              goalId: String(claimed.goal_id),
              summary: result.outcome,
              patchSha256: result.patch!.sha256,
              changedPaths: result.patch?.changedPaths ?? [],
              preDirtyPaths,
              decisionStatus: decision.status,
            });
            if (gitResult) pendingGitBrief = gitResult;
          } catch (error) {
            const failed = {
              status: "failed" as const,
              branch: null,
              commit: null,
              commitMessage: null,
              remote: null,
              pushOutcome: "not_attempted" as const,
              reason: error instanceof Error ? error.message : String(error),
              brief: "",
            };
            failed.brief = `status=failed; commitMessage=(none); sha=(none); branch=(none); remote=(none); push=not_attempted; detail=${failed.reason}`;
            this.coordinator.recordMilestoneGitAutomation({
              jobId,
              goalId: String(claimed.goal_id),
              result: failed,
            });
            pendingGitBrief = failed;
          }
        }
        this.coordinator.finishGoalIteration(jobId, result.outcome, result.resultArtifactPath, decision);
        if (pendingGitBrief) {
          this.coordinator.attachMilestoneGitBrief(String(claimed.goal_id), pendingGitBrief.brief);
        }
      } else {
        this.coordinator.finish(jobId, "completed", result.outcome, result.resultArtifactPath);
      }
      return this.coordinator.getJob(jobId);
    } catch (error) {
      if (verificationStepStarted && !verificationStepRecorded) {
        this.coordinator.recordAuditNote(jobId, "route_step_completed", JSON.stringify({
          schemaVersion: 1, step: "verify", provider: "software", model: null,
          financialBasis: "no-model", passed: false,
          summary: error instanceof Error ? error.message : String(error),
        }));
      }
      if (this.options.routeStep && !primaryStepRecorded) {
        this.coordinator.recordAuditNote(jobId, "route_step_completed", JSON.stringify({
          schemaVersion: 1, step: "execute", ...this.options.routeStep, passed: false,
          summary: error instanceof Error ? error.message : String(error),
        }));
      }
      if (this.coordinator.stopRequested(jobId, workerName)) {
        if (patchApplied || !this.coordinator.settleStopBeforeModelCall(jobId)) {
          this.coordinator.acknowledgeStopped(jobId, "Emergency termination acknowledged; outcome requires reconciliation.");
        }
      } else if (error instanceof DefiniteWorkerFailure) {
        this.coordinator.finish(jobId, "failed", error.message);
      } else if (error instanceof UntrustedWorkerReceiptError) {
        const partial = error.partialResult;
        if (partial.usage) {
          this.coordinator.recordUsage({
            jobId,
            attempt,
            model: this.options.model ?? "codex-default",
            usage: partial.usage,
            reservedCredits: Number(claimed.reserved_credit_micros) / 1_000_000,
          });
        } else if (partial.providerUsage) {
          this.coordinator.recordProviderUsage({
            jobId,
            attempt,
            reservedCredits: Number(claimed.reserved_credit_micros) / 1_000_000,
            ...partial.providerUsage,
          });
        }
        let held = false;
        try {
          held = await this.holdRejectedReceipt(jobId, attempt, claimed, error, controller.signal,
            () => { this.coordinator.heartbeat(jobId, workerName, leaseSeconds); });
        } catch {
          held = false;
        }
        if (!held) {
          this.coordinator.uncertain(
            jobId,
            `Worker completed with an untrusted final receipt: ${error.message}`,
            partial.resultArtifactPath,
          );
        }
      } else {
        this.coordinator.uncertain(jobId, `Worker process ended without a trustworthy receipt: ${error instanceof Error ? error.message : String(error)}`);
      }
      return this.coordinator.getJob(jobId);
    } finally {
      clearInterval(stopMonitor);
      this.active = null;
    }
  }

  stopNow(reason = "Owner requested immediate stop"): string[] {
    const stopping = this.coordinator.stopNow(reason);
    if (this.active && stopping.includes(this.active.jobId)) this.active.controller.abort();
    return stopping;
  }
}
