import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Coordinator, ensureRuntime, productionPaths } from '../plugins/amadeus/scripts/server-runtime.mjs';
import { callTool, waitForWorkUpdate } from '../plugins/amadeus/scripts/tool-dispatch.mjs';

// A multi-line failure with a stack, as a failing worker step records it.
const STACK = [
  'Error: npm test failed with exit code 1',
  '    at runTests (worker/verify.js:41:11)',
  '    at async verifyStep (worker/verify.js:88:5)',
  '    at async main (worker/index.js:12:3)',
].join('\n');
const TURN_DONE = 'Cursor completed its implementation turn and is preparing the result.';

async function runningGoal(t) {
  await ensureRuntime();
  const root = mkdtempSync(join(tmpdir(), 'amadeus-overseer-cost-'));
  const database = join(root, 'coordinator.sqlite');
  const coordinator = new Coordinator(database);
  t.after(() => { coordinator.close(); rmSync(root, { recursive: true, force: true }); });
  const goalId = String(coordinator.createGoal({ objective: 'Improve the module', successCriteria: 'Tests pass',
    constraints: 'Stay in scope', idempotencyKey: 'overseer-cost', reserveCredits: 1 }).goal.id);
  coordinator.resume();
  const job = coordinator.claim('worker', 600, goalId);
  const cursor = Number(coordinator.goalEvents(goalId).at(-1).sequence);
  const paths = { ...productionPaths, database, stateRoot: root, workerConfig: join(root, 'missing-worker-config.json') };
  const note = (kind, detail) => coordinator.recordAuditNote(String(job.id), kind, JSON.stringify({ schemaVersion: 1, ...detail }));
  const progress = (summary) => note('worker_progress', { phase: 'reporting', status: 'completed', summary });
  const route = () => note('route_selected', { provider: 'software', model: null, reason: 'Routine fixture route' });
  const failedStep = () => note('route_step_completed', { step: 'verify', provider: 'software', model: null,
    financialBasis: 'no-model', passed: false, summary: STACK, reason: STACK });
  return { coordinator, goalId, job, cursor, paths, progress, route, failedStep };
}

test('work_status returns only the events after the cursor, collapsed, with stack text cut to its first line', async (t) => {
  const { goalId, cursor, paths, progress, route, failedStep } = await runningGoal(t);
  route();
  progress(TURN_DONE); progress(TURN_DONE); progress(TURN_DONE);
  failedStep(); failedStep();
  const status = await callTool('work_status', { goalId, afterCursor: cursor }, paths);
  assert.equal(status.routingHistory, undefined, 'routing history only with includeTechnical');
  assert.equal(status.stepRoutingHistory, undefined, 'step history only with includeTechnical');
  assert.equal(status.technicalDetails, undefined);
  assert.equal(typeof status.summary, 'string');
  assert.ok(!status.summary.includes('\n'), 'one-line state summary');
  assert.deepEqual(status.progressEvents.map((event) => [event.kind, event.count]),
    [['route_selected', 1], ['worker_progress', 3], ['route_step_completed', 2]]);
  assert.equal(status.progressEvents[1].summary, TURN_DONE);
  const failure = status.progressEvents[2];
  assert.ok(failure.summary.startsWith('Error: npm test failed with exit code 1'));
  assert.ok(!failure.summary.includes('\n'));
  assert.match(failure.summary, /goal event #\d+/, 'points at where the full text is');
  assert.match(failure.summary, /includeTechnical/);
  assert.ok(!JSON.stringify(status).includes('at runTests'), 'no stack frames in the default view');
  assert.ok(status.progressCursor > cursor);
  const again = await callTool('work_status', { goalId, afterCursor: status.progressCursor }, paths);
  assert.deepEqual(again.progressEvents, [], 'a caught-up cursor returns no events');

  const full = await callTool('work_status', { goalId, includeTechnical: true }, paths);
  assert.equal(full.routingHistory.length, 1);
  assert.equal(full.stepRoutingHistory.length, 2);
  assert.ok(full.technicalDetails);
  assert.ok(JSON.stringify(full).includes('at runTests'), 'full text is still available on request');
  assert.ok(JSON.stringify(full).length > JSON.stringify(status).length);
});

test('a compact wait collapses identical consecutive worker checkpoints into one counted entry', async (t) => {
  const { goalId, cursor, paths, progress } = await runningGoal(t);
  progress(TURN_DONE); progress(TURN_DONE); progress(TURN_DONE);
  progress('The test suite completed (exit 0).');
  const update = await waitForWorkUpdate(goalId, cursor, 1, paths);
  assert.equal(update.compact, true);
  assert.deepEqual(update.progressEvents.map((event) => [event.summary, event.count]),
    [[TURN_DONE, 3], ['The test suite completed (exit 0).', 1]]);
  assert.ok(update.progressEvents[0].sequence > cursor);
  assert.equal(typeof update.summary, 'string');
});

test('a stage-change wait returns a delta with trimmed errors by default and full history only on request', async (t) => {
  const { goalId, cursor, paths, route, failedStep } = await runningGoal(t);
  route();
  failedStep(); failedStep(); failedStep();
  const update = await waitForWorkUpdate(goalId, cursor, 5, paths);
  assert.equal(update.changed, true);
  assert.equal(update.routingHistory, undefined);
  assert.equal(update.stepRoutingHistory, undefined);
  assert.ok(update.progressEvents.every((event) => event.detail === undefined), 'no raw event rows');
  assert.deepEqual(update.progressEvents.map((event) => [event.kind, event.count]),
    [['route_selected', 1], ['route_step_completed', 3]]);
  assert.ok(!JSON.stringify(update).includes('at runTests'));
  assert.equal(typeof update.summary, 'string');
  const full = await waitForWorkUpdate(goalId, cursor, 5, paths, { includeTechnical: true });
  assert.equal(full.stepRoutingHistory.length, 3);
  assert.ok(JSON.stringify(full).includes('at runTests'));
});

test('retry_failed_goal returns a compact result with a cursor, a summary and a trimmed failure', async (t) => {
  const { coordinator, goalId, job, cursor, paths } = await runningGoal(t);
  coordinator.finish(String(job.id), 'failed', STACK);
  const retried = await callTool('retry_failed_goal', { goalId, reason: 'Fixture cause corrected', afterCursor: cursor }, paths);
  assert.equal(retried.status, 'paused', 'existing goal fields are kept');
  assert.equal(Number(retried.current_iteration), 2);
  assert.ok(Number.isInteger(retried.progressCursor) && retried.progressCursor > cursor);
  assert.equal(typeof retried.summary, 'string');
  const blocked = retried.progressEvents.find((event) => event.kind === 'blocked');
  assert.ok(blocked.summary.startsWith('Error: npm test failed with exit code 1'));
  assert.ok(!JSON.stringify(retried).includes('at runTests'));
  assert.equal(retried.routingHistory, undefined);
});
