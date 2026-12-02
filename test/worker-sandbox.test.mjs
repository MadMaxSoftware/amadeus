import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertWorkspaceOutsideProject, broadGrantReason, normalizeProjectScope, normalizeWritableWorkspacePaths,
  workerFilesystemPolicy, workspacePermissionEntries, writableParentChain } from '../src/worker-sandbox.ts';
import { PROCESS_PLUMBING_VARIABLES, processPlumbingEnvironment } from '../src/worker-environment.ts';

test('writable paths: the strictest rules apply to every worker', () => {
  assert.deepEqual(normalizeWritableWorkspacePaths(undefined), []);
  assert.throws(() => normalizeWritableWorkspacePaths(undefined, { required: true }), /must be an array/);
  assert.deepEqual(normalizeWritableWorkspacePaths(['.', 'docs/guide']), ['.', 'docs/guide']);
  for (const unsafe of ['.git/hooks', '.amadeus-runtime/x', '.worker-isolation.json', '../outside', 'a/../b', 'C:/x', '/abs', 'back\\slash']) {
    assert.throws(() => normalizeWritableWorkspacePaths([unsafe]), /writable path/, unsafe);
  }
  assert.throws(() => normalizeWritableWorkspacePaths(['Docs', 'docs']), /Duplicate/, 'duplicates differ only by case');
});

test('denied paths have an explicit meaning: folders above the project, or private folders outside it', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projects = join(root, 'Projects');
  const project = join(projects, 'app');
  mkdirSync(join(project, '.git'), { recursive: true });
  const base = { assignedProjectRoot: project, readableProjectRoots: [project], protectedPaths: [join(project, '.git')] };
  assert.ok(normalizeProjectScope({ ...base, deniedParentPaths: [projects] }, { label: 'Test', deniedPaths: 'ancestors' }));
  assert.throws(() => normalizeProjectScope({ ...base, deniedParentPaths: [join(root, '.ssh')] }, { label: 'Test', deniedPaths: 'ancestors' }), /ancestors/);
  assert.ok(normalizeProjectScope({ ...base, deniedParentPaths: [join(root, '.ssh')] }, { label: 'Test', deniedPaths: 'outside-projects' }));
  assert.throws(() => normalizeProjectScope({ ...base, deniedParentPaths: [projects] }, { label: 'Test', deniedPaths: 'outside-projects' }),
    /must not contain readable account roots/, 'a private-folder deny may never hide the project');
  assert.equal(normalizeProjectScope({}, { label: 'Test', deniedPaths: 'ancestors' }), null);
});

test('a workspace may not sit inside the project, in either slash style, nor write outside itself', (t) => {
  assert.throws(() => assertWorkspaceOutsideProject('C:\\Projects\\app\\ws', 'C:\\Projects\\app', 'inside'), /inside/);
  assert.throws(() => assertWorkspaceOutsideProject('C:/Projects/app/ws', 'C:/Projects/app', 'inside'), /inside/);
  assert.doesNotThrow(() => assertWorkspaceOutsideProject('C:\\work\\ws', 'C:\\Projects\\app', 'inside'));
  const root = mkdtempSync(join(tmpdir(), 'amadeus-chain-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  assert.deepEqual(writableParentChain(root, ['docs/new.md']).length, 2);
  assert.throws(() => writableParentChain(root, ['missing/deeper/file.md']), /must be materialized/);
});

test('every worker policy denies everything by default and grants only its own reads', { skip: process.platform !== 'win32' && 'Windows path rules' }, () => {
  const boundary = { home: 'D:\\Profiles\\alex', protectedRoots: ['D:\\Code\\app', 'D:\\Profiles\\alex\\Amadeus\\patches'] };
  const policy = workerFilesystemPolicy({ workspace: 'D:\\Code\\.amadeus-worker-workspaces\\h\\job-a1', writablePaths: ['.'], gitAccess: 'read',
    readPaths: ['D:\\Tools\\node', 'D:\\Profiles\\alex\\.claude\\.credentials.json'], boundary });
  assert.match(policy, /^":root"="deny"/);
  assert.doesNotMatch(policy, /":root"="read"|":minimal"/);
  assert.ok(policy.includes('"D:\\\\Tools\\\\node"="read"'));
  assert.ok(policy.includes('"D:\\\\Code\\\\.amadeus-worker-workspaces\\\\h\\\\job-a1"="write"'));
  assert.ok(policy.includes('job-a1\\\\.worker-isolation.json"="deny"'), 'the isolation receipt is never readable');
  assert.equal((policy.match(/="write"/g) ?? []).length, 2, 'the workspace itself and its relative root entry only');
  assert.equal(workspacePermissionEntries(['docs'], 'deny'), '"."="read","docs"="write",".git"="deny",".worker-isolation.json"="deny"');
  // Grants that would reach the user's folders, the project, the evidence or other jobs are refused, by rule.
  const workspace = 'D:\\Code\\.amadeus-worker-workspaces\\h\\job-a1';
  for (const [path, reason] of [['D:\\', /root/], ['D:\\Profiles', /home folder/], ['D:\\Profiles\\alex', /home folder/],
    ['D:\\Code\\.amadeus-worker-workspaces', /workspace/], ['D:\\Code\\app', /project/], ['D:\\Code\\app\\src', /project/],
    ['D:\\Profiles\\alex\\Amadeus', /evidence/]]) {
    assert.match(String(broadGrantReason(path, { ...boundary, workspace })), reason, path);
    assert.throws(() => workerFilesystemPolicy({ workspace, writablePaths: [], gitAccess: 'deny', readPaths: [path], boundary }), /Refusing to let a worker read/);
  }
  assert.equal(broadGrantReason('D:\\Profiles\\alex\\AppData\\Local\\Programs\\Python\\Python312', { ...boundary, workspace }), null);
});

test('on macOS and Linux the worker policy is the same default-deny rule', { skip: process.platform === 'win32' && 'POSIX path rules' }, () => {
  const boundary = { home: '/home/sam', protectedRoots: ['/srv/code/app'] };
  const policy = workerFilesystemPolicy({ workspace: '/srv/code/.amadeus-worker-workspaces/h/job-a1', writablePaths: ['.'], gitAccess: 'read',
    readPaths: ['/opt/node'], boundary });
  assert.match(policy, /^":root"="deny"/);
  assert.ok(policy.includes('"/opt/node"="read"'));
  assert.throws(() => workerFilesystemPolicy({ workspace: '/srv/code/.amadeus-worker-workspaces/h/job-a1', writablePaths: [], gitAccess: 'deny',
    readPaths: ['/home'], boundary }), /home folder/);
});

test('a worker workspace inside the project is refused with either slash style', () => {
  for (const [workspace, project] of [['/P/app/ws', '/P/app'], ['/P/APP/ws', '/p/app'], ['/P/app', '/P/app']]) {
    assert.throws(() => assertWorkspaceOutsideProject(workspace, project, 'inside'), /inside/);
  }
  assert.doesNotThrow(() => assertWorkspaceOutsideProject('/P/app-copy', '/P/app', 'inside'));
});

test('Claude-style workers inherit only process plumbing from the host', () => {
  const env = processPlumbingEnvironment({ PATH: 'p', SystemRoot: 'r', GITHUB_TOKEN: 'secret', DATABASE_URL: 'postgres://x', HOME: 'h' });
  assert.deepEqual(Object.keys(env).sort(), ['PATH', 'SystemRoot']);
  // No secrets and no personal folders (ALLUSERSPROFILE is the shared system data folder).
  assert.ok(!PROCESS_PLUMBING_VARIABLES.some((name) => /TOKEN|KEY|SECRET|PASSWORD|^HOME|^USERPROFILE$|APPDATA/i.test(name)));
});
