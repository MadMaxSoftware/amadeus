import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeRun, lastRun } from '../plugins/amadeus/scripts/background-run.mjs';
import { Coordinator, ensureRuntime, productionPaths } from '../plugins/amadeus/scripts/server-runtime.mjs';
import { callTool } from '../plugins/amadeus/scripts/tool-dispatch.mjs';

// Background runs start detached host processes, which the worker sandbox does not allow.
const NEEDS_HOST = process.env.AMADEUS_WORKER === '1' && 'starts detached background host processes; this test runs on the host';

async function until(condition, message, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * A coordinator state root with a stub supervisor in place of real workers. The stub records
 * each goal it is started for; a goal with a hold file waits for its release file, then
 * changes a project file the way an applied patch would, so a goal queued behind it finds
 * the project changed since its own package was prepared.
 */
async function harness(t) {
  await ensureRuntime();
  const root = mkdtempSync(join(tmpdir(), 'amadeus-queue-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'README.md'), 'first\n');
  const supervisor = join(root, 'stub-supervisor.mjs');
  writeFileSync(supervisor, `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const goalId = args[args.indexOf("--goal-id") + 1];
const root = ${JSON.stringify(root)};
writeFileSync(join(root, goalId + ".started"), new Date().toISOString());
if (existsSync(join(root, goalId + ".hold"))) {
  while (!existsSync(join(root, goalId + ".release"))) await new Promise((resolve) => setTimeout(resolve, 25));
  writeFileSync(join(root, "project", "README.md"), "changed by the first goal\\n");
}
console.log(JSON.stringify({ stub: true, goalId }));
`);
  const database = join(root, 'coordinator.sqlite');
  const coordinator = new Coordinator(database);
  coordinator.configureSpendingLimit(100);
  coordinator.configureCreditLimits({ perJob: 5, daily: 20, weekly: 50 });
  coordinator.close();
  const templates = join(import.meta.dirname, '..', 'plugins', 'amadeus', 'runtime', 'config-templates');
  for (const name of ['operations-review.json', 'worker-config.json', 'cursor-worker-config.json']) {
    writeFileSync(join(root, name), readFileSync(join(templates, name)));
  }
  const paths = { ...productionPaths, database, stateRoot: root, supervisor,
    operations: join(root, 'operations-review.json'), workerConfig: join(root, 'worker-config.json'),
    cursorWorkerConfig: join(root, 'cursor-worker-config.json'), packagesRoot: join(root, 'goal-packages') };
  const delegate = async (task) => String((await callTool('delegate_work', { task, doneWhen: 'Stub finished',
    boundaries: 'No model calls', idempotencyKey: task, projectRoot: project }, paths)).workId);
  return { root, paths, database, delegate };
}

test('a goal queued behind a running goal starts by itself when that goal finishes', { skip: NEEDS_HOST, timeout: 120_000 }, async (t) => {
  const { root, paths, database, delegate } = await harness(t);
  const first = await delegate('First goal');
  const second = await delegate('Second goal');
  writeFileSync(join(root, `${first}.hold`), '');

  const started = await callTool('start_work', { goalId: first }, paths);
  assert.equal(started.started, true, JSON.stringify(started));
  await until(() => existsSync(join(root, `${first}.started`)), 'the first goal reaches its worker');

  const queued = await callTool('start_work', { goalId: second }, paths);
  assert.equal(queued.queued, true, JSON.stringify(queued));
  assert.equal(queued.state, 'queued');
  assert.match(queued.message, /start automatically/);
  assert.equal(existsSync(join(root, `${second}.started`)), false, 'the second goal waits for the first');

  writeFileSync(join(root, `${first}.release`), '');
  await until(() => existsSync(join(root, `${second}.started`)) || lastRun(database, second)?.state === 'refused',
    'the second goal is dispatched after the first finishes');
  assert.equal(lastRun(database, second)?.result?.ready, undefined,
    `the queued goal was refused instead of started: ${JSON.stringify(lastRun(database, second)?.result?.blockers)}`);
  assert.ok(existsSync(join(root, `${second}.started`)), 'the second goal reached its worker without another start_work');
  await until(() => !activeRun(database), 'both background runs finish');
  assert.equal(lastRun(database, second)?.state, 'finished');
  const pending = join(root, 'pending-goal-runs');
  assert.deepEqual(existsSync(pending) ? readdirSync(pending) : [], [], 'nothing is left in the queue');
});

test('a queued goal still starts when the run ahead ended without starting it, and says so when it cannot', { skip: NEEDS_HOST, timeout: 120_000 }, async (t) => {
  const { root, paths, database, delegate } = await harness(t);
  const ahead = await delegate('Goal ahead');
  const queuedGoal = await delegate('Queued goal');
  // A run of the goal ahead, held by a host this test controls through its state file.
  const runDirectory = join(root, 'goal-runs', 'run-ahead');
  mkdirSync(runDirectory, { recursive: true });
  const lock = join(root, 'active-goal-runs', 'run-ahead');
  mkdirSync(lock, { recursive: true });
  const request = { runId: 'run-ahead', directory: runDirectory, lock, args: { goalId: ahead, projectRoot: join(root, 'project') } };
  writeFileSync(join(lock, 'request.json'), JSON.stringify(request));
  const setState = (state, pid) => writeFileSync(join(runDirectory, 'state.json'), JSON.stringify({ state, pid }));
  setState('running', process.pid);

  const queued = await callTool('start_work', { goalId: queuedGoal }, paths);
  assert.equal(queued.queued, true, JSON.stringify(queued));
  assert.equal(queued.waitingForGoalId, ahead);
  assert.match(queued.message, new RegExp(`start automatically after the current worker \\(goal ${ahead}\\) finishes; no further start_work is needed`));

  const exited = spawnSync(process.execPath, ['-e', '']).pid;
  setState('running', exited);
  const stuck = await callTool('work_status', { goalId: queuedGoal }, paths);
  assert.equal(stuck.state, 'queued');
  assert.equal(stuck.startsAutomatically, false);
  assert.match(stuck.message, /cannot start by itself/);
  assert.match(stuck.message, /call start_work for this goal/);
  assert.equal(existsSync(join(root, `${queuedGoal}.started`)), false);

  // The host ahead finished its run but exited before starting the queue.
  setState('finished', exited);
  await callTool('work_status', { goalId: queuedGoal }, paths);
  await until(() => existsSync(join(root, `${queuedGoal}.started`)), 'a status read starts the queued goal');
  await until(() => lastRun(database, queuedGoal)?.state === 'finished', 'the queued goal run finishes');
});
