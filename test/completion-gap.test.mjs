import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Coordinator } from '../src/coordinator.ts';
import { gapAccountedFor } from '../src/completion-gap.ts';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-completion-gap-'));
  let tick = Date.UTC(2026, 11, 3, 0, 0, 0);
  const coordinator = new Coordinator(join(root, 'coordinator.sqlite'), { now: () => new Date(tick += 1000) });
  t.after(() => { coordinator.close(); rmSync(root, { recursive: true, force: true }); });
  const goalId = String(coordinator.createGoal({ objective: 'Rebuild the order report', successCriteria: 'All order types reported',
    constraints: 'Stay in scope', idempotencyKey: `gap-${Math.random()}`, reserveCredits: 1 }).goal.id);
  coordinator.resume();
  const iterate = (decision) => {
    const job = coordinator.claim('worker', 600, goalId);
    return coordinator.finishGoalIteration(String(job.id), decision.summary, undefined, {
      evidence: ['evidence'], nextObjective: null, nextStreamObjective: null, question: null, remainingCriterion: null, ...decision });
  };
  return { coordinator, goalId, iterate };
}

const GAP = 'Draft, cancelled and back-ordered order types are still missing from the generated report';

test('a gap is accounted for when the completing decision names it as done or reclassified', () => {
  assert.equal(gapAccountedFor(GAP, { summary: 'All order types now reported', evidence: ['Draft, cancelled and back-ordered orders appear in the report; tests pass'] }), true);
  assert.equal(gapAccountedFor(GAP, { summary: 'Done', evidence: ['Back-ordered order types reclassified as out of scope: the owner removed them from the report on 3 December; draft and cancelled now included'] }), true);
  assert.equal(gapAccountedFor(GAP, { summary: 'Report looks good', evidence: ['unit tests pass'] }), false);
});

test('"complete" with an unaccounted earlier gap keeps the goal open with a completion check naming the gap', (t) => {
  const { coordinator, goalId, iterate } = setup(t);
  iterate({ status: 'continue', summary: 'Built the report for confirmed orders', nextObjective: 'Add the remaining order types', remainingCriterion: GAP });
  const goal = iterate({ status: 'complete', summary: 'Report rebuilt', evidence: ['unit tests pass'] });
  assert.equal(goal.status, 'active', 'the goal stays open');
  const queued = coordinator.getJob(String(goal.current_job_id));
  assert.match(String(queued.iteration_objective), /Completion check/);
  assert.ok(String(queued.iteration_objective).includes(GAP));
  const flagged = coordinator.goalEvents(goalId).find((event) => event.kind === 'completion_gap_unaccounted');
  assert.ok(flagged);
  assert.equal(JSON.parse(String(flagged.detail)).remainingCriterion, GAP);
});

test('a completion that accounts for the gap completes; a repeated unaccounted completion completes but stays flagged', (t) => {
  const accounted = setup(t);
  accounted.iterate({ status: 'continue', summary: 'Partial', nextObjective: 'Add the remaining order types', remainingCriterion: GAP });
  assert.equal(accounted.iterate({ status: 'complete', summary: 'Draft, cancelled and back-ordered order types are now in the generated report' }).status, 'completed');

  const repeated = setup(t);
  repeated.iterate({ status: 'continue', summary: 'Partial', nextObjective: 'Add the remaining order types', remainingCriterion: GAP });
  repeated.iterate({ status: 'complete', summary: 'Report rebuilt' });
  const goal = repeated.iterate({ status: 'complete', summary: 'Report rebuilt, checked again' });
  assert.equal(goal.status, 'completed', 'no endless loop: the second claim is accepted');
  const flags = repeated.coordinator.goalEvents(repeated.goalId).filter((event) => event.kind === 'completion_gap_unaccounted');
  assert.equal(flags.length, 2);
  assert.equal(JSON.parse(String(flags.at(-1).detail)).acceptedWithDiscrepancy, true);
});

test('the completion audit flags a goal completed with an unaccounted gap', async () => {
  const { completionGapCheck } = await import('../plugins/amadeus/scripts/completion-report.mjs');
  const flag = (extra) => ({ kind: 'completion_gap_unaccounted', detail: JSON.stringify({ jobId: 'j2', remainingCriterion: GAP, recordedByJobId: 'j1', ...extra }) });
  assert.equal(completionGapCheck([]).status, 'pass');
  assert.equal(completionGapCheck([flag({ acceptedWithDiscrepancy: false })]).status, 'pass');
  const failed = completionGapCheck([flag({ acceptedWithDiscrepancy: false }), flag({ acceptedWithDiscrepancy: true })]);
  assert.equal(failed.status, 'fail');
  assert.ok(failed.summary.includes(GAP));
});
