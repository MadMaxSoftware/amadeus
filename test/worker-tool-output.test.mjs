import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { materializeWorkspace, verifyWorkspace } from '../src/worker-isolation.ts';
import { captureWorkerPatch } from '../src/worker-patch.ts';
import { pathsOutsideLimits, statedPathLimits } from '../src/goal-path-limits.ts';
import { Coordinator } from '../src/coordinator.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { NEEDS_WORKER_WORKSPACE } from './helpers/scratch.mjs';

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-tool-output-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'project');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'app.py'), 'VALUE = 1\n');
  const bytes = readFileSync(join(source, 'src', 'app.py'));
  const manifest = join(root, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, source: { projectRoot: source, baseRevision: 'test' },
    files: [{ path: 'src/app.py', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] }));
  const ws = materializeWorkspace({ manifestPath: manifest, workspaceRoot: join(root, 'ws'), workspaceId: 'w1' }).workspace;
  return { ws, artifacts: join(root, 'artifacts') };
}

/** A finished job: one real edit, one new test, plus what pytest and coverage leave behind. */
function finishedJob(ws) {
  writeFileSync(join(ws, 'src', 'app.py'), 'VALUE = 2\n');
  writeFileSync(join(ws, 'src', 'test_app.py'), 'def test_value():\n    assert True\n');
  // pytest --basetemp=<any name>: one folder per test, named after it with a counter.
  for (const name of ['test_value0', 'test_whole_run_reads_the_stock0', 'drawing0']) {
    mkdirSync(join(ws, 'pt', name, 'out'), { recursive: true });
    writeFileSync(join(ws, 'pt', name, 'out', 'report.json'), '{}\n');
  }
  mkdirSync(join(ws, '.pytest_cache', 'v'), { recursive: true });
  writeFileSync(join(ws, '.pytest_cache', 'v', 'lastfailed'), '{}\n');
  writeFileSync(join(ws, '.coverage'), 'data');
}

test('test-runner output is removed before the patch is captured, and only real changes are saved', { skip: NEEDS_WORKER_WORKSPACE }, (t) => {
  const { ws, artifacts } = workspace(t);
  finishedJob(ws);
  const patch = captureWorkerPatch(ws, ['.'], artifacts, 'w1');
  assert.deepEqual(patch.changedPaths, ['src/app.py', 'src/test_app.py']);
  assert.deepEqual(patch.removedToolOutput, ['.coverage', '.pytest_cache', 'pt']);
  const saved = readFileSync(patch.path, 'utf8');
  assert.doesNotMatch(saved, /pt\/|pytest_cache|\.coverage/);
  assert.equal(existsSync(join(ws, 'pt')), false);
});

test('a project folder that merely looks like test output is kept', { skip: NEEDS_WORKER_WORKSPACE }, (t) => {
  const { ws, artifacts } = workspace(t);
  // A real new folder: holds a file beside its test-named folder.
  mkdirSync(join(ws, 'fixtures', 'test_case1'), { recursive: true });
  writeFileSync(join(ws, 'fixtures', 'test_case1', 'input.txt'), 'x\n');
  writeFileSync(join(ws, 'fixtures', 'README.md'), 'cases\n');
  const patch = captureWorkerPatch(ws, ['.'], artifacts, 'w1');
  assert.deepEqual(patch.changedPaths, ['fixtures/README.md', 'fixtures/test_case1/input.txt']);
  assert.equal(patch.removedToolOutput, undefined);
});

test('output an earlier capture already marked for adding is removed too', { skip: NEEDS_WORKER_WORKSPACE }, (t) => {
  const { ws, artifacts } = workspace(t);
  finishedJob(ws);
  // The old capture kept everything: it marks new files intent-to-add.
  const first = captureWorkerPatch(ws, ['.'], artifacts, 'w1-old');
  finishedJob(ws);
  const second = captureWorkerPatch(ws, ['.'], artifacts, 'w1');
  assert.deepEqual(second.changedPaths, ['src/app.py', 'src/test_app.py']);
  assert.equal(first.sha256, second.sha256);
});

test('the finished-job check passes for exactly the captured patch, and fails for anything more', { skip: NEEDS_WORKER_WORKSPACE }, (t) => {
  const { ws, artifacts } = workspace(t);
  finishedJob(ws);
  const patch = captureWorkerPatch(ws, ['.'], artifacts, 'w1');
  assert.throws(() => verifyWorkspace(ws), /not clean/);
  assert.doesNotThrow(() => verifyWorkspace(ws, { expectedWorkingDiffSha256: patch.sha256 }));
  assert.throws(() => verifyWorkspace(ws, { expectedWorkingDiffSha256: 'F'.repeat(64) }), /not clean/);
  writeFileSync(join(ws, 'stray.txt'), 'later\n');
  assert.throws(() => verifyWorkspace(ws, { expectedWorkingDiffSha256: patch.sha256 }), /not clean/);
});

test('a goal\'s stated path limits are read from its constraints in plain words', () => {
  assert.deepEqual(statedPathLimits('Only files under docs/rebuild/ and their tests. No Fusion jobs.'), ['docs/rebuild']);
  assert.deepEqual(statedPathLimits('Change only files in src/ and test/; leave docs alone.'), ['src', 'test']);
  assert.equal(statedPathLimits('Stay in scope. No secrets in files.'), null);
  assert.equal(statedPathLimits('Do not touch docs/private/.'), null);
  assert.equal(statedPathLimits('Only use https://example.com/docs/ for reference.'), null);
  assert.deepEqual(pathsOutsideLimits(['docs/rebuild/a.py', 'docs/project-state/order-check/x.md', 'docs/rebuilder.md'], ['docs/rebuild']),
    ['docs/project-state/order-check/x.md', 'docs/rebuilder.md']);
  assert.deepEqual(pathsOutsideLimits(['anything.txt'], null), []);
});

test('a patch with files outside the goal\'s limits is flagged and held before verification or apply', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-goal-limits-'));
  const coordinator = new Coordinator(join(root, 'coordinator.sqlite'));
  t.after(() => { coordinator.close(); rmSync(root, { recursive: true, force: true }); });
  const goalId = String(coordinator.createGoal({ objective: 'Finish the rows', successCriteria: 'Tests pass',
    constraints: 'Only files under docs/rebuild/ and their tests. No secrets in files.', idempotencyKey: 'limits', reserveCredits: 1 }).goal.id);
  coordinator.resume();
  const calls = { checkpoint: 0, apply: 0, verify: 0 };
  const providerUsage = { provider: 'fake', model: null, sessionId: 'session', requestId: null, durationMs: null, durationApiMs: null,
    tokenUsageAvailable: false, inputTokens: null, cachedInputTokens: null, cacheWriteInputTokens: null, outputTokens: null, actualProviderCredits: null };
  const patch = { path: join(root, 'p.patch'), sha256: 'a'.repeat(64), bytes: 10, changedFiles: 2, changedLines: 4,
    changedPaths: ['docs/rebuild/engine/rule.py', 'docs/project-state/order-check/report.md'] };
  const worker = { async run() { return { outcome: 'changed files', providerUsage, patch,
    goalDecision: { status: 'complete', summary: 'done', evidence: ['tests'], nextObjective: null, question: null } }; } };
  const verifier = { async verify() { calls.verify += 1; return { passed: true, summary: 'ok', evidence: [], checks: [] }; } };
  const job = await new Orchestrator(coordinator, worker,
    { async createVerifiedCheckpoint() { calls.checkpoint += 1; return 'checkpoint'; } },
    { async apply() { calls.apply += 1; } }, { verifier }).runOnce(goalId);
  assert.deepEqual(calls, { checkpoint: 0, apply: 0, verify: 0 });
  assert.match(String(job.outcome), /outside the goal's stated limits \(docs\/rebuild\): docs\/project-state\/order-check\/report\.md/);
  assert.equal(coordinator.patchReceipts(String(job.id)).records.length, 0);
  // The recovery starts from the held change, so only the stray file needs undoing.
  assert.deepEqual(coordinator.recoverySeedPatch(goalId, 2), { path: patch.path, sha256: patch.sha256.toUpperCase() });
});
