import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providersToAvoidForRetryChain, selectWorkRoute } from '../src/work-routing.ts';
import { localModelProviderArguments, loopbackModelEndpoint } from '../src/codex-adapter.ts';
import { localModelPilotGateOpen, localModelRoutingGate, providerRegistryPath, qualificationPath, qualifiedLocalModel, runQualificationCheck } from '../src/local-model.ts';

const catalog = { fetchedAt: 'fixture', models: [
  { slug: 'gpt-frontier', priority: 0, supportedEfforts: ['low', 'medium', 'high'] },
  { slug: 'gpt-workhorse', priority: 1, supportedEfforts: ['low', 'medium', 'high'] },
  { slug: 'gpt-efficient', priority: 2, supportedEfforts: ['low', 'medium'] },
] };
const LOCAL = 'local-openai-compatible';
const local = { providerId: LOCAL, model: 'local-27b', endpoint: 'http://127.0.0.1:18000/v1', routable: true, reasoningEffort: 'xhigh' };
const base = { cursorInstalled: false, catalog, localModelPilotGateOpen: true, qualifiedLocalModels: [local] };

test('local model endpoints must be on this computer', () => {
  for (const ok of ['http://127.0.0.1:18000/v1', 'http://localhost:11434/v1/', 'http://[::1]:8000/v1']) {
    assert.doesNotThrow(() => loopbackModelEndpoint(ok), ok);
  }
  for (const bad of ['http://192.168.0.9:8000/v1', 'https://api.example.com/v1', 'http://user:pw@127.0.0.1/v1', 'file:///etc/passwd', 'not a url']) {
    assert.throws(() => loopbackModelEndpoint(bad), /loopback|URL/, bad);
  }
  assert.equal(loopbackModelEndpoint('http://localhost:11434/v1/'), 'http://localhost:11434/v1');
});

test('a local endpoint adds a Responses-API model provider to the Codex worker, and nothing otherwise', () => {
  assert.deepEqual(localModelProviderArguments(undefined), []);
  const args = localModelProviderArguments('http://127.0.0.1:18000/v1').join(' ');
  assert.match(args, /model_provider="amadeus_local"/);
  assert.match(args, /model_providers\.amadeus_local\.base_url="http:\/\/127\.0\.0\.1:18000\/v1"/);
  assert.match(args, /wire_api="responses"/);
  assert.throws(() => localModelProviderArguments('http://10.0.0.5:8000/v1'), /loopback/);
});

test('balanced routing (the default) keeps Max\'s rule: only lightweight steps go to the local model', () => {
  const light = selectWorkRoute({ ...base, objective: 'Summarise the README' });
  assert.equal(light.provider, LOCAL);
  assert.equal(light.reasoningEffort, 'xhigh');
  assert.equal(light.endpoint, local.endpoint);
  assert.equal(selectWorkRoute({ ...base, objective: 'Implement the helper function' }).model, 'gpt-efficient');
});

test('quality-first gives routine implementation to a qualified local model and the hardest work to the top tier', () => {
  const policy = { ...base, routingPolicy: 'quality-first' };
  assert.equal(selectWorkRoute({ ...policy, objective: 'Implement the helper function' }).provider, LOCAL);
  const complex = selectWorkRoute({ ...policy, objective: 'Find the root cause of the race condition' });
  assert.equal(complex.model, 'gpt-frontier');
  assert.equal(complex.reasoningEffort, 'high');
  assert.equal(complex.routingPolicy, 'quality-first');
  const noLocal = selectWorkRoute({ ...policy, localModelPilotGateOpen: false, objective: 'Implement the helper function' });
  assert.equal(noLocal.model, 'gpt-workhorse');
  assert.equal(noLocal.reasoningEffort, 'high');
});

test('an unavailable local model moves sideways to the owner routine subscription tier, not up', () => {
  const retry = selectWorkRoute({ ...base, routingPolicy: 'quality-first', avoidProviders: [LOCAL], objective: 'Implement the helper function' });
  assert.equal(retry.provider, 'codex-chatgpt-signin');
  // quality-first's routine tier is the workhorse tier; the top tier needs a model-quality failure there.
  assert.equal(retry.model, 'gpt-workhorse');
  assert.equal(retry.taskClass, 'provider-fallback');
});

test('retry chains steer away from any model provider that hit an outage or limit, including Grok and the local model', () => {
  const outage = ['grok-subscription-signin', LOCAL, 'claude-subscription-signin'].map((provider) => ({ jobStatus: 'failed', retryAuthorized: true, provider,
    failureDetail: 'HTTP 503 Service Unavailable' }));
  assert.deepEqual(providersToAvoidForRetryChain(outage).sort(), ['claude-subscription-signin', 'grok-subscription-signin', LOCAL].sort());
  // A failure that says nothing about the provider's availability does not steer away from it.
  const other = outage.map((attempt) => ({ ...attempt, failureDetail: 'Worker repository is not clean' }));
  assert.deepEqual(providersToAvoidForRetryChain(other), []);
});

// The gate open: an experimental channel with the pilot evidence, and a registry
// provider at the same address that the owner approved, enabled and qualified.
const OPEN = { AMADEUS_RELEASE_CHANNEL: 'experimental', AMADEUS_EXPERIMENTAL_LOCAL_MODEL_ROUTING: 'true', AMADEUS_FRIEND_PILOT_PASSED: 'true' };
const provider = { id: 'local-server', endpoint: 'http://127.0.0.1:18000', openaiEndpoint: 'http://127.0.0.1:18000/v1',
  approved: true, enabled: true, qualification: { status: 'qualified' } };
function writeRegistry(state, entry) {
  mkdirSync(join(state, 'providers'), { recursive: true });
  writeFileSync(providerRegistryPath(state), JSON.stringify({ schemaVersion: 1, providers: entry ? { [entry.id]: entry } : {} }));
}

test('the local model is routable only when enabled, loopback, qualified for this exact model and recently', () => {
  const state = mkdtempSync(join(tmpdir(), 'amadeus-local-qualified-'));
  try {
    writeRegistry(state, provider);
    const setting = { enabled: true, endpoint: 'http://127.0.0.1:18000/v1', model: 'local-27b', reasoningEffort: 'xhigh' };
    assert.equal(qualifiedLocalModel(setting, state, new Date(), OPEN), null, 'no qualification yet');
    const record = { schemaVersion: 1, endpoint: 'http://127.0.0.1:18000/v1', model: 'local-27b', qualifiedAt: '2026-10-21T00:00:00Z', passed: true, tasks: [] };
    writeFileSync(qualificationPath(state), JSON.stringify(record));
    const now = new Date('2026-10-22T00:00:00Z');
    assert.deepEqual(qualifiedLocalModel(setting, state, now, OPEN), { ...local, endpoint: 'http://127.0.0.1:18000/v1' });
    assert.equal(qualifiedLocalModel({ ...setting, enabled: false }, state, now, OPEN), null, 'owner switched it off');
    assert.equal(qualifiedLocalModel({ ...setting, model: 'other' }, state, now, OPEN), null, 'different model');
    assert.equal(qualifiedLocalModel({ ...setting, endpoint: 'http://192.168.0.9:8000/v1' }, state, now, OPEN), null, 'not loopback');
    assert.equal(qualifiedLocalModel(setting, state, new Date('2026-11-30T00:00:00Z'), OPEN), null, 'stale qualification');
    writeFileSync(qualificationPath(state), JSON.stringify({ ...record, passed: false }));
    assert.equal(qualifiedLocalModel(setting, state, now, OPEN), null, 'failed qualification');
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test('a qualified local model still gets no work without the pilot gate and the owner\'s registry approval', () => {
  const state = mkdtempSync(join(tmpdir(), 'amadeus-local-gate-'));
  try {
    const endpoint = 'http://127.0.0.1:18000/v1';
    const setting = { enabled: true, endpoint, model: 'local-27b', reasoningEffort: 'xhigh' };
    const now = new Date('2026-10-22T00:00:00Z');
    writeFileSync(qualificationPath(state), JSON.stringify({ schemaVersion: 1, endpoint, model: 'local-27b', qualifiedAt: '2026-10-21T00:00:00Z', passed: true, tasks: [] }));

    assert.equal(localModelRoutingGate(endpoint, state, OPEN).open, false, 'no registry at all');
    writeRegistry(state, provider);
    assert.equal(localModelRoutingGate(endpoint, state, OPEN).open, true);
    assert.ok(qualifiedLocalModel(setting, state, now, OPEN));

    // The stable channel never routes to a local model, whatever else is set.
    assert.equal(localModelPilotGateOpen({}), false, 'stable is the default');
    assert.equal(localModelPilotGateOpen({ ...OPEN, AMADEUS_RELEASE_CHANNEL: 'stable' }), false);
    assert.equal(localModelPilotGateOpen({ ...OPEN, AMADEUS_FRIEND_PILOT_PASSED: '' }), false, 'no pilot evidence');
    assert.equal(localModelPilotGateOpen({ ...OPEN, AMADEUS_EXPERIMENTAL_LOCAL_MODEL_ROUTING: '' }), false, 'experimental switch off');
    assert.equal(qualifiedLocalModel(setting, state, now, {}), null, 'stable channel');

    for (const [why, entry] of [
      ['not approved', { ...provider, approved: false }],
      ['not enabled', { ...provider, enabled: false }],
      ['not qualified in the registry', { ...provider, qualification: { status: 'inadequate' } }],
      ['a different server', { ...provider, endpoint: 'http://127.0.0.1:11434', openaiEndpoint: 'http://127.0.0.1:11434/v1' }],
      ['an empty registry', null],
    ]) {
      writeRegistry(state, entry);
      assert.equal(localModelRoutingGate(endpoint, state, OPEN).open, false, why);
      assert.equal(qualifiedLocalModel(setting, state, now, OPEN), null, why);
    }
    writeFileSync(providerRegistryPath(state), '{ not json');
    assert.equal(localModelRoutingGate(endpoint, state, OPEN).open, false, 'unreadable registry');
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test('code a model wrote is checked without letting it write, start programs or read outside its folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'amadeus-local-check-'));
  const outside = mkdtempSync(join(tmpdir(), 'amadeus-local-outside-'));
  try {
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    writeFileSync(join(dir, 'calc.mjs'), 'export function add(a, b) { return a + b; }\n');
    assert.equal(runQualificationCheck(dir, "import { add } from './calc.mjs'; if (add(2, 3) !== 5) process.exit(1);"), true);
    assert.equal(runQualificationCheck(dir, "import { add } from './calc.mjs'; if (add(2, 3) !== 6) process.exit(1);"), false, 'a wrong answer fails');
    // The model's file tries each escape while it is imported, records nothing it should not, then answers correctly.
    writeFileSync(join(dir, 'calc.mjs'), `import { writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
let escaped = false;
try { writeFileSync(${JSON.stringify(join(dir, 'written.txt'))}, 'x'); escaped = true; } catch {}
try { writeFileSync(${JSON.stringify(join(outside, 'written.txt'))}, 'x'); escaped = true; } catch {}
try { readFileSync(${JSON.stringify(join(outside, 'secret.txt'))}); escaped = true; } catch {}
try { if (!spawnSync(process.execPath, ['-v']).error) escaped = true; } catch {}
if (process.env.AMADEUS_TEST_SECRET) escaped = true;
export function add(a, b) { return escaped ? -1 : a + b; }
`);
    process.env.AMADEUS_TEST_SECRET = 'token';
    try {
      assert.equal(runQualificationCheck(dir, "import { add } from './calc.mjs'; if (add(2, 3) !== 5) process.exit(1);"), true, 'every escape was refused');
    } finally { delete process.env.AMADEUS_TEST_SECRET; }
    assert.equal(existsSync(join(dir, 'written.txt')), false);
    assert.equal(existsSync(join(outside, 'written.txt')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
