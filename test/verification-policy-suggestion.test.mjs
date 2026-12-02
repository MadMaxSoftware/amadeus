import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { materializeWorkspace } from '../src/worker-isolation.ts';
import { captureWorkerPatch } from '../src/worker-patch.ts';
import { DeterministicVerifier } from '../src/deterministic-verifier.ts';
import { detectTestSetups, suggestVerifyPolicy, withShortTemp } from '../src/verification-checks.mjs';
import { NEEDS_WORKER_WORKSPACE } from './helpers/scratch.mjs';

const PYTEST_AVAILABLE = spawnSync('python', ['-m', 'pytest', '--version'], { encoding: 'utf8' }).status === 0;

function write(path, text) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

/** An authoritative project with the given files, and a worker workspace where README.md was edited. */
function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-suggest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const all = { 'README.md': 'before\n', ...files };
  for (const [path, text] of Object.entries(all)) write(join(project, ...path.split('/')), text);
  const manifest = join(root, 'manifest.json');
  write(manifest, JSON.stringify({ schemaVersion: 1, source: { projectRoot: project, baseRevision: 'test' },
    files: Object.keys(all).map((path) => {
      const bytes = readFileSync(join(project, ...path.split('/')));
      return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    }) }));
  const { workspace } = materializeWorkspace({ manifestPath: manifest, workspaceRoot: join(root, 'ws'), workspaceId: 'w1' });
  writeFileSync(join(workspace, 'README.md'), 'after\n');
  const artifactRoot = join(root, 'artifacts');
  const patch = captureWorkerPatch(workspace, ['.'], artifactRoot, 'w1');
  const config = join(root, 'worker-config.json');
  write(config, JSON.stringify({ executable: 'codex', model: null, reasoningEffort: 'low', windowsSandbox: 'mxc',
    permissionProfile: 'amadeus_task_worker', approvalPolicy: 'never', deniedSourceRoot: project, writableWorkspacePaths: ['.'] }));
  const verifier = (execute) => new DeterministicVerifier({ config, artifactRoot, runtimeHomeRoot: join(root, 'rt'), projectRoot: project }, execute);
  return { project, workspace, patch, verifier };
}

const context = { jobId: 'job', attempt: 1, objective: 'o', reservedCredits: 0, goalId: null, goalIteration: null,
  signal: new AbortController().signal, heartbeat() {} };
const ok = { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '' };

/** The command a stubbed Codex sandbox would run: everything after `--`, in the `-C` folder. */
function sandboxed(executable, args, cwd) {
  if (executable !== 'codex') return { executable, args, cwd };
  const split = args.indexOf('--');
  return { executable: args[split + 1], args: args.slice(split + 2), cwd: args[args.indexOf('-C') + 1] ?? cwd };
}

/** Runs pytest for real when it is installed; otherwise answers like pytest would for these fixtures. */
function runPytest(command, environment) {
  if (!PYTEST_AVAILABLE) {
    const failing = /assert False/.test(readFileSync(join(command.cwd, 'test_sample.py'), 'utf8'));
    return { ...ok, exitCode: failing ? 1 : 0 };
  }
  const run = spawnSync(command.executable, command.args, { cwd: command.cwd, encoding: 'utf8',
    env: { ...process.env, ...environment, PYTHONDONTWRITEBYTECODE: '1' } });
  return { exitCode: run.status, signal: run.signal, timedOut: false, stdout: run.stdout, stderr: run.stderr };
}

const TMP_TEST = 'def test_writes_temp(tmp_path):\n    (tmp_path / "x.txt").write_text("ok")\n    assert (tmp_path / "x.txt").read_text() == "ok"\n';

test('a policy pytest check gets a short fresh TMP and --basetemp, removed after the check', { skip: NEEDS_WORKER_WORKSPACE }, async (t) => {
  const { workspace, patch, verifier } = fixture(t, {
    'pyproject.toml': '[tool.pytest.ini_options]\naddopts = "-q"\n',
    'test_sample.py': TMP_TEST,
    '.amadeus/verify.json': JSON.stringify({ schemaVersion: 1, checks: ['pytest'] }),
  });
  const seen = [];
  const receipt = await verifier(async (executable, args, cwd, _timeout, _signal, environment) => {
    const command = sandboxed(executable, args, cwd);
    if (command.executable !== 'python') return ok;
    seen.push({ command, environment, existed: existsSync(environment.TMP) });
    return runPytest(command, environment);
  }).verify({ outcome: 'done', patch, workspacePath: workspace }, context);
  assert.equal(seen.length, 1);
  const [{ command, environment, existed }] = seen;
  assert.ok(existed, 'the temp folder exists while the check runs');
  assert.equal(environment.TEMP, environment.TMP);
  assert.equal(environment.TMPDIR, environment.TMP);
  const inside = relative(workspace, environment.TMP);
  assert.ok(!inside.startsWith('..') && inside.split(sep).length === 2, `temp folder sits directly in the workspace runtime folder: ${inside}`);
  assert.ok(inside.length <= 20, `temp folder adds few characters to the workspace path: ${inside}`);
  assert.ok(command.args.includes(`--basetemp=${join(environment.TMP, 'pt')}`), command.args.join(' '));
  assert.equal(existsSync(environment.TMP), false, 'the temp folder is removed after the check');
  assert.equal(receipt.passed, true, receipt.summary);
  assert.equal(receipt.projectTestsRan, true);
  assert.equal(receipt.suggestedPolicy, undefined, 'a declared policy gets no suggestion');
});

test('a policy that sets its own --basetemp keeps it; other checks get no temp folder', () => {
  const own = { tool: 'pytest', args: ['-m', 'pytest', '--basetemp=tmp/own'] };
  assert.deepEqual(withShortTemp(own, 'T').check.args, own.args);
  assert.deepEqual(withShortTemp(own, 'T').environment, { TMP: 'T', TEMP: 'T', TMPDIR: 'T' });
  const go = withShortTemp({ tool: 'go', args: ['test', './...'] }, 'T');
  assert.deepEqual(go.check.args, ['test', './...']);
  assert.equal(go.environment.TMPDIR, 'T');
  assert.deepEqual(withShortTemp({ tool: 'npm', args: ['run', 'test'] }, 'T').environment, {});
});

test('a suggested policy that fails before any edit is reported and never blocks the patch', { skip: NEEDS_WORKER_WORKSPACE }, async (t) => {
  const { project, workspace, patch, verifier } = fixture(t, {
    'pytest.ini': '[pytest]\n',
    'test_sample.py': 'def test_already_broken():\n    assert False\n',
  });
  const dryRuns = [];
  const receipt = await verifier(async (executable, args, cwd, _timeout, _signal, environment) => {
    const command = sandboxed(executable, args, cwd);
    if (command.executable !== 'python') return ok;
    dryRuns.push(readFileSync(join(command.cwd, 'README.md'), 'utf8'));
    return runPytest(command, environment);
  }).verify({ outcome: 'done', patch, workspacePath: workspace }, context);
  assert.deepEqual(dryRuns, ['before\n'], 'the dry run used an unchanged copy of the project');
  assert.equal(receipt.passed, true, 'the failing dry run does not block the patch');
  assert.equal(receipt.projectTestsRan, false);
  assert.deepEqual(receipt.checks.map((check) => check.kind), ['integrity'], 'the suggested check is not a gate');
  assert.equal(receipt.suggestedPolicy.dryRun.passed, false);
  assert.deepEqual(receipt.suggestedPolicy.files, [{ path: '.amadeus/verify.json', json: { schemaVersion: 1, checks: ['pytest'] } }]);
  assert.match(receipt.summary, /^Integrity check only/);
  assert.match(receipt.summary, /suggests \.amadeus\/verify\.json \{"schemaVersion":1,"checks":\["pytest"\]\}/);
  assert.match(receipt.summary, /failed a dry run on the unchanged project before any edit .*so it was not applied and does not block patches/);
  assert.equal(existsSync(join(project, '.amadeus', 'verify.json')), false, 'the policy is never written into the project');
  assert.equal(existsSync(join(workspace, '.amadeus-runtime', 'd')), false, 'the dry-run copy is removed');
});

test('a suggested policy that passes its dry run says declaring it would gate future patches', { skip: NEEDS_WORKER_WORKSPACE }, async (t) => {
  const { project, workspace, patch, verifier } = fixture(t, {
    'setup.cfg': '[tool:pytest]\n',
    'test_sample.py': TMP_TEST,
  });
  const receipt = await verifier(async (executable, args, cwd, _timeout, _signal, environment) => {
    const command = sandboxed(executable, args, cwd);
    return command.executable === 'python' ? runPytest(command, environment) : ok;
  }).verify({ outcome: 'done', patch, workspacePath: workspace }, context);
  assert.equal(receipt.passed, true);
  assert.equal(receipt.suggestedPolicy.dryRun.passed, true, JSON.stringify(receipt.suggestedPolicy));
  assert.match(receipt.summary, /passed a dry run on the unchanged project/);
  assert.equal(existsSync(join(project, '.amadeus', 'verify.json')), false);
});

test('test setups are detected for pytest, Go, .NET and npm, and a declared policy gets no suggestion', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-detect-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = (name, files) => {
    const dir = join(root, name);
    mkdirSync(dir);
    for (const [path, text] of Object.entries(files)) write(join(dir, ...path.split('/')), text);
    return dir;
  };
  const setups = (dir) => detectTestSetups(dir).map((item) => `${item.setup}:${item.evidence}`);
  assert.deepEqual(setups(project('ini', { 'pytest.ini': '[pytest]\n' })), ['pytest:pytest.ini']);
  assert.deepEqual(setups(project('pyproject', { 'pyproject.toml': '[project]\nname="x"\n\n[tool.pytest.ini_options]\n' })), ['pytest:pyproject.toml']);
  assert.deepEqual(setups(project('pyproject-plain', { 'pyproject.toml': '[project]\nname="x"\n' })), []);
  assert.deepEqual(setups(project('setupcfg', { 'setup.cfg': '[metadata]\n[tool:pytest]\n' })), ['pytest:setup.cfg']);
  assert.deepEqual(setups(project('tox', { 'tox.ini': '[tox]\n[pytest]\n' })), ['pytest:tox.ini']);
  assert.deepEqual(setups(project('go', { 'go.mod': 'module x\n' })), ['go:go.mod']);
  assert.deepEqual(setups(project('sln', { 'App.sln': '' })), ['dotnet:App.sln']);
  assert.deepEqual(setups(project('csproj', { 'src/App.Tests/App.Tests.csproj': '<Project />' })), ['dotnet:src/App.Tests/App.Tests.csproj']);
  assert.deepEqual(setups(project('npm', { 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }) })), ['npm:package.json']);
  assert.deepEqual(setups(project('npm-default', { 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) })), []);
  assert.deepEqual(setups(project('none', { 'README.md': 'x' })), []);

  const mixed = project('mixed', { 'go.mod': 'module x\n', 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
  assert.deepEqual(suggestVerifyPolicy(mixed).files, [
    { path: '.amadeus/verify.json', json: { schemaVersion: 1, checks: ['go'] } },
    { path: 'package.json', merge: { coordinator: { verify: ['test'] } } },
  ]);
  const declared = project('declared', { 'pytest.ini': '[pytest]\n', '.amadeus/verify.json': '{"schemaVersion":1,"checks":[]}' });
  assert.equal(suggestVerifyPolicy(declared), null);
  const npmDeclared = project('npm-declared', { 'package.json': JSON.stringify({ scripts: { test: 'x' }, coordinator: { verify: ['test'] } }) });
  assert.equal(suggestVerifyPolicy(npmDeclared), null);
});

test('preflight_goal shows the owner the suggested policy, or that one is declared', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-preflight-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { verificationPolicyView } = await import('../plugins/amadeus/scripts/tool-dispatch.mjs');
  const repository = join(import.meta.dirname, '..');
  write(join(root, 'py', 'tox.ini'), '[pytest]\n');
  const view = await verificationPolicyView(join(root, 'py'), repository);
  assert.equal(view.declared, false);
  assert.deepEqual(view.suggestion.files, [{ path: '.amadeus/verify.json', json: { schemaVersion: 1, checks: ['pytest'] } }]);
  assert.match(view.message, /dry-run on an unchanged copy/);
  write(join(root, 'py', '.amadeus', 'verify.json'), '{"schemaVersion":1,"checks":["pytest"]}');
  assert.deepEqual(await verificationPolicyView(join(root, 'py'), repository), { declared: true, suggestion: null });
  write(join(root, 'plain', 'README.md'), 'x');
  assert.match((await verificationPolicyView(join(root, 'plain'), repository)).message, /no runnable test setup was found/);
});
