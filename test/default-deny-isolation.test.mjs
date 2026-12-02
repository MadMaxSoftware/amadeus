// Default-deny worker isolation, checked on simulated machines that are not
// this one: a different user name, drive and folder layout, tools installed in
// different places. Nothing here may depend on the machine running the tests,
// except the final live test, which runs the real Windows sandbox against a
// fabricated home folder in a temporary directory.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { declaredJobTools, findOnPath, jobToolReadPaths, toolInstallFolder } from '../src/worker-tool-paths.ts';
import { machinePublicPaths, outsideProbeTargets, grantedPaths } from '../src/isolation-outside-probe.mjs';
import { amadeusCursorFolders, cursorSandboxSignInConfirmed, cursorSandboxSignInRefusal, cursorSignedIn, detectCursor, recordCursorSandboxSignIn } from '../src/cursor-detection.ts';
import { amadeusOwnedCursorSignInFolder, cursorWindowsShell } from '../src/cursor-adapter.ts';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { workerGitEnvironment } from '../src/worker-environment.ts';
import { refreshClaudeSignIn } from '../src/claude-adapter.ts';
import { workerRuntimeStagingRoot, stageWorkerFolder } from '../src/portable-runtime.ts';

const windowsOnly = process.platform !== 'win32' && 'Windows path rules';

/** A fake Windows machine: a set of files, a PATH, and nothing else. */
function fakeMachine(files) {
  const set = new Set(files.map((path) => path.toLowerCase()));
  const folders = new Set();
  for (const path of files) { let current = win32.dirname(path); while (!folders.has(current.toLowerCase()) && win32.dirname(current) !== current) { folders.add(current.toLowerCase()); current = win32.dirname(current); } }
  return {
    platform: 'win32',
    isFile: (path) => set.has(path.toLowerCase()),
    exists: (path) => set.has(path.toLowerCase()) || folders.has(path.toLowerCase()),
    realpath: (path) => path,
    readText: () => null,
    listNames: () => [],
    runtimePackageFolders: () => [],
  };
}

test('job tools are found by rule on another machine: install folders, never a user folder', { skip: windowsOnly }, () => {
  const machine = fakeMachine([
    'E:\\Runtimes\\node-22\\node.exe', 'E:\\Runtimes\\node-22\\npm.cmd',
    'E:\\Apps\\Git\\mingw64\\bin\\git.exe',
    'F:\\Users\\alex\\AppData\\Local\\Programs\\Python\\Python312\\python.exe',
    'F:\\Users\\alex\\pwsh.exe', // a tool dropped straight into the home folder
  ]);
  const environment = { PATH: 'E:\\Runtimes\\node-22;E:\\Apps\\Git\\mingw64\\bin;F:\\Users\\alex\\AppData\\Local\\Programs\\Python\\Python312;F:\\Users\\alex', PATHEXT: '.EXE;.CMD' };
  const deps = { ...machine, environment, listNames: () => ['package.json', 'pyproject.toml'] };
  assert.deepEqual(declaredJobTools('G:\\work\\ws', deps).slice(0, 3), ['git', 'pwsh', 'powershell']);
  assert.equal(findOnPath('node', deps), 'E:\\Runtimes\\node-22\\node.exe');
  assert.equal(toolInstallFolder('E:\\Apps\\Git\\mingw64\\bin\\git.exe', deps), 'E:\\Apps\\Git', 'launcher and prefix folders lead to the install root');
  const result = jobToolReadPaths({ workspace: 'G:\\work\\ws', boundary: { home: 'F:\\Users\\alex', protectedRoots: ['G:\\code\\app'] } }, deps);
  assert.deepEqual(result.readPaths.sort(), ['E:\\Apps\\Git', 'E:\\Runtimes\\node-22', 'F:\\Users\\alex\\AppData\\Local\\Programs\\Python\\Python312'].sort());
  assert.deepEqual(result.skipped.map((item) => [item.tool, item.reason]), [['pwsh', 'it is the home folder or a folder above it']],
    'a tool whose folder is the home folder is left out, not widened to');
  for (const path of result.readPaths) assert.ok(!/C:\\/i.test(path), 'nothing from the machine running the tests');
});

test('a certificate file the environment declares is granted alone, as a file', { skip: windowsOnly }, () => {
  const machine = fakeMachine(['H:\\Security\\proxy-root.pem']);
  const result = jobToolReadPaths({ workspace: 'G:\\work\\ws', boundary: { home: 'F:\\Users\\alex', protectedRoots: [] } },
    { ...machine, environment: { PATH: '', NODE_EXTRA_CA_CERTS: 'H:\\Security\\proxy-root.pem' } });
  assert.deepEqual(result.readPaths, ['H:\\Security\\proxy-root.pem']);
});

test('the outside probe targets whatever exists on another machine, and skips only the grants', { skip: windowsOnly }, () => {
  // A different user, drive and layout; folder names are arbitrary on purpose.
  const tree = {
    'K:\\': ['Home', 'Work'],
    'K:\\Home': ['sam', 'shared.txt'],
    'K:\\Home\\sam': ['AppData', 'Mail', '.keys', 'Tools'],
    'K:\\Home\\sam\\AppData': ['Roaming', 'Local'],
    'K:\\Home\\sam\\AppData\\Roaming': ['VendorA', 'npm', 'VendorB'],
    'K:\\Home\\sam\\AppData\\Local': ['Amadeus', 'SomeApp'],
    'K:\\Home\\sam\\AppData\\Local\\Amadeus': ['patches', 'goal-runs'],
    'K:\\Home\\sam\\AppData\\Local\\Amadeus\\patches': ['old.receipt.json'],
    'K:\\Home\\sam\\Tools': ['runtime'],
    'K:\\Work': ['client-app', 'other-project', '.amadeus-worker-workspaces'],
    'K:\\Work\\client-app': ['.git', 'README.md'],
    'K:\\Work\\.amadeus-worker-workspaces': ['h1'],
    'K:\\Work\\.amadeus-worker-workspaces\\h1': ['job-a1', 'job-b1'],
  };
  const list = (path) => tree[path] ?? [];
  const isDirectory = (path) => path in tree;
  const workspace = 'K:\\Work\\.amadeus-worker-workspaces\\h1\\job-a1';
  const allowed = [workspace, 'K:\\Home\\sam\\Tools\\runtime'];
  const targets = outsideProbeTargets({ allowedPaths: allowed, workspace, sourceRoot: 'K:\\Work\\client-app', home: 'K:\\Home\\sam',
    evidenceRoot: 'K:\\Home\\sam\\AppData\\Local\\Amadeus\\patches', list, isDirectory });
  for (const expected of ['K:\\Work\\client-app', 'K:\\Work\\client-app\\.git', 'K:\\Work\\other-project', 'K:\\Work\\.amadeus-worker-workspaces\\h1\\job-b1',
    'K:\\Home\\sam\\AppData\\Roaming\\VendorA', 'K:\\Home\\sam\\AppData\\Roaming\\npm', 'K:\\Home\\sam\\.keys', 'K:\\Home\\sam\\Mail',
    'K:\\Home\\sam\\AppData\\Local\\Amadeus\\patches\\old.receipt.json', 'K:\\Home\\shared.txt',
    // Passing through a folder never means listing it.
    'K:\\Home\\sam', 'K:\\Work\\.amadeus-worker-workspaces\\h1', 'K:\\Home\\sam\\Tools', 'K:\\']) {
    assert.ok(targets.includes(expected), expected);
  }
  for (const target of targets) {
    assert.ok(!allowed.some((root) => target === root || target.startsWith(`${root}\\`)), `${target} is a grant`);
    assert.ok(target.startsWith('K:\\'), `${target} comes from the simulated machine only`);
  }
});

test('only the operating system\'s own grant to every app sandbox counts as machine-public', () => {
  const sids = { 'K:\\Users\\desktop.ini': ['S-1-5-32-545', 'S-1-15-2-1'], 'K:\\Users\\sam\\AppData\\Roaming\\npm': ['S-1-5-21-1-2-3-1001', 'S-1-15-3-99'],
    'K:\\Users\\Public': ['S-1-5-4'] };
  const paths = Object.keys(sids);
  assert.deepEqual(machinePublicPaths(paths, { platform: 'win32', readAccess: () => sids }), ['K:\\Users\\desktop.ini']);
  assert.deepEqual(machinePublicPaths(paths, { platform: 'linux', readAccess: () => sids }), []);
});

test('grants are read back from the permission definition itself', () => {
  const definition = `":root"="deny",${JSON.stringify('K:\\Tools\\node')}="read",${JSON.stringify('K:\\Work\\ws')}="write",".git"="read",${JSON.stringify('K:\\Work\\ws\\.worker-isolation.json')}="deny"`;
  assert.deepEqual(grantedPaths(definition), ['K:\\Tools\\node', 'K:\\Work\\ws']);
});

test('Cursor is found from its CLI and its own sign-in answer on another machine', { skip: windowsOnly }, () => {
  const launcher = 'M:\\tools\\cursor\\agent.cmd';
  const files = [launcher, 'M:\\tools\\cursor\\versions\\2027.1.5-abc123\\node.exe', 'M:\\tools\\cursor\\versions\\2027.1.5-abc123\\index.js'];
  const machine = fakeMachine(files);
  let signedIn = true;
  const run = (path, args) => path !== launcher ? { status: 1, stdout: '', stderr: '' }
    : args[0] === '--version' ? { status: 0, stdout: '\u001b[2m2027.1.5-abc123\u001b[0m\n', stderr: '' }
    : { status: 0, stdout: signedIn ? 'Logged in as someone\n' : 'Not logged in\n', stderr: '' };
  const deps = { ...machine, environment: { PATH: 'M:\\tools\\cursor', LOCALAPPDATA: 'N:\\nowhere' }, run };
  const found = detectCursor(deps);
  assert.equal(found.signedIn, true);
  assert.deepEqual(found.install, { launcher, version: '2027.1.5-abc123', executable: 'M:\\tools\\cursor\\versions\\2027.1.5-abc123\\node.exe',
    executableArguments: ['M:\\tools\\cursor\\versions\\2027.1.5-abc123\\index.js'] });
  signedIn = false;
  assert.equal(cursorSignedIn(launcher, deps), false, '"Not logged in" is not a sign-in');
  assert.match(detectCursor(deps).reason, /not signed in/);
  assert.match(detectCursor({ ...deps, environment: { PATH: '' } }).reason, /not installed/);
});

test('Cursor takes work only after it said, inside the sandbox, that it is signed in for Amadeus', (t) => {
  const state = mkdtempSync(join(tmpdir(), 'amadeus-cursor-refusal-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  assert.equal(cursorSandboxSignInConfirmed(state, 'v1'), false, 'never asked: not available');
  assert.equal(cursorSandboxSignInRefusal(state, 'v1'), null);
  recordCursorSandboxSignIn(state, 'v1', false);
  assert.equal(cursorSandboxSignInConfirmed(state, 'v1'), false);
  assert.match(cursorSandboxSignInRefusal(state, 'v1'), /not signed in for Amadeus.*cursor-sign-in/s);
  assert.equal(cursorSandboxSignInRefusal(state, 'v2'), null, 'an update is checked again');
  assert.equal(cursorSandboxSignInRefusal(state, 'v1', Date.now() + 8 * 24 * 3600 * 1000), null, 'checked again after a week');
  recordCursorSandboxSignIn(state, 'v1', true);
  assert.equal(cursorSandboxSignInRefusal(state, 'v1'), null);
  assert.equal(cursorSandboxSignInConfirmed(state, 'v1'), true);
  assert.equal(cursorSandboxSignInConfirmed(state, 'v2'), false, 'an update must say so again');
  assert.equal(cursorSandboxSignInConfirmed(state, 'v1', Date.now() + 8 * 24 * 3600 * 1000), false, 'asked again after a week');
});

test('Cursor workers get Amadeus\'s own sign-in folder, never the owner\'s, on any machine', { skip: windowsOnly }, () => {
  const state = 'Q:\\Somewhere\\amadeus-state';
  // On Windows the sandbox cannot write inside the application-data area, so the folder sits under the home folder.
  const folders = amadeusCursorFolders(state, 'win32', 'P:\\Users\\kim');
  assert.equal(folders.authenticationFile, 'P:\\Users\\kim\\.amadeus\\providers\\cursor\\appdata\\Cursor\\auth.json');
  assert.equal(amadeusOwnedCursorSignInFolder(folders), 'P:\\Users\\kim\\.amadeus\\providers\\cursor\\appdata\\Cursor');
  // A sign-in kept anywhere else (such as the owner's own roaming folder) is never made writable.
  assert.equal(amadeusOwnedCursorSignInFolder({ authenticationFile: 'Q:\\Users\\someone\\AppData\\Roaming\\Cursor\\auth.json',
    containedAppData: folders.containedAppData }), null);
  assert.equal(amadeusOwnedCursorSignInFolder({ authenticationFile: join(folders.containedAppData, 'auth.json'),
    containedAppData: folders.containedAppData }), null, 'never the whole contained APPDATA');
  assert.match(amadeusCursorFolders('/srv/state', 'linux').authenticationFile.replaceAll('\\', '/'), /\/srv\/state\/providers\/cursor\/appdata\/cursor\/auth\.json$/);
});

test('Cursor workers on Windows run commands in PowerShell, never Git Bash, on any machine', { skip: windowsOnly }, () => {
  const machine = fakeMachine(['D:\\Tools\\PS7\\pwsh.exe', 'E:\\OS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'D:\\Git\\bin\\bash.exe']);
  const lookup = { isFile: machine.isFile };
  assert.equal(cursorWindowsShell({ PATH: 'D:\\Git\\bin;D:\\Tools\\PS7', SystemRoot: 'E:\\OS' }, lookup), 'D:\\Tools\\PS7\\pwsh.exe');
  assert.equal(cursorWindowsShell({ PATH: 'D:\\Git\\bin', SystemRoot: 'E:\\OS' }, lookup), 'E:\\OS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(cursorWindowsShell({ PATH: 'D:\\Git\\bin' }, lookup), null, 'no guessed drive or folder');
});

test('the Cursor path shim keeps realpathSync.native, which Cursor checks before every write', () => {
  const shim = fileURLToPath(new URL('../src/cursor-path-verifier-shim.cjs', import.meta.url));
  const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(shim)}); const fs = require("node:fs");
    process.stdout.write(typeof fs.realpathSync.native + " " + (fs.realpathSync.native(process.cwd()) === fs.realpathSync(process.cwd())));`], { encoding: 'utf8' });
  assert.equal(result.stdout, 'function true', result.stderr);
});

test('worker Git uses no user settings and trusts only its own workspace', () => {
  const env = workerGitEnvironment('K:\\Work\\ws', 'win32');
  assert.deepEqual(env, { GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: 'K:/Work/ws' });
  assert.equal(workerGitEnvironment('/srv/ws', 'linux').GIT_CONFIG_GLOBAL, '/dev/null');
});

test('Claude\'s own CLI renews its sign-in on the host and a signed-out answer refuses the job', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-claude-signin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fake = join(root, 'fake-claude.cjs');
  // The fake CLI answers from its own sign-in folder (CLAUDE_CONFIG_DIR); host variables are not passed through.
  writeFileSync(fake, `const fs=require('node:fs'),path=require('node:path');const a=process.argv.slice(2).join(' ');if(a==='auth status'){console.log(JSON.stringify({loggedIn:fs.existsSync(path.join(process.env.CLAUDE_CONFIG_DIR,'signed-in')),leaked:Boolean(process.env.FAKE_SECRET)}));}else process.exit(3);`);
  const config = { cli: 'claude', executable: process.execPath, executableArguments: [fake], configurationDirectory: join(root, 'sign-in') };
  mkdirSync(config.configurationDirectory, { recursive: true });
  assert.equal(refreshClaudeSignIn(config, { ...process.env, FAKE_SECRET: 'x' }).signedIn, false);
  writeFileSync(join(config.configurationDirectory, 'signed-in'), '');
  assert.equal(refreshClaudeSignIn(config).signedIn, true);
  assert.equal(refreshClaudeSignIn({ ...config, cli: 'grok' }).signedIn, null, 'other CLIs are not asked');
  assert.equal(refreshClaudeSignIn({ ...config, executableArguments: [join(root, 'missing.cjs')] }).signedIn, null, 'an unknown answer does not refuse');
});

test('worker programs are staged outside the per-application data area, once per version', (t) => {
  assert.equal(workerRuntimeStagingRoot('Q:\\state', 'win32', 'P:\\Users\\kim', {}), win32.join('P:\\Users\\kim', '.amadeus', 'worker-runtimes'));
  const root = mkdtempSync(join(tmpdir(), 'amadeus-stage-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); delete process.env.AMADEUS_WORKER_RUNTIME_ROOT; });
  process.env.AMADEUS_WORKER_RUNTIME_ROOT = join(root, 'runtimes');
  const source = join(root, 'source');
  mkdirSync(join(source, 'lib'), { recursive: true });
  writeFileSync(join(source, 'node.exe'), 'runtime');
  writeFileSync(join(source, 'lib', 'index.js'), 'entry');
  const staged = stageWorkerFolder(source, join(root, 'state'), 'cursor-agent', '2027.1.5-abc123');
  assert.ok(existsSync(join(staged, 'lib', 'index.js')) && existsSync(join(staged, '.amadeus-staged.json')));
  assert.equal(stageWorkerFolder(source, join(root, 'state'), 'cursor-agent', '2027.1.5-abc123'), staged, 'an intact copy is reused');
  assert.throws(() => stageWorkerFolder(source, join(root, 'state'), 'cursor-agent', '..\\escape'), /Unsafe/);
});

test('live: the real sandbox denies everything in a fabricated other user\'s home and project, by default', { timeout: 300000 }, async (t) => {
  if (process.platform !== 'win32') return t.skip('the MXC sandbox is Windows-only');
  const { resolveCodexExecutable, buildCodexSandboxCommand } = await import('../src/codex-adapter.ts');
  const { workerFilesystemPolicy } = await import('../src/worker-sandbox.ts');
  const { runOutsideProbe } = await import('../src/isolation-outside-probe.mjs');
  const { spawnSync } = await import('node:child_process');
  const { dirname } = await import('node:path');
  const codex = resolveCodexExecutable();
  if (!existsSync(codex)) return t.skip('Codex CLI (which provides the sandbox) is not installed');
  const root = mkdtempSync(join(tmpdir(), 'amadeus-other-pc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'Users', 'riley');
  const project = join(root, 'Code', 'storefront');
  const workspace = join(root, 'Code', '.amadeus-worker-workspaces', 'h1', 'job-a1');
  for (const [path, text] of [[join(home, 'AppData', 'Roaming', 'VendorX', 'settings.json'), '{}'], [join(home, 'Documents', 'notes.txt'), 'private'],
    [join(home, '.ssh', 'id_key'), 'secret'], [join(project, 'README.md'), 'source'], [join(project, '.git', 'HEAD'), 'ref'],
    [join(root, 'Code', '.amadeus-worker-workspaces', 'h1', 'job-b1', 'other.txt'), 'another job'], [join(workspace, 'work.txt'), 'mine']]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  const filesystem = workerFilesystemPolicy({ workspace, writablePaths: ['.'], gitAccess: 'deny', readPaths: [dirname(process.execPath)],
    boundary: { home, protectedRoots: [project] } });
  const permission = `permissions.amadeus_task_worker={description="other-pc",filesystem={${filesystem}},network={enabled=false}}`;
  const args = buildCodexSandboxCommand({ windowsSandbox: 'mxc' }, workspace, permission, process.execPath, []);
  const result = runOutsideProbe({ launch: { executable: codex, args }, workspace, sourceRoot: project, evidenceRoot: null, home, spawn: spawnSync });
  if (result.outsideProbed === 0) return t.skip('the sandbox did not start on this host');
  assert.deepEqual(result.outsideReadable, [], 'nothing outside the grants is readable');
  assert.ok(result.outsideProbed >= 15, `probed ${result.outsideProbed} paths`);
});
