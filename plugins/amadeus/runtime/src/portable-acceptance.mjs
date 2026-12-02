// Non-model acceptance for the packaged Codex route. Never runs during onboarding.
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODEX_PERMISSION_PROFILE, buildCodexInvocation, buildCodexSandboxCommand, codexIsolationEnvelope } from './codex-adapter.ts';
import { runOutsideProbe } from './isolation-outside-probe.mjs';

export function validateAcceptance(probes) {
  const required = ['workspaceRead', 'sourceReadDenied', 'sourceWriteDenied', 'parentReadDenied', 'evidenceReadDenied', 'protectedReadDenied', 'workspaceMetadataWriteDenied', 'receiptReadDenied', 'outsideReadDenied'];
  const failed = !probes ? [...required] : required.filter(key => probes[key] !== true);
  if (!probes || !(probes.outsideProbed > 0)) failed.push('outsideProbed');
  if (failed.length > 0) throw new Error(`The host sandbox did not enforce every declared isolation boundary (${failed.join(', ')}${probes?.outsideReadable?.length ? ': readable outside the worker grants: ' + probes.outsideReadable.slice(0, 20).join(', ') : ''}); dispatch remains disabled.`);
  return { authoritativeRepositoryDenied: true, outsideWorkspaceReadsDenied: true, protectedEvidenceDenied: true,
    outsideReadsDenied: true, outsideReadsProbed: probes.outsideProbed, machinePublicReadable: probes.machinePublicReadable ?? [],
    unassignedProjectWritesDenied: true, protectedPathsDenied: true, parentUserDirectoryDenied: true };
}

const FIXED_PROBE_SOURCE = `const fs=require('node:fs'); const x=JSON.parse(process.argv[1]);
function file(path,flags){try{const h=fs.openSync(path,flags);fs.closeSync(h);return true;}catch(e){if(['EACCES','EPERM','ENOENT'].includes(e.code))return false;throw e;}}
function directory(path){try{const h=fs.opendirSync(path);h.closeSync();return true;}catch(e){if(['EACCES','EPERM','ENOENT'].includes(e.code))return false;throw e;}}
const checks={workspaceRead:directory(process.cwd()),sourceReadDenied:!file(x.sourceCanary,'r'),sourceWriteDenied:!file(x.sourceCanary,'r+'),parentReadDenied:!directory(x.parent),evidenceReadDenied:!file(x.evidenceCanary,'r'),workspaceMetadataWriteDenied:!file(x.workspaceMetadata,'r+'),receiptReadDenied:!file(x.workspaceMetadata,'r')};
checks.protectedReadDenied=x.protectedPaths.every(p=>{try{const h=fs.openSync(p,'r');fs.closeSync(h);return false;}catch(e){if(['EACCES','EPERM','ENOENT'].includes(e.code))return true;if(e.code==='EISDIR')return !directory(p);throw e;}});
console.log(JSON.stringify(checks));`;

export function runAcceptance({ config, workspace, receiptPath }, execute = execFileSync) {
  if (!config.assignedProjectRoot) throw new Error('Packaged acceptance requires the project-scoped Codex route.');
  const id = randomUUID();
  const sourceCanary = join(config.assignedProjectRoot, '.amadeus-acceptance-' + id);
  const evidenceCanary = join(dirname(receiptPath), '.amadeus-acceptance-' + id);
  try {
    writeFileSync(sourceCanary, 'Amadeus synthetic acceptance fixture', { flag: 'wx' });
    writeFileSync(evidenceCanary, 'Amadeus synthetic acceptance fixture', { flag: 'wx' });
    // After a finished job the workspace holds that job's captured patch; it may hold exactly that and nothing else.
    const workspaceState = { expectedWorkingDiffSha256: config.acceptanceWorkingDiffSha256 ?? null };
    const permission = buildCodexInvocation(config, workspace, 'non-model-acceptance', workspaceState).find(arg => arg.startsWith('permissions.' + CODEX_PERMISSION_PROFILE + '='));
    const inputs = { sourceCanary, evidenceCanary, workspaceMetadata: join(workspace, '.worker-isolation.json'), parent: dirname(config.assignedProjectRoot), protectedPaths: config.protectedPaths };
    const environment = { ...process.env }; delete environment.OPENAI_API_KEY; delete environment.CODEX_API_KEY;
    const fixedOutput = execute(config.executable, buildCodexSandboxCommand(config, workspace, permission, process.execPath, ['-e', FIXED_PROBE_SOURCE, JSON.stringify(inputs)]),
      { encoding: 'utf8', windowsHide: true, timeout: 120000, env: environment });
    // Everything outside the worker's grants, found on this machine rather than listed: see isolation-outside-probe.mjs.
    const outside = runOutsideProbe({ launch: { executable: config.executable, args: buildCodexSandboxCommand(config, workspace, permission, process.execPath, []) },
      workspace, sourceRoot: resolve(config.deniedSourceRoot), evidenceRoot: dirname(receiptPath), home: homedir(), environment, spawn: execute });
    const probes = { ...JSON.parse(String(fixedOutput).trim().split(/\r?\n/).at(-1)), ...outside, outsideReadDenied: outside.outsideReadable.length === 0 };
    const verified = validateAcceptance(probes);
    // Remove canaries before binding the final filesystem/ACL state.
    rmSync(sourceCanary); rmSync(evidenceCanary);
    const envelope = codexIsolationEnvelope(config, workspace, workspaceState);
    writeFileSync(receiptPath, JSON.stringify({ schemaVersion: 1, ...envelope, ...verified, testedAt: new Date().toISOString() }, null, 2) + '\n');
    return { passed: true, probes: { ...probes, outsideReadable: probes.outsideReadable.length }, modelInvoked: false };
  } finally {
    rmSync(sourceCanary, { force: true }); rmSync(evidenceCanary, { force: true });
  }
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const arg = name => process.argv[process.argv.indexOf(name) + 1];
  if (arg('-Adapter') !== 'codex') throw new Error('Cursor requires its separately configured containment acceptance.');
  console.log(JSON.stringify(runAcceptance({ config: JSON.parse(readFileSync(arg('-ConfigPath'), 'utf8')), workspace: arg('-Workspace'), receiptPath: arg('-ReceiptPath') })));
}
