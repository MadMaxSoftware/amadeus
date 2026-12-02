import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { nearMissLimit, pathLimitsView, pathsOutsideLimits, statedPathLimits } from '../src/goal-path-limits.ts';
import { classifyFailure } from '../src/failure-classes.ts';
import { Coordinator } from '../src/coordinator.ts';
import { Orchestrator } from '../src/orchestrator.ts';

test('a path at the end of a sentence loses the full stop', () => {
  assert.deepEqual(statedPathLimits('The worker may write only the single new file docs/x/report.md.'), ['docs/x/report.md']);
  assert.deepEqual(statedPathLimits('Write only docs/x/report.md! Nothing else?'), ['docs/x/report.md']);
  assert.deepEqual(statedPathLimits('Only files under docs/rebuild/ and their tests.'), ['docs/rebuild']);
});

test('a path whose punctuation is really part of its name is kept when that file exists', () => {
  const exists = (path) => path === 'docs/odd.';
  assert.deepEqual(statedPathLimits('Only change docs/odd.', { exists }), ['docs/odd.']);
  assert.deepEqual(statedPathLimits('Only change docs/x/report.md.', { exists }), ['docs/x/report.md']);
});

test('paths in brackets, quotes, backticks and lists are all read', () => {
  assert.deepEqual(statedPathLimits('Only change the files (docs/a.md) and [src/b.ts].'), ['docs/a.md', 'src/b.ts']);
  assert.deepEqual(statedPathLimits('Only edit docs/a.md, docs/b.md and `src/c.ts`; nothing else.'), ['docs/a.md', 'docs/b.md', 'src/c.ts']);
  assert.deepEqual(statedPathLimits('Only write "docs/q.md" or \'docs/r.md\'.'), ['docs/q.md', 'docs/r.md']);
  assert.deepEqual(statedPathLimits('Only write docs/a.md,docs/b.md.'), ['docs/a.md', 'docs/b.md']);
  assert.deepEqual(statedPathLimits('Only the file docs\\x\\report.md.'), ['docs/x/report.md']);
});

test('real dotted names stay intact, and prose that is not a path is ignored', () => {
  assert.deepEqual(statedPathLimits('Only change .gitignore and v1.2/notes.md.'), ['.gitignore', 'v1.2/notes.md']);
  assert.deepEqual(statedPathLimits('Only edit the file README.md.'), ['README.md']);
  assert.equal(statedPathLimits('Only make small changes, e.g. renames, in 1.2 seconds, etc.'), null);
  assert.equal(statedPathLimits('Only read https://example.com/docs/a.md for reference.'), null);
  assert.equal(statedPathLimits('Do not touch secrets.'), null);
});

test('a held path that differs from a limit only by punctuation, case or separator is a likely parsing error', () => {
  assert.deepEqual(nearMissLimit('docs/x/report.md', ['docs/x/report.md.']), { limit: 'docs/x/report.md.', kind: 'trailing punctuation' });
  assert.deepEqual(nearMissLimit('docs/x/report.md', ['docs\\x\\report.md']), { limit: 'docs\\x\\report.md', kind: 'path separator' });
  assert.deepEqual(nearMissLimit('Docs/X/Report.md', ['docs/x/report.md'], { caseInsensitive: true }), { limit: 'docs/x/report.md', kind: 'letter case' });
  assert.equal(nearMissLimit('Docs/X/Report.md', ['docs/x/report.md'], { caseInsensitive: false }), null);
  assert.equal(nearMissLimit('docs/other.md', ['docs/x']), null);
  // On a case-sensitive file system a case difference is a different file.
  assert.deepEqual(pathsOutsideLimits(['Docs/a.md'], ['docs'], { caseInsensitive: false }), ['Docs/a.md']);
  assert.deepEqual(pathsOutsideLimits(['Docs/a.md'], ['docs'], { caseInsensitive: true }), []);
});

test('explicit writable paths win over prose, and prose limits are shown back before work runs', () => {
  const prose = 'You may write only the single new file docs/x/report.md.';
  assert.deepEqual(pathLimitsView({ constraintsText: prose, writableWorkspacePaths: ['docs/y'] }),
    { source: 'explicit', paths: ['docs/y'], message: 'Workers may change only: docs/y (from writableWorkspacePaths).' });
  const fromProse = pathLimitsView({ constraintsText: prose });
  assert.equal(fromProse.source, 'boundaries');
  assert.deepEqual(fromProse.paths, ['docs/x/report.md']);
  assert.match(fromProse.message, /read these write limits from the goal's boundaries: docs\/x\/report\.md\. If that is wrong/);
  assert.equal(pathLimitsView({ constraintsText: prose, writableWorkspacePaths: ['.'] }).source, 'boundaries');
  assert.equal(pathLimitsView({ constraintsText: 'Keep it tidy.' }).source, 'none');
});

test('a scope hold is a scope mismatch, not a model failure', () => {
  assert.equal(classifyFailure({ text: 'Verified patch held for approval: 1 changed file is outside the goal\'s stated limits' }).failureClass, 'scope-mismatch');
});

const providerUsage = { provider: 'fake', model: null, sessionId: 'session', requestId: null, durationMs: null, durationApiMs: null,
  tokenUsageAvailable: false, inputTokens: null, cachedInputTokens: null, cacheWriteInputTokens: null, outputTokens: null, actualProviderCredits: null };

function goal(t, constraints) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-scope-'));
  const coordinator = new Coordinator(join(root, 'coordinator.sqlite'));
  t.after(() => { coordinator.close(); rmSync(root, { recursive: true, force: true }); });
  const goalId = String(coordinator.createGoal({ objective: 'Write the report', successCriteria: 'Report exists',
    constraints, idempotencyKey: `scope-${Math.random()}`, reserveCredits: 1 }).goal.id);
  coordinator.resume();
  const patchFile = join(root, 'p.patch');
  writeFileSync(patchFile, 'diff --git a/docs/x/report.md b/docs/x/report.md\n');
  const patchSha = createHash('sha256').update(readFileSync(patchFile)).digest('hex');
  const calls = { worker: 0, checkpoint: 0, apply: 0, verify: 0 };
  const orchestrator = (changedPaths, options = {}) => new Orchestrator(coordinator,
    { async run() { calls.worker += 1; return { outcome: 'wrote the report', providerUsage,
      patch: { path: patchFile, sha256: patchSha, bytes: 10, changedFiles: changedPaths.length, changedLines: 4, changedPaths },
      goalDecision: { status: 'complete', summary: 'Report written', evidence: ['report'], nextObjective: null, question: null } }; } },
    { async createVerifiedCheckpoint() { calls.checkpoint += 1; return 'checkpoint'; } },
    { async apply() { calls.apply += 1; } },
    { verifier: { async verify() { calls.verify += 1; return { passed: true, summary: 'ok', evidence: [], checks: [] }; } }, ...options });
  return { coordinator, goalId, calls, orchestrator, database: join(root, 'coordinator.sqlite') };
}

test('the exact file named at the end of a sentence is applied, not held', async (t) => {
  const { coordinator, goalId, calls, orchestrator } = goal(t, 'You may write only the single new file docs/x/report.md.');
  await orchestrator(['docs/x/report.md']).runOnce(goalId);
  assert.equal(calls.apply, 1);
  assert.equal(coordinator.getGoal(goalId).status, 'completed');
});

test('an out-of-limits patch is verified, kept and held for one approval; no second model run', async (t) => {
  const { coordinator, goalId, calls, orchestrator } = goal(t, 'You may write only the single new file docs/x/report.md.');
  const job = await orchestrator(['docs/x/report.md', 'docs/y/notes.md']).runOnce(goalId);
  assert.deepEqual(calls, { worker: 1, checkpoint: 0, apply: 0, verify: 1 });
  const held = coordinator.getGoal(goalId);
  assert.equal(held.status, 'waiting_approval');
  assert.equal(held.current_job_id, null, 'no new iteration was queued');
  assert.equal(String(held.question).split('\n').length, 1, 'one line');
  assert.match(String(held.question), /docs\/y\/notes\.md is outside the stated limit docs\/x\/report\.md/);
  assert.match(String(held.question), /apply_held_patch/);
  const classified = coordinator.events(String(job.id)).find((event) => event.kind === 'failure_classified');
  assert.equal(JSON.parse(JSON.parse(String(classified.detail)).detail).failureClass, 'scope-mismatch');
  assert.equal(coordinator.progressGuard(goalId).consecutiveFailures, 0);

  // One action: widen the limit to this path and apply the verified patch, with no model run.
  coordinator.approveHeldPatch(goalId, { widenLimits: true });
  assert.equal(coordinator.getGoal(goalId).status, 'active');
  await orchestrator(['docs/x/report.md', 'docs/y/notes.md']).runOnce(goalId);
  assert.deepEqual(calls, { worker: 1, checkpoint: 1, apply: 1, verify: 1 });
  assert.equal(coordinator.getGoal(goalId).status, 'completed');
  assert.deepEqual(coordinator.goalPathLimits(goalId), ['docs/x/report.md', 'docs/y/notes.md']);
});

test('approve-and-apply without widening applies the held patch once, and refuses when nothing is held', async (t) => {
  const { coordinator, goalId, calls, orchestrator } = goal(t, 'Only change docs/x/report.md.');
  await orchestrator(['docs/z.md']).runOnce(goalId);
  coordinator.approveHeldPatch(goalId, {});
  await orchestrator(['docs/z.md']).runOnce(goalId);
  assert.equal(calls.worker, 1);
  assert.equal(calls.apply, 1);
  assert.deepEqual(coordinator.goalPathLimits(goalId), ['docs/x/report.md']);
  assert.throws(() => coordinator.approveHeldPatch(goalId, {}), /no held patch/i);
});

test('a near-miss hold says it is likely a parsing error', async (t) => {
  const { coordinator, goalId, orchestrator } = goal(t, 'Only change docs/x/report.md.');
  await orchestrator(['Docs/X/Report.md'], { caseInsensitiveFileSystem: false }).runOnce(goalId);
  assert.match(String(coordinator.getGoal(goalId).question), /likely a parsing error \(letter case\)/);
});

test('explicit writable paths replace the prose limits in the gate', async (t) => {
  const { coordinator, goalId, calls, orchestrator } = goal(t, 'Only change docs/x/report.md.');
  await orchestrator(['docs/y/notes.md'], { explicitWritablePaths: ['docs/y'] }).runOnce(goalId);
  assert.equal(calls.apply, 1);
  assert.equal(coordinator.getGoal(goalId).status, 'completed');
});

test('delegate_work and start_work show the parsed limits; apply_held_patch approves the kept patch in one call', async (t) => {
  const { ensureRuntime, productionPaths } = await import('../plugins/amadeus/scripts/server-runtime.mjs');
  const { callTool, goalPathLimitsView } = await import('../plugins/amadeus/scripts/tool-dispatch.mjs');
  await ensureRuntime();
  const { coordinator, goalId, orchestrator, database } = goal(t, 'You may write only the single new file docs/x/report.md.');
  const paths = { ...productionPaths, database };
  const shown = await goalPathLimitsView(paths, goalId, null);
  assert.deepEqual(shown.paths, ['docs/x/report.md']);
  assert.equal((await goalPathLimitsView(paths, goalId, ['docs/y'])).source, 'explicit');
  await assert.rejects(callTool('apply_held_patch', { goalId }, paths), /No held patch/);
  await orchestrator(['docs/y/notes.md']).runOnce(goalId);
  const approved = await callTool('apply_held_patch', { goalId, widenLimits: true }, { ...paths, workerConfig: join(paths.database, '..', 'none.json') });
  assert.equal(approved.approved, true);
  assert.equal(approved.widenedLimits, true);
  assert.deepEqual(approved.pathLimits.paths, ['docs/x/report.md']);
  assert.deepEqual(coordinator.goalPathLimits(goalId), ['docs/x/report.md', 'docs/y/notes.md']);
  assert.equal(coordinator.getJob(String(coordinator.getGoal(goalId).current_job_id)).status, 'queued');
});
