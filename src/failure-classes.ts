/**
 * Why an attempt failed decides what the next attempt runs on. Most failures
 * say nothing about a model's ability: a coordinator bug, a stale setting, an
 * expired sign-in or a sandbox refusal must never cost a stronger model.
 *
 * Classes, and what each does to the next route:
 * - coordinator-defect, environment-config, auth-sign-in, sandbox-isolation:
 *   not the model's fault; retry the same cheapest route once the cause is fixed.
 * - provider-outage-limit: move sideways to another provider at the same tier.
 * - model-quality: the work itself was wrong or incomplete; the only class that
 *   may raise the tier, and only for the next step.
 * - task-ambiguity: the goal needs the owner's answer; no stronger model helps.
 * - scope-mismatch: verified work touched files outside the stated limits; the
 *   patch is kept for the owner to approve, and no model runs again.
 * - invalid-receipt: the worker's final receipt did not match the schema; its
 *   verified workspace change is held for the owner, and no model runs again.
 * - unclassified: nothing recognisable; treated as a possible model failure for
 *   the owner-question pause, but never a reason to escalate.
 *
 * Recognised from the failure text by the wording tools and Amadeus itself use,
 * never by a project's or a machine's names.
 */
import { detectUsageLimit } from "./provider-limits.ts";

export type FailureClass = "coordinator-defect" | "environment-config" | "auth-sign-in" | "sandbox-isolation"
  | "provider-outage-limit" | "model-quality" | "task-ambiguity" | "scope-mismatch" | "invalid-receipt" | "unclassified";

export type FailureRoute = "retry-cheapest" | "sideways" | "step-up" | "ask-owner";

export const FAILURE_ROUTE: Record<FailureClass, FailureRoute> = {
  "coordinator-defect": "retry-cheapest",
  "environment-config": "retry-cheapest",
  "auth-sign-in": "retry-cheapest",
  "sandbox-isolation": "retry-cheapest",
  "provider-outage-limit": "sideways",
  "model-quality": "step-up",
  "task-ambiguity": "ask-owner",
  "scope-mismatch": "ask-owner",
  "invalid-receipt": "ask-owner",
  "unclassified": "retry-cheapest",
};

export const FAILURE_LABEL: Record<FailureClass, string> = {
  "coordinator-defect": "Amadeus coordinator defect",
  "environment-config": "environment or configuration",
  "auth-sign-in": "provider sign-in",
  "sandbox-isolation": "sandbox or isolation",
  "provider-outage-limit": "provider outage or usage limit",
  "model-quality": "model work quality",
  "task-ambiguity": "unclear task",
  "scope-mismatch": "changed files outside the stated limits",
  "invalid-receipt": "final receipt did not match the schema",
  "unclassified": "unrecognised failure",
};

/** Failures the model (or the task wording) may be responsible for; only these count toward the owner-question pause. */
export function isModelOrTaskFailure(failureClass: FailureClass): boolean {
  return failureClass === "model-quality" || failureClass === "task-ambiguity" || failureClass === "unclassified";
}

// Order matters: a specific cause named inside a generic wrapper wins.
const RULES: Array<[FailureClass, RegExp]> = [
  ["auth-sign-in", /\b(?:HTTP|status|error|code|API Error)[:\s]*401\b|\b401 Unauthorized\b|\bunauthori[sz]ed\b|authentication[_ ](?:error|failed|required|expired)|\b(?:oauth|access|refresh|session)\s+token\s+(?:has\s+)?(?:expired|is invalid|revoked)|\btoken (?:has )?expired\b|\binvalid_grant\b|\bnot (?:logged|signed) in\b|\b(?:log|sign)[- ]?in (?:is )?(?:required|expired|again)\b|\bplease (?:run )?(?:\/)?(?:log|sign)[- ]?in\b|sign-in (?:has )?expired/i],
  ["provider-outage-limit", /\b(?:HTTP|status|error|code|API Error)[:\s]*(?:429|5\d\d)\b|\b(?:429|5\d\d) (?:Too Many|Internal Server|Bad Gateway|Service Unavailable|Gateway|Overloaded)|rate[ _-]?limit|too many requests|\boverloaded\b|service unavailable|temporarily unavailable|bad gateway|gateway time-?out|\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|\bENOTFOUND\b|network (?:error|is unreachable)|stream disconnected|upstream (?:error|connect)/i],
  ["environment-config", /\brequires an existing absolute\b|harness is unavailable|\bstale (?:worker )?config|points? (?:at|into) a (?:removed|deleted|missing|older)|removed [\d.]+ (?:\w+ )?install|\bENOENT\b|no such file or directory|cannot find (?:module|the path|path)|is not recognized as an internal or external command|command not found|executable (?:was )?not found|\bnot configured\b|missing (?:dependency|executable|runtime)|version mismatch/i],
  ["coordinator-defect", /Worker repository is not clean|verify step (?:rejected|failed)[^.]*not clean|\b(?:TypeError|ReferenceError|SyntaxError|RangeError)\b|Cannot read propert(?:y|ies) of|is not a function|is not iterable|SQLITE_\w+|database is locked|\bjob is (?:already terminal|not (?:a running|the goal's current))|no trustworthy structured decision|coordinator (?:bug|defect|error)|internal (?:error|defect)/i],
  ["sandbox-isolation", /isolation acceptance|sensitiveReadDenied|outsideRead|isolation (?:check|probe|receipt) (?:failed|rejected)|\bsandbox(?:ed)? (?:refused|denied|failed|error)|CreateProcess(?:W)? (?:failed|error)|0xC0000142|STATUS_DLL_INIT_FAILED|containment (?:failed|refused)|Access is denied|\bEPERM\b|\bEACCES\b/i],
  ["scope-mismatch", /outside the (?:goal's )?stated limits?/i],
  ["model-quality", /verification failed|tests? (?:failed|fail|broke|broken|regress)|\bfailed (?:project )?tests?\b|\d+ (?:of \d+ )?(?:project )?tests? failed|assertion(?:Error)? failed|patch (?:did not|does not|failed to|could not) apply|line-ending churn|whitespace errors?|git diff --check|post-drift housekeeping evidence is missing|incomplete (?:work|change|implementation)|did not (?:implement|complete|finish)|no (?:project )?changes? (?:were )?(?:made|produced)|compil(?:e|ation) (?:error|failed)|build failed|type ?check failed|lint(?:ing)? failed/i],
  ["task-ambiguity", /\bambiguous\b|\bunclear (?:goal|task|requirement|instruction)|conflicting (?:requirements|instructions|criteria)|needs? (?:the )?owner(?:'s)? (?:answer|decision|choice)|cannot determine (?:what|which)|which (?:one|option|reading) (?:is|was) (?:meant|intended)/i],
];

export type ClassifiedFailure = { failureClass: FailureClass; label: string; route: FailureRoute; matched: string | null };

export function classifyFailure(input: { text: string | null | undefined; decisionStatus?: string | null; question?: string | null }): ClassifiedFailure {
  const text = String(input.text ?? "");
  const result = (failureClass: FailureClass, matched: string | null): ClassifiedFailure =>
    ({ failureClass, label: FAILURE_LABEL[failureClass], route: FAILURE_ROUTE[failureClass], matched });
  const limit = detectUsageLimit(text);
  if (limit) return result("provider-outage-limit", limit.matched);
  for (const [failureClass, pattern] of RULES) {
    const match = pattern.exec(text);
    if (match) return result(failureClass, match[0]);
  }
  // A blocked decision that asks the owner a question is waiting on the task, not on a model.
  if (input.decisionStatus === "blocked" && input.question?.trim()) return result("task-ambiguity", "owner question");
  return result("unclassified", null);
}

/** First line of a failure, for plain reasons and repeat detection. */
export function failureHeadline(text: string | null | undefined, max = 200): string {
  const line = String(text ?? "").split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
