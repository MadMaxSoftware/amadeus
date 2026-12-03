import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { formatGoalIterationObjective, parseGoalDecision, RECEIPT_SCHEMA_TEXT } from '../src/goal-protocol.ts';
import { Coordinator } from '../src/coordinator.ts';
import { Orchestrator, UntrustedWorkerReceiptError } from '../src/orchestrator.ts';

const base = { summary: 'Implemented the change', evidence: ['npm test passed'], nextStreamObjective: null, remainingCriterion: null,
  question: null, nextRoute: null };

test('an extra field inside a nested receipt object is kept as a note with a warning, not a rejection', () => {
  const decision = parseGoalDecision(JSON.stringify({ ...base, status: 'blocked', nextObjective: null, recovery: null,
    hostHandoff: { action: 'Run the signed-in readback', reason: 'the sandbox has no network' } }));
  assert.deepEqual(decision.hostHandoff, { action: 'Run the signed-in readback' }, 'only the known field is acted on');
  assert.deepEqual(decision.extraFields, { 'hostHandoff.reason': 'the sandbox has no network' });
  assert.ok(decision.normalizations.includes('kept_unknown_field_as_note:hostHandoff.reason'));

  const recovery = parseGoalDecision(JSON.stringify({ ...base, status: 'blocked', nextObjective: null, hostHandoff: null,
    recovery: { diagnosis: 'd', nextObjective: 'n', scope: 'same-approved-scope', note: 'x' } }));
  assert.equal(recovery.recovery.scope, 'same-approved-scope');
  assert.deepEqual(recovery.extraFields, { 'recovery.note': 'x' });

  const route = parseGoalDecision(JSON.stringify({ ...base, status: 'continue', nextObjective: 'next', recovery: null, hostHandoff: null,
    nextRoute: { provider: 'codex-chatgpt-signin', model: 'm', why: 'cheaper' } }));
  assert.deepEqual(route.nextRoute, { provider: 'codex-chatgpt-signin', model: 'm' });
  assert.deepEqual(route.extraFields, { 'nextRoute.why': 'cheaper' });
});

test('known nested fields stay strict: missing required, wrong type and wrong value still reject', () => {
  const blocked = { ...base, status: 'blocked', nextObjective: null };
  assert.throws(() => parseGoalDecision(JSON.stringify({ ...blocked, recovery: null, hostHandoff: { reason: 'no action given' } })),
    /hostHandoff.action must be non-empty text/);
  assert.throws(() => parseGoalDecision(JSON.stringify({ ...blocked, recovery: null, hostHandoff: { action: 42 } })),
    /hostHandoff.action must be non-empty text/);
  assert.throws(() => parseGoalDecision(JSON.stringify({ ...blocked, hostHandoff: null,
    recovery: { diagnosis: 'd', nextObjective: 'n', scope: 'broader scope' } })), /same approved scope/);
  assert.throws(() => parseGoalDecision(JSON.stringify({ ...blocked, hostHandoff: null,
    recovery: { diagnosis: 'd', scope: 'same-approved-scope' } })), /recovery.nextObjective must be non-empty text/);
  assert.throws(() => parseGoalDecision(JSON.stringify({ ...base, status: 'continue', nextObjective: 'n', recovery: null, hostHandoff: null,
    nextRoute: { provider: 'codex-chatgpt-signin', model: 7 } })), /nextRoute.model must be non-empty text/);
  assert.throws(() => parseGoalDecision(JSON.stringify({ ...blocked, recovery: null, hostHandoff: 'run it' })),
    /hostHandoff must be an object/);
});

test('the worker prompt states the exact receipt schema, including the allowed nested fields', () => {
  const prompt = formatGoalIterationObjective({ goalObjective: 'g', successCriteria: 's', constraints: 'c', iteration: 1, iterationObjective: 'o' });
  assert.ok(prompt.includes(RECEIPT_SCHEMA_TEXT));
  const schema = JSON.parse(readFileSync(new URL('../src/goal-decision.schema.json', import.meta.url), 'utf8'));
  for (const name of ['recovery', 'hostHandoff', 'nextRoute']) {
    const fields = Object.keys(schema.properties[name].anyOf[1].properties);
    const described = new RegExp(`${name}: null or \\{([^}]*)\\}`).exec(RECEIPT_SCHEMA_TEXT)?.[1] ?? '';
    assert.deepEqual([...described.matchAll(/"(\w+)":/g)].map((match) => match[1]), fields, `${name} fields match the schema`);
  }
  assert.match(RECEIPT_SCHEMA_TEXT, /no other fields/i);
  assert.match(RECEIPT_SCHEMA_TEXT, /put any reason or explanation in summary or evidence/i);
});

const providerUsage = { provider: 'fake', model: null, sessionId: 'session', requestId: null, durationMs: null, durationApiMs: null,
  tokenUsageAvailable: false, inputTokens: null, cachedInputTokens: null, cacheWriteInputTokens: null, outputTokens: null, actualProviderCredits: null };

function harness(t, { patch = true, verifyPasses = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-receipt-'));
  const coordinator = new Coordinator(join(root, 'coordinator.sqlite'));
  t.after(() => { coordinator.close(); rmSync(root, { recursive: true, force: true }); });
  const goalId = String(coordinator.createGoal({ objective: 'Implement the parser', successCriteria: 'Tests pass',
    constraints: 'Stay in scope', idempotencyKey: `receipt-${Math.random()}`, reserveCredits: 1 }).goal.id);
  coordinator.resume();
  const patchFile = join(root, 'p.patch');
  writeFileSync(patchFile, 'diff --git a/src/parser.ts b/src/parser.ts\n');
  const sha256 = createHash('sha256').update(readFileSync(patchFile)).digest('hex');
  const calls = { worker: 0, verify: 0, checkpoint: 0, apply: 0 };
  const rawReceipt = JSON.stringify({ status: 'complete', summary: 'Parser implemented and all tests pass', evidence: ['npm test: 40 passed'],
    nextObjective: null, unexpected: true });
  const orchestrator = () => new Orchestrator(coordinator,
    { async run() {
      calls.worker += 1;
      throw new UntrustedWorkerReceiptError('Goal decision has unsupported fields: unexpected', {
        outcome: rawReceipt, providerUsage, workspacePath: root,
        ...(patch ? { patch: { path: patchFile, sha256, bytes: 10, changedFiles: 1, changedLines: 4, changedPaths: ['src/parser.ts'] } } : {}),
      });
    } },
    { async createVerifiedCheckpoint() { calls.checkpoint += 1; return 'checkpoint'; } },
    { async apply() { calls.apply += 1; } },
    { verifier: { async verify() { calls.verify += 1;
      return verifyPasses ? { passed: true, summary: 'ok', evidence: [], checks: [] }
        : { passed: false, summary: 'tests failed', evidence: [], checks: [{ command: 'npm test', exitCode: 1, passed: false }] }; } } });
  return { coordinator, goalId, calls, orchestrator };
}

test('after a rejected receipt the workspace change is verified and held for approval, with the claims unverified', async (t) => {
  const { coordinator, goalId, calls, orchestrator } = harness(t);
  const job = await orchestrator().runOnce(goalId);
  assert.deepEqual(calls, { worker: 1, verify: 1, checkpoint: 0, apply: 0 });
  const goal = coordinator.getGoal(goalId);
  assert.equal(goal.status, 'waiting_approval', 'held, not uncertain');
  assert.match(String(goal.question), /receipt was rejected/i);
  assert.match(String(goal.question), /apply_held_patch/);
  const note = coordinator.events(String(job.id)).find((event) => event.kind === 'receipt_invalid_held');
  const held = JSON.parse(JSON.parse(String(note.detail)).detail);
  assert.equal(held.verified, true);
  assert.equal(held.authoritativeWorkspaceModified, false);
  assert.match(held.receiptError, /unsupported fields: unexpected/);
  assert.deepEqual(held.workerClaims, { status: 'complete', summary: 'Parser implemented and all tests pass', evidence: ['npm test: 40 passed'], verified: false });

  coordinator.approveHeldPatch(goalId, {});
  await orchestrator().runOnce(goalId);
  assert.deepEqual(calls, { worker: 1, verify: 1, checkpoint: 1, apply: 1 }, 'applied with no second model run');
  const after = coordinator.getGoal(goalId);
  assert.equal(after.status, 'active', 'the goal continues: the claims still need checking');
  const decision = coordinator.latestGoalDecision(goalId);
  assert.equal(decision.status, 'continue');
  assert.ok(decision.evidence.some((line) => /Unverified worker claim: Parser implemented and all tests pass/.test(line)));
});

test('a rejected receipt with no workspace change, or a change that fails verification, still ends uncertain', async (t) => {
  const empty = harness(t, { patch: false });
  await empty.orchestrator().runOnce(empty.goalId);
  assert.equal(empty.coordinator.getGoal(empty.goalId).status, 'uncertain');

  const failing = harness(t, { verifyPasses: false });
  await failing.orchestrator().runOnce(failing.goalId);
  assert.equal(failing.coordinator.getGoal(failing.goalId).status, 'uncertain');
  assert.equal(failing.calls.apply, 0);
});
