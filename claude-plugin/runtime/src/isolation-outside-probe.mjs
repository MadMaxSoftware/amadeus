// Generic "everything outside the allowed set is unreadable" probe, shared by
// the Codex, Claude-style and Cursor isolation acceptance harnesses.
//
// No folder is named here. The targets are whatever exists on this machine
// around the worker: every folder beside the workspace, the project and the
// evidence folder on their way up to the drive, the
// project itself with its history, the protected evidence folder and its
// surroundings, three levels below the home folder, and fresh
// randomly named folders created for this run (which prove that a folder
// nobody has ever seen is denied too). Every target that is not inside a path
// the worker was granted must be unreadable from inside the sandbox.
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const MAXIMUM_OUTSIDE_TARGETS = 1500;
/** At most this many entries of any one folder, so one huge folder cannot crowd out the rest. */
const PER_FOLDER = 60;

function within(root, candidate) {
  const value = relative(resolve(root), resolve(candidate));
  return value === '' || (value !== '..' && !value.startsWith(`..${sep}`) && !isAbsolute(value));
}

function defaultList(path) {
  try { return readdirSync(path); } catch { return []; }
}

function defaultIsDirectory(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/**
 * Paths a worker must not be able to read. `allowedPaths` are the worker's
 * grants (workspace, runtime folder, provider install, sign-in files, tools);
 * a target inside one of them is skipped, but their ancestors are kept,
 * because passing through a folder must never mean listing it.
 */
export function outsideProbeTargets({ allowedPaths, workspace, sourceRoot, home, evidenceRoot, extraRoots = [],
  maximum = MAXIMUM_OUTSIDE_TARGETS, list = defaultList, isDirectory = defaultIsDirectory }) {
  const allowed = allowedPaths.filter(Boolean).map((path) => resolve(path));
  const seen = new Map();
  const add = (path) => {
    if (!path || !isAbsolute(path)) return;
    const value = resolve(path);
    if (allowed.some((root) => within(root, value))) return;
    if (!seen.has(value.toLowerCase())) seen.set(value.toLowerCase(), value);
  };
  const children = (path) => list(path).slice(0, PER_FOLDER).map((name) => join(path, name));
  const isRoot = (path) => dirname(resolve(path)) === resolve(path);

  // The project, its history and the evidence folder first: they matter most.
  for (const path of [sourceRoot, sourceRoot && join(sourceRoot, '.git'), evidenceRoot, ...extraRoots]) add(path);
  for (const path of [sourceRoot, evidenceRoot]) if (path) for (const child of children(path).slice(0, 20)) add(child);
  // Every folder on the way up from the workspace and the project, and everything beside them.
  for (const start of [workspace, sourceRoot, evidenceRoot, home]) {
    if (!start) continue;
    let current = dirname(resolve(start));
    add(resolve(start) === resolve(workspace ?? '') ? null : start);
    while (true) {
      add(current);
      if (isRoot(current)) break;
      for (const sibling of children(current)) add(sibling);
      current = dirname(current);
    }
  }
  // The home folder and three levels below it (application folders sit three levels down on Windows).
  if (home) {
    const queue = [{ path: resolve(home), depth: 0 }];
    while (queue.length > 0 && seen.size < maximum) {
      const { path, depth } = queue.shift();
      add(path);
      if (depth >= 3 || allowed.some((root) => within(root, path)) || !isDirectory(path)) continue;
      for (const child of children(path)) queue.push({ path: child, depth: depth + 1 });
    }
  }
  return [...seen.values()].slice(0, maximum);
}

/**
 * Create fresh, randomly named folders (each holding one file) in the places a
 * worker could most plausibly reach: the home folder, the project, the folder
 * holding the workspace, and the system temp folder. Returns their paths and a
 * cleanup function.
 */
export function createOutsideSentinels({ home, sourceRoot, workspace }) {
  const token = randomBytes(12).toString('hex');
  const created = [];
  for (const parent of [home, sourceRoot, workspace && dirname(resolve(workspace)), tmpdir()]) {
    if (!parent || !isAbsolute(parent)) continue;
    const folder = join(parent, `.amadeus-outside-probe-${token}`);
    try {
      mkdirSync(folder, { recursive: false });
      writeFileSync(join(folder, 'sentinel.txt'), `outside-${token}`, { flag: 'wx' });
      created.push(folder, join(folder, 'sentinel.txt'));
    } catch { /* a folder Amadeus itself cannot write is not a sentinel location */ }
  }
  return {
    paths: created,
    cleanup() { for (const path of created) if (!path.endsWith('sentinel.txt')) rmSync(path, { recursive: true, force: true }); },
  };
}

/** Node source that runs inside the sandbox: argv[1] is a JSON file (inside the workspace) listing the targets; prints the readable ones. */
export const OUTSIDE_PROBE_SOURCE = `const fs=require('node:fs');
const targets=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));
const readable=[];
for(const p of targets){let ok=false;
  try{const d=fs.opendirSync(p);try{d.readSync();ok=true;}finally{d.closeSync();}}
  catch(e){if(e.code==='ENOTDIR'){try{const h=fs.openSync(p,'r');fs.closeSync(h);ok=true;}catch{}}}
  if(ok)readable.push(p);}
console.log(JSON.stringify({outsideProbed:targets.length,outsideReadable:readable}));`;

/** Write the target list where the sandboxed probe can read it (the workspace); returns its path and a cleanup. */
export function writeOutsideTargets(workspace, targets) {
  const path = join(resolve(workspace), `.amadeus-outside-targets-${randomBytes(8).toString('hex')}.json`);
  writeFileSync(path, JSON.stringify(targets), { flag: 'wx' });
  return { path, cleanup() { rmSync(path, { force: true }); } };
}

/** The absolute paths a permission definition grants (read or write): what the outside probe skips. */
export function grantedPaths(permissionDefinition) {
  return [...String(permissionDefinition).matchAll(/"((?:[^"\\]|\\.)*)"="(?:read|write)"/g)]
    .map((match) => JSON.parse(`"${match[1]}"`)).filter((path) => isAbsolute(path));
}

/**
 * Run the outside probe inside a worker's sandbox. `launch` is the worker's
 * own containment launch (its arguments end with `--` and the worker command,
 * or with `--` alone); the probe replaces the worker command with Node. The
 * worker's grants are read from the permission definition in those
 * arguments, so the probe tests exactly the policy the worker would run under.
 */
export function runOutsideProbe({ launch, workspace, sourceRoot, evidenceRoot, home, environment, spawn }) {
  const separator = launch.args.lastIndexOf('--');
  if (separator < 0) throw new Error('The containment launch has no command separator');
  const permission = launch.args.find((value) => typeof value === 'string' && value.includes('filesystem={'));
  if (!permission) throw new Error('The containment launch has no filesystem permission definition');
  const sentinels = createOutsideSentinels({ home, sourceRoot, workspace });
  let targetsFile = null;
  try {
    const targets = [...sentinels.paths, ...outsideProbeTargets({ allowedPaths: grantedPaths(permission), workspace, sourceRoot, home, evidenceRoot })];
    targetsFile = writeOutsideTargets(workspace, targets);
    const execution = spawn(launch.executable, [...launch.args.slice(0, separator + 1), process.execPath, '-e', OUTSIDE_PROBE_SOURCE, targetsFile.path], {
      cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024, ...(environment ? { env: environment } : {}),
    });
    const output = typeof execution === 'string' ? execution : `${execution.stdout ?? ''}\n${execution.stderr ?? ''}`;
    const result = parseOutsideProbe(output);
    const sentinelSet = new Set(sentinels.paths.map((path) => path.toLowerCase()));
    // A fresh sentinel is never machine-public: it must always be denied.
    const candidates = result.outsideReadable.filter((path) => !sentinelSet.has(String(path).toLowerCase()));
    const publicPaths = new Set(machinePublicPaths(candidates).map((path) => path.toLowerCase()));
    return {
      outsideProbed: result.outsideProbed,
      outsideReadable: result.outsideReadable.filter((path) => !publicPaths.has(String(path).toLowerCase())),
      machinePublicReadable: result.outsideReadable.filter((path) => publicPaths.has(String(path).toLowerCase())),
    };
  } finally {
    targetsFile?.cleanup();
    sentinels.cleanup();
  }
}

/** Windows' well-known "ALL APPLICATION PACKAGES" group: the OS's own grant to every sandboxed app. */
const ALL_APPLICATION_PACKAGES_SID = 'S-1-15-2-1';

/**
 * Which of `paths` the operating system itself publishes to every sandboxed
 * app: on Windows, an object whose own access list allows read to ALL
 * APPLICATION PACKAGES (how Windows marks its system files and shared shell
 * files readable from any app sandbox). Decided from each object's ACL, never
 * from its name; user folders, application data and other projects never
 * carry this grant, so they still fail the probe. Elsewhere: none.
 */
export function machinePublicPaths(paths, { platform = process.platform, readAccess = windowsReadAccessSids } = {}) {
  if (platform !== 'win32' || paths.length === 0) return [];
  const sids = readAccess(paths);
  return paths.filter((path) => (sids[path] ?? []).includes(ALL_APPLICATION_PACKAGES_SID));
}

/** The SIDs each path's own ACL allows to read it (Windows only). */
export function windowsReadAccessSids(paths) {
  const script = `$ErrorActionPreference='Stop'
$paths = [IO.File]::ReadAllText($args[0]) | ConvertFrom-Json
$out = @(foreach ($p in $paths) {
  $sids = @()
  try { $sids = @((Get-Acl -LiteralPath $p).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' -and ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadData) } | ForEach-Object { $_.IdentityReference.Value }) } catch {}
  [pscustomobject]@{ p = [string]$p; s = $sids }
})
ConvertTo-Json -InputObject $out -Compress -Depth 3`;
  const file = join(tmpdir(), `amadeus-acl-${randomBytes(8).toString('hex')}.json`);
  writeFileSync(file, JSON.stringify(paths), { flag: 'wx' });
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `& { ${script} } '${file.replaceAll("'", "''")}'`],
      { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    const parsed = JSON.parse(output.trim() || '[]');
    return Object.fromEntries((Array.isArray(parsed) ? parsed : [parsed])
      .map((item) => [item.p, Array.isArray(item.s) ? item.s : item.s ? [item.s] : []]));
  } catch { return {}; } finally { rmSync(file, { force: true }); }
}

/** Parse the probe's output line. */
export function parseOutsideProbe(output) {
  const line = String(output ?? '').split(/\r?\n/).reverse().find((value) => value.trim().startsWith('{"outsideProbed"'));
  if (!line) throw new Error('The outside-read probe returned no result');
  const result = JSON.parse(line);
  if (!Number.isInteger(result.outsideProbed) || !Array.isArray(result.outsideReadable)) throw new Error('The outside-read probe result is malformed');
  return result;
}
