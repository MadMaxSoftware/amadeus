import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadWorkerConfig, refreshRuntimePaths } from '../src/runtime-paths.ts';
import { checkProviderSignIn } from '../src/provider-sign-in.ts';
import { workerProvider } from '../src/worker-providers.ts';
import { classifyFailure } from '../src/failure-classes.ts';

/** Two Amadeus installs side by side: an older one (removed or kept) and the running one. */
function installs(t, { keepOld = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-runtime-paths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const running = join(root, 'cache', 'amadeus', '9.9.9', 'runtime', 'src');
  const old = join(root, 'cache', 'amadeus', '9.9.1', 'runtime', 'src');
  mkdirSync(running, { recursive: true });
  for (const name of ['claude-project-scope-acceptance.mjs', 'isolation-security-state.ps1', 'claude-windows-userinfo-shim.cjs', 'claude-path-verifier-shim.cjs']) {
    writeFileSync(join(running, name), '// running\n');
    if (keepOld) { mkdirSync(old, { recursive: true }); writeFileSync(join(old, name), '// old\n'); }
  }
  const project = join(root, 'project');
  mkdirSync(project);
  return { root, running, old, project };
}

test('paths into a removed Amadeus install are migrated to the running runtime on load', (t) => {
  const { root, running, old, project } = installs(t);
  const stale = {
    executable: join(project, 'tool.exe'),
    isolationAcceptanceHarness: join(old, 'claude-project-scope-acceptance.mjs'),
    isolationSecurityStateProbe: join(old, 'isolation-security-state.ps1'),
    userInfoShim: join(old, 'claude-windows-userinfo-shim.cjs'),
    pathVerifierShim: join(old, 'claude-path-verifier-shim.cjs'),
  };
  const { config, changes } = refreshRuntimePaths(stale, { runtimeDir: running });
  assert.equal(config.isolationAcceptanceHarness, join(running, 'claude-project-scope-acceptance.mjs'));
  assert.equal(config.isolationSecurityStateProbe, join(running, 'isolation-security-state.ps1'));
  assert.equal(config.userInfoShim, join(running, 'claude-windows-userinfo-shim.cjs'));
  assert.equal(config.pathVerifierShim, join(running, 'claude-path-verifier-shim.cjs'));
  assert.equal(config.executable, stale.executable, 'paths outside an Amadeus runtime are left alone');
  assert.equal(changes.length, 4);
  assert.ok(changes.every((change) => change.reason === 'missing'));

  // The persisted file is healed so every later reader sees the running runtime.
  const file = join(root, 'claude-worker-config.json');
  writeFileSync(file, JSON.stringify(stale));
  const loaded = loadWorkerConfig(file, { runtimeDir: running });
  assert.equal(loaded.changes.length, 4);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).isolationSecurityStateProbe, join(running, 'isolation-security-state.ps1'));
});

test('paths into another, still present Amadeus version are migrated too; current and unrelated paths are kept', (t) => {
  const { running, old } = installs(t, { keepOld: true });
  const { config, changes } = refreshRuntimePaths({
    isolationAcceptanceHarness: join(old, 'claude-project-scope-acceptance.mjs'),
    isolationSecurityStateProbe: join(running, 'isolation-security-state.ps1'),
  }, { runtimeDir: running });
  assert.equal(config.isolationAcceptanceHarness, join(running, 'claude-project-scope-acceptance.mjs'));
  assert.equal(config.isolationSecurityStateProbe, join(running, 'isolation-security-state.ps1'));
  assert.deepEqual(changes.map((change) => change.reason), ['another Amadeus install']);
});

test('a missing install path with no counterpart is dropped so the runtime derives it, and is classed as config', (t) => {
  const { running, old } = installs(t);
  const { config, changes } = refreshRuntimePaths({ isolationAcceptanceHarness: join(old, 'retired-harness.mjs') }, { runtimeDir: running });
  assert.equal(config.isolationAcceptanceHarness, null);
  assert.equal(changes[0].reason, 'missing');
  assert.equal(classifyFailure({ text: 'dispatch requires an existing absolute isolation security-state probe' }).failureClass, 'environment-config');
});

const claude = workerProvider('claude-subscription-signin');
function runner(responses) {
  const calls = [];
  return { calls, run: (executable, args) => { calls.push(args.join(' ')); return responses.shift() ?? { status: 1, stdout: '' }; } };
}

test('preflight reports a signed-in provider through its own status command, without credentials', () => {
  const { calls, run } = runner([{ status: 0, stdout: JSON.stringify({ loggedIn: true, email: 'someone@example.invalid' }) }]);
  const result = checkProviderSignIn(claude, { executable: 'claude', recentAuthFailure: false, run });
  assert.equal(result.state, 'signed-in');
  assert.deepEqual(calls, ['auth status --json']);
  assert.ok(!JSON.stringify(result).includes('example.invalid'), 'account details never leave the status call');
  assert.equal(result.modelInvoked, false);
});

test('after a sign-in failure, preflight lets the provider refresh its own sign-in and reports it', () => {
  const { calls, run } = runner([
    { status: 0, stdout: JSON.stringify({ loggedIn: false }) },
    { status: 0, stdout: JSON.stringify({ loggedIn: true }) },
  ]);
  const result = checkProviderSignIn(claude, { executable: 'claude', recentAuthFailure: true, run });
  assert.equal(result.state, 'refreshed');
  assert.equal(calls.length, 2);
  assert.equal(result.question, null);
});

test('only when refresh fails does preflight report an auth failure with one plain question', () => {
  const { run } = runner([{ status: 1, stdout: '' }, { status: 1, stdout: '' }]);
  const result = checkProviderSignIn(claude, { executable: 'claude', recentAuthFailure: true, run });
  assert.equal(result.state, 'signed-out');
  assert.equal(result.failureClass, 'auth-sign-in');
  assert.match(result.question, /^Claude is not signed in for Amadeus\. Please run "claude auth login"/);
  const unknown = checkProviderSignIn(workerProvider('grok-subscription-signin'), { executable: 'grok', recentAuthFailure: false, run: () => assert.fail('no call') });
  assert.equal(unknown.state, 'unknown');
  assert.equal(checkProviderSignIn(claude, { executable: null, recentAuthFailure: false, run: () => assert.fail('no call') }).state, 'not-installed');
});

test('the status call never receives paid-API variables', () => {
  let seen;
  const result = checkProviderSignIn(claude, { executable: 'claude', recentAuthFailure: false,
    environment: { PATH: 'x', ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' },
    run: (executable, args, env) => { seen = env; return { status: 0, stdout: '{"loggedIn":true}' }; } });
  assert.equal(result.state, 'signed-in');
  assert.equal(seen.ANTHROPIC_API_KEY, undefined);
  assert.equal(seen.OPENAI_API_KEY, undefined);
  assert.equal(seen.PATH, 'x');
  assert.ok(existsSync(tmpdir()));
});

test('preflight_goal shows stale config paths (without changing files) and each provider\'s sign-in', async (t) => {
  const { routePreflight } = await import('../src/route-preflight.ts');
  const { root, running, old } = installs(t);
  const file = join(root, 'claude-worker-config.json');
  const saved = JSON.stringify({ isolationSecurityStateProbe: join(old, 'isolation-security-state.ps1') });
  writeFileSync(file, saved);
  const result = routePreflight({
    configs: [{ name: 'claude worker config', path: file }, { name: 'missing config', path: join(root, 'none.json') }],
    runtimeDir: running,
    recentAuthFailures: ['claude-subscription-signin'],
    executables: { 'codex-chatgpt-signin': 'codex', 'claude-subscription-signin': 'claude', 'grok-subscription-signin': null },
    checkSignIn: (provider, input) => ({ provider: provider.id, modelInvoked: false, failureClass: input.recentAuthFailure ? 'auth-sign-in' : null,
      state: input.recentAuthFailure ? 'signed-out' : input.executable ? 'signed-in' : 'not-installed',
      detail: 'stub', question: input.recentAuthFailure ? `${provider.label} needs signing in.` : null }),
  });
  assert.deepEqual(result.runtimePaths.map((entry) => [entry.config, entry.changes[0].reason]), [['claude worker config', 'missing']]);
  assert.equal(readFileSync(file, 'utf8'), saved, 'preflight is a dry run');
  assert.deepEqual(result.signIn.map((entry) => entry.state), ['signed-in', 'signed-out', 'not-installed']);
  assert.deepEqual(result.questions, ['Claude needs signing in.']);
});
