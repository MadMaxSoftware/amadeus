import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Coordinator, ensureRuntime, productionPaths } from '../plugins/amadeus/scripts/server-runtime.mjs';
import { waitForWorkUpdate, fitCompactBudget } from '../plugins/amadeus/scripts/tool-dispatch.mjs';

// A long task: 3,000 characters, sentence after sentence, so any repeat of it is easy to find.
const LONG_TASK = Array.from({ length: 60 }, (_, index) => `Requirement ${String(index).padStart(2, '0')}: keep the parser exact.`)
  .join(' ').padEnd(3000, '.').slice(0, 3000);
const occurrences = (text, part) => text.split(part).length - 1;

async function runningGoal(t, objective = LONG_TASK) {
  await ensureRuntime();
  const root = mkdtempSync(join(tmpdir(), 'amadeus-compact-budget-'));
  const database = join(root, 'coordinator.sqlite');
  const coordinator = new Coordinator(database);
  t.after(() => { coordinator.close(); rmSync(root, { recursive: true, force: true }); });
  const goalId = String(coordinator.createGoal({ objective, successCriteria: 'Tests pass', constraints: 'Stay in scope',
    idempotencyKey: `compact-budget-${Math.random()}`, reserveCredits: 1 }).goal.id);
  coordinator.resume();
  const job = coordinator.claim('worker', 600, goalId);
  const cursor = Number(coordinator.goalEvents(goalId).at(-1).sequence);
  const paths = { ...productionPaths, database, stateRoot: root, workerConfig: join(root, 'missing-worker-config.json') };
  return { coordinator, goalId, job, cursor, paths };
}

test('two compact waits with no change: the second is under 1 KB and never repeats the task text', async (t) => {
  assert.equal(LONG_TASK.length, 3000);
  const { goalId, cursor, paths } = await runningGoal(t);
  const first = await waitForWorkUpdate(goalId, cursor, 1, paths);
  assert.equal(first.compact, true);
  assert.equal(occurrences(JSON.stringify(first), LONG_TASK.slice(0, 60)), 0, 'the caller already has the task from delegate_work');
  const second = await waitForWorkUpdate(goalId, first.progressCursor, 1, paths);
  const text = JSON.stringify(second);
  assert.ok(text.length < 1024, `second compact update is ${text.length} characters`);
  assert.equal(occurrences(text, LONG_TASK.slice(0, 60)), 0);
  assert.equal(occurrences(text, 'Requirement 00'), 0);
});

test('a stage change in compact mode sends the goal text at most once, then markers', async (t) => {
  const { coordinator, goalId, job, cursor, paths } = await runningGoal(t);
  coordinator.recordAuditNote(String(job.id), 'route_selected', JSON.stringify({ schemaVersion: 1, provider: 'software', model: null }));
  const staged = await waitForWorkUpdate(goalId, cursor, 5, paths);
  const text = JSON.stringify(staged);
  assert.equal(occurrences(text, 'Requirement 00'), 0, 'task, whatRemains, routing.objective, remaining and liveProgress.remaining all left out');
  assert.equal(staged.task, undefined);
  assert.equal(staged.whatRemains, undefined);
  assert.equal(staged.liveProgress?.remaining, undefined);
  assert.equal(staged.routing?.objective, undefined);
  assert.equal(staged.remaining, 'same as task');
  assert.ok(text.length <= 2048, `within the compact budget (${text.length})`);

  // Paused, then asked twice with nothing changing in between: economics, usage and
  // workAllocation are sent once, then left out because they are unchanged.
  coordinator.pauseGoal(goalId);
  const paused = await waitForWorkUpdate(goalId, staged.progressCursor, 1, paths);
  assert.equal(occurrences(JSON.stringify(paused), 'Requirement 00'), 0);
  const again = await waitForWorkUpdate(goalId, paused.progressCursor, 1, paths);
  assert.equal(again.economics, undefined);
  assert.equal(again.usage, undefined);
  assert.equal(again.liveProgress?.workAllocation, undefined);
  assert.equal(again.remaining, 'same as task');
  assert.equal(again.omitted, undefined, 'left out because unchanged, not cut for size');
  // The full view still has everything.
  const full = await waitForWorkUpdate(goalId, cursor, 1, paths, { full: true });
  assert.equal(full.task, LONG_TASK);
});

test('when what remains changes, only the new text is sent, without the goal text inside it', async (t) => {
  const { coordinator, goalId, job, cursor, paths } = await runningGoal(t);
  coordinator.recordAuditNote(String(job.id), 'route_selected', JSON.stringify({ schemaVersion: 1, provider: 'software', model: null }));
  const before = await waitForWorkUpdate(goalId, cursor, 5, paths);
  coordinator.finishGoalIteration(String(job.id), 'step done', undefined, { status: 'continue', summary: 'Parser done; one criterion open.',
    evidence: ['tests'], nextObjective: `Close the unmet criterion: the CLI flag. Context: ${LONG_TASK}`, remainingCriterion: 'CLI flag', question: null });
  const after = await waitForWorkUpdate(goalId, before.progressCursor, 5, paths);
  assert.match(String(after.remaining), /^Close the unmet criterion: the CLI flag\./);
  assert.equal(occurrences(JSON.stringify(after), 'Requirement 00'), 0);
  assert.equal(after.remainingChanged, true);
});

test('an update over the size budget has its longest strings cut to their first line, with a pointer', () => {
  const long = `${'first line '.repeat(30)}\n${'second line '.repeat(200)}`;
  const fitted = fitCompactBudget({ compact: true, message: 'short', verifiedProgress: long, warning: long }, 2048);
  const text = JSON.stringify(fitted);
  assert.ok(text.length <= 2048, `fitted to ${text.length}`);
  assert.doesNotMatch(text, /second line/);
  assert.match(fitted.moreDetail, /work_status with includeTechnical:true/);
  assert.equal(fitted.message, 'short');
});
