import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLifecycleStatus } from '../plugins/amadeus/scripts/amadeus-lifecycle.mjs';

function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

/** A fake machine: home folder plus app-data roots, nothing from the real machine. */
function fakeMachine(t) {
  const root = mkdtempSync(join(tmpdir(), 'amadeus-host-versions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const roaming = join(root, 'app-data', 'Roaming');
  const local = join(root, 'app-data', 'Local');
  mkdirSync(home, { recursive: true });
  mkdirSync(roaming, { recursive: true });
  mkdirSync(local, { recursive: true });
  return { root, home, roaming, local, stateRoot: join(root, 'state'),
    hostRoots: { home, appDataRoots: [roaming, local] } };
}

function cliCopy(home, marketplace, version) {
  writeJson(join(home, '.claude', 'plugins', 'cache', marketplace, 'amadeus', version, '.claude-plugin', 'plugin.json'),
    { name: 'amadeus', version });
}

/** An account-synced desktop-app copy: rpm/<ids>/plugin_<id>/.claude-plugin/plugin.json plus a manifest.json index. */
function desktopCopy(appDataRoot, folder, version, { name = 'amadeus', id = 'plugin_0fixture' } = {}) {
  const index = join(appDataRoot, folder, 'account_fixture', 'rpm', 'a1', 'b2');
  writeJson(join(index, id, '.claude-plugin', 'plugin.json'), { name, version });
  writeJson(join(index, 'manifest.json'), { lastUpdated: 0, plugins: [{ id, name, marketplaceName: 'Uploads', updatedAt: '2026-01-01T00:00:00Z' }] });
}

test('lifecycle status lists each detected host and flags the desktop copy that is behind, with its refresh step', async (t) => {
  const machine = fakeMachine(t);
  cliCopy(machine.home, 'amadeus', '0.4.6');
  cliCopy(machine.home, 'amadeus', '0.4.7');
  desktopCopy(machine.local, 'Claude-Data', '0.4.6');
  // A credentials file that happens to hold a newer "version" must never be read.
  writeJson(join(machine.local, 'Claude-Data', 'account_fixture', '.credentials.json'), { name: 'amadeus', version: '9.9.9' });
  // Another plugin's copy is not Amadeus.
  desktopCopy(machine.roaming, 'Claude', '8.8.8', { name: 'something-else', id: 'plugin_0other' });

  const status = await runLifecycleStatus({ stateRoot: machine.stateRoot, currentVersion: '0.4.7', hostRoots: machine.hostRoots });
  const versions = status.installedVersions;
  assert.equal(versions.newestVersion, '0.4.7');
  const cli = versions.hosts.find((host) => host.host === 'claude-code-cli');
  const desktop = versions.hosts.find((host) => host.host === 'claude-desktop-app');
  assert.equal(cli.version, '0.4.7', 'the newest cached CLI copy is the installed one');
  assert.equal(cli.behind, false);
  assert.equal(desktop.version, '0.4.6');
  assert.equal(desktop.behind, true);
  assert.match(desktop.refresh, /plugin settings/i);
  assert.match(desktop.refresh, /restart/i);
  assert.equal(versions.hosts.length, 2, 'only Amadeus copies are listed');
  assert.ok(!JSON.stringify(status).includes('9.9.9'), 'credential files are never read');
  assert.ok(!JSON.stringify(status).includes('8.8.8'), 'other plugins are ignored');
  assert.match(versions.summary, /Claude desktop app/);
  assert.match(versions.summary, /0\.4\.6/);
  assert.match(versions.summary, /behind/);
  assert.ok(!JSON.stringify(versions).includes(machine.root), 'locations are shown relative to home or the app-data folder');
});

test('a CLI install behind the desktop copy gets the marketplace update, plugin update and restart steps', async (t) => {
  const machine = fakeMachine(t);
  cliCopy(machine.home, 'some-marketplace', '0.4.5');
  desktopCopy(machine.roaming, 'Claude', '0.4.7');
  const status = await runLifecycleStatus({ stateRoot: machine.stateRoot, currentVersion: '0.4.7', hostRoots: machine.hostRoots });
  const cli = status.installedVersions.hosts.find((host) => host.host === 'claude-code-cli');
  assert.equal(cli.behind, true);
  assert.equal(cli.marketplace, 'some-marketplace');
  assert.match(cli.refresh, /claude plugin marketplace update some-marketplace/);
  assert.match(cli.refresh, /claude plugin update amadeus@some-marketplace/);
  assert.match(cli.refresh, /restart/i);
  const desktop = status.installedVersions.hosts.find((host) => host.host === 'claude-desktop-app');
  assert.equal(desktop.behind, false);
});

test('the Codex plugin install is detected and every host up to date says so plainly', async (t) => {
  const machine = fakeMachine(t);
  writeJson(join(machine.home, '.codex', 'plugins', 'cache', 'amadeus', 'amadeus', '0.4.7', '.codex-plugin', 'plugin.json'),
    { name: 'amadeus', version: '0.4.7+amadeus.1' });
  cliCopy(machine.home, 'amadeus', '0.4.7');
  const status = await runLifecycleStatus({ stateRoot: machine.stateRoot, currentVersion: '0.4.7', hostRoots: machine.hostRoots });
  const codex = status.installedVersions.hosts.find((host) => host.host === 'codex');
  assert.equal(codex.version, '0.4.7');
  assert.equal(codex.behind, false);
  assert.match(codex.refresh, /codex plugin marketplace upgrade amadeus/);
  assert.deepEqual(status.installedVersions.behind, []);
  assert.match(status.installedVersions.summary, /up to date/i);
});

test('no detected hosts is reported plainly, not as an error', async (t) => {
  const machine = fakeMachine(t);
  const status = await runLifecycleStatus({ stateRoot: machine.stateRoot, currentVersion: '0.4.7', hostRoots: machine.hostRoots });
  assert.equal(status.ok, true);
  assert.deepEqual(status.installedVersions.hosts, []);
  assert.equal(typeof status.installedVersions.summary, 'string');
});
