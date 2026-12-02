import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyFailure } from '../src/failure-classes.ts';
import { retryRouting, selectWorkRoute } from '../src/work-routing.ts';
import { Coordinator } from '../src/coordinator.ts';

const CODEX = 'codex-chatgpt-signin';
const CLAUDE = 'claude-subscription-signin';
const catalog = { fetchedAt: 'test', models: [
  { slug: 'gpt-frontier', priority: 0, supportedEfforts: ['low', 'medium', 'high'] },
  { slug: 'gpt-workhorse', priority: 1, supportedEfforts: ['low', 'medium', 'high'] },
  { slug: 'gpt-efficient', priority: 2, supportedEfforts: ['low', 'medium', 'high'] },
] };
const routine = 'Implement the helper function';
const base = { objective: routine, cursorInstalled: false, installedProviders: [CODEX, CLAUDE], hostProvider: CODEX, catalog };

// One real-world example of each failure type; the class decides the next route.
const EXAMPLES = {
  'coordinator-defect': 'Execute step passed but the independent verify step failed: "Worker repository is not clean" in verifyWorkspace',
  'environment-config': 'Claude dispatch requires an existing absolute isolation security-state probe',
  'auth-sign-in': 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
  'sandbox-isolation': 'Worker process ended without a trustworthy receipt: codex per-workspace isolation acceptance failed: sensitiveReadDenied',
  'provider-outage-limit': 'Claude AI usage limit reached; try again later',
  'model-quality': 'Independent ordinary-software verification failed before apply: 3 of 120 project tests failed',
};

test('every failed attempt gets a class from what actually went wrong', () => {
  for (const [expected, text] of Object.entries(EXAMPLES)) {
    assert.equal(classifyFailure({ text }).failureClass, expected, text);
  }
  assert.equal(classifyFailure({ text: 'TypeError: Cannot read properties of undefined (reading \'id\')' }).failureClass, 'coordinator-defect');
  assert.equal(classifyFailure({ text: 'cursor isolation acceptance harness is unavailable' }).failureClass, 'environment-config');
  assert.equal(classifyFailure({ text: 'HTTP 503 Service Unavailable from the provider' }).failureClass, 'provider-outage-limit');
  assert.equal(classifyFailure({ text: 'Not logged in. Please run login.' }).failureClass, 'auth-sign-in');
  // A scope hold is the owner's call, never a reason for a stronger model.
  assert.equal(classifyFailure({ text: 'Patch held: 1 changed file(s) are outside the goal\'s stated limits' }).failureClass, 'scope-mismatch');
  assert.equal(classifyFailure({ text: 'Two readings of the goal conflict', decisionStatus: 'blocked',
    question: 'Should the report include draft orders?' }).failureClass, 'task-ambiguity');
  assert.equal(classifyFailure({ text: 'attempt 1 failed' }).failureClass, 'unclassified');
});

function failedAt(failureClass, provider = CODEX, capabilityTier = 'efficient') {
  return { jobStatus: 'failed', provider, capabilityTier, failureDetail: EXAMPLES[failureClass] ?? failureClass };
}

test('coordinator, config, sign-in and sandbox failures retry the same cheapest route', () => {
  for (const failureClass of ['coordinator-defect', 'environment-config', 'auth-sign-in', 'sandbox-isolation']) {
    const retry = retryRouting([failedAt(failureClass)]);
    assert.equal(retry.latestFailureClass, failureClass);
    assert.equal(retry.stepUp, null, failureClass);
    assert.deepEqual(retry.avoidProviders, [], failureClass);
    const route = selectWorkRoute({ ...base, ...retry.routeInput });
    assert.equal(route.provider, CODEX, failureClass);
    assert.equal(route.capabilityTier, 'efficient', failureClass);
    assert.equal(route.model, 'gpt-efficient', failureClass);
  }
});

test('an outage or usage limit moves sideways to another provider at the same tier, never up', () => {
  const retry = retryRouting([failedAt('provider-outage-limit')]);
  assert.equal(retry.stepUp, null);
  assert.deepEqual(retry.avoidProviders, [CODEX]);
  const route = selectWorkRoute({ ...base, ...retry.routeInput });
  assert.equal(route.provider, CLAUDE);
  assert.equal(route.capabilityTier, 'efficient');
  // Every provider out: wait on the cheapest tier rather than climbing.
  const allOut = retryRouting([failedAt('provider-outage-limit', CLAUDE), failedAt('provider-outage-limit', CODEX)]);
  const cheapest = selectWorkRoute({ ...base, ...allOut.routeInput });
  assert.equal(cheapest.capabilityTier, 'efficient');
});

test('only a model-quality failure raises the tier, one step at a time', () => {
  const fromEfficient = retryRouting([failedAt('model-quality')]);
  assert.deepEqual(fromEfficient.stepUp?.fromTier, 'efficient');
  const workhorse = selectWorkRoute({ ...base, ...fromEfficient.routeInput });
  assert.equal(workhorse.capabilityTier, 'workhorse');
  assert.equal(workhorse.model, 'gpt-workhorse');
  assert.match(workhorse.reason, /model-quality/i);
  const fromWorkhorse = retryRouting([failedAt('model-quality', CODEX, 'workhorse')]);
  assert.equal(selectWorkRoute({ ...base, ...fromWorkhorse.routeInput }).capabilityTier, 'frontier');
  // A task-ambiguity failure is the owner's question, not a reason for a stronger model.
  const ambiguous = retryRouting([{ ...failedAt('task-ambiguity'), jobStatus: 'completed', decisionStatus: 'blocked',
    failureDetail: 'The goal can be read two ways', question: 'Which reading is meant?' }]);
  assert.equal(ambiguous.latestFailureClass, 'task-ambiguity');
  assert.equal(selectWorkRoute({ ...base, ...ambiguous.routeInput }).capabilityTier, 'efficient');
});

test('after an escalated step passes, the next step starts again from the cheapest route', () => {
  const history = [
    { jobStatus: 'completed', decisionStatus: 'continue', provider: CODEX, capabilityTier: 'workhorse' },
    failedAt('model-quality'),
  ];
  const retry = retryRouting(history);
  assert.equal(retry.stepUp, null);
  const route = selectWorkRoute({ ...base, ...retry.routeInput });
  assert.equal(route.capabilityTier, 'efficient');
  assert.equal(route.model, 'gpt-efficient');
});

test('strong steps are capped, and the top tier needs a model-quality failure on the workhorse tier or a pin', () => {
  const design = 'Find the root cause of the race condition';
  assert.equal(selectWorkRoute({ ...base, objective: design }).capabilityTier, 'workhorse');
  const strongRun = [
    { jobStatus: 'completed', decisionStatus: 'continue', provider: CODEX, capabilityTier: 'workhorse' },
    { jobStatus: 'completed', decisionStatus: 'continue', provider: CODEX, capabilityTier: 'workhorse' },
  ];
  const capped = selectWorkRoute({ ...base, objective: design, ...retryRouting(strongRun).routeInput });
  assert.equal(capped.capabilityTier, 'efficient');
  assert.match(capped.reason, /cap/i);
  assert.equal(selectWorkRoute({ ...base, objective: 'Solve the hardest end-to-end problem' }).capabilityTier, 'workhorse');
  const pinned = selectWorkRoute({ ...base, pinned: { provider: CODEX, model: 'gpt-frontier', reasoningEffort: 'high' } });
  assert.equal(pinned.model, 'gpt-frontier');
});

function goal(t) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-failure-routing-'));
  let tick = Date.UTC(2026, 11, 3, 0, 0, 0);
  const coordinator = new Coordinator(join(root, 'coordinator.sqlite'), { now: () => new Date(tick += 1000) });
  t.after(() => { coordinator.close(); rmSync(root, { recursive: true, force: true }); });
  const goalId = String(coordinator.createGoal({ objective: 'Improve the module', successCriteria: 'Tests pass',
    constraints: 'Stay in scope', idempotencyKey: `g-${Math.random()}`, reserveCredits: 1 }).goal.id);
  coordinator.resume();
  const fail = (text) => {
    const job = coordinator.claim('worker', 600, goalId);
    coordinator.finish(String(job.id), 'failed', text);
    const retried = coordinator.retryFailedGoal(goalId, 'host retry');
    if (retried.status === 'paused') coordinator.resumeGoal(goalId);
    return { jobId: String(job.id), goal: coordinator.getGoal(goalId) };
  };
  return { coordinator, goalId, fail };
}

test('the failure class is recorded on the failed job', (t) => {
  const { coordinator, fail } = goal(t);
  const { jobId } = fail(EXAMPLES['auth-sign-in']);
  const note = coordinator.events(jobId).find((event) => event.kind === 'failure_classified');
  assert.ok(note, 'failure_classified recorded');
  assert.equal(JSON.parse(JSON.parse(String(note.detail)).detail).failureClass, 'auth-sign-in');
});

test('the ask-the-owner pause counts only model-quality and task failures', (t) => {
  const { coordinator, goalId, fail } = goal(t);
  fail(EXAMPLES['coordinator-defect']);
  fail(EXAMPLES['environment-config']);
  const last = fail(EXAMPLES['auth-sign-in']);
  assert.notEqual(last.goal.status, 'waiting_approval');
  assert.equal(coordinator.progressGuard(goalId).consecutiveFailures, 0);
  fail(EXAMPLES['model-quality']);
  fail(EXAMPLES['model-quality']);
  const third = fail(EXAMPLES['model-quality']);
  assert.equal(third.goal.status, 'waiting_approval');
  assert.match(String(third.goal.question), /3 attempts in a row failed/);
});

test('the same non-model problem repeating stops with a plain reason instead of looping or escalating', (t) => {
  const { fail } = goal(t);
  fail(EXAMPLES['environment-config']);
  fail(EXAMPLES['environment-config']);
  const third = fail(EXAMPLES['environment-config']);
  assert.equal(third.goal.status, 'waiting_approval');
  assert.match(String(third.goal.question), /not the model's fault/);
  assert.match(String(third.goal.question), /security-state probe/);
});

test('an escalated step does the judgment work and hands routine implementation back down', async () => {
  const { withStepDownGuidance, STEP_DOWN_GUIDANCE } = await import('../src/goal-protocol.ts');
  const { planWorkRoute } = await import('../src/work-routing.ts');
  const escalated = planWorkRoute({ ...base, ...retryRouting([failedAt('model-quality')]).routeInput });
  assert.equal(escalated.primary.capabilityTier, 'workhorse');
  assert.match(escalated.stepDown?.reason ?? '', /cheapest/);
  assert.deepEqual(escalated.steps.map((step) => step.provider), ['software', CODEX, 'software']);
  assert.ok(withStepDownGuidance('Fix the parser', escalated.primary).includes(STEP_DOWN_GUIDANCE));
  const cheap = planWorkRoute(base);
  assert.equal(cheap.stepDown, null);
  assert.equal(withStepDownGuidance('Fix the parser', cheap.primary), 'Fix the parser');
  // An owner pin is the owner's choice, not an escalation to undo.
  const pinned = selectWorkRoute({ ...base, pinned: { provider: CODEX, model: 'gpt-frontier', reasoningEffort: 'high' } });
  assert.equal(withStepDownGuidance('Fix the parser', pinned), 'Fix the parser');
});
