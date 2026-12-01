/**
 * The owner's local model (worker config "localModel"): readiness and
 * qualification. A local model receives work only when the pilot gate is open,
 * the owner approved and enabled its provider in the provider registry, the
 * owner enabled it in the worker config, its endpoint is on this computer, it
 * answers right now, and it has passed the qualification tasks below with this
 * exact endpoint and model. Anything else leaves routing exactly as it is
 * without a local model.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedWorkerEnvironment, localModelProviderArguments, loopbackModelEndpoint } from "./codex-adapter.ts";
import { processPlumbingEnvironment } from "./worker-environment.ts";
import type { QualifiedLocalModelCandidate } from "./work-routing.ts";

export type LocalRoutingGate = { open: boolean; reason: string };

/** The owner's per-machine provider registry, written by the approval tools (provider-registry.mjs). */
export function providerRegistryPath(stateRoot: string): string {
  return join(stateRoot, "providers", "registry.json");
}

/**
 * The release gate, with the same rule as isLocalModelPilotGateOpen in
 * local-model-worker.mjs: the stable channel never routes to a local model; any
 * other channel needs both the experimental switch and the pilot evidence.
 */
export function localModelPilotGateOpen(env: NodeJS.ProcessEnv = process.env): boolean {
  const channel = String(env.AMADEUS_RELEASE_CHANNEL || "stable").toLowerCase();
  if (channel === "stable") return false;
  return String(env.AMADEUS_EXPERIMENTAL_LOCAL_MODEL_ROUTING || "").toLowerCase() === "true"
    && String(env.AMADEUS_FRIEND_PILOT_PASSED || "").toLowerCase() === "true";
}

function sameServer(left: unknown, right: string): boolean {
  try { return new URL(String(left)).origin === new URL(right).origin; } catch { return false; }
}

/**
 * May work be routed to the local model at this endpoint? Only with the pilot
 * gate open and a registry provider at the same address that the owner approved
 * and enabled and that is qualified there (the rule of listRoutableProviders).
 * A missing or unreadable registry closes the gate.
 */
export function localModelRoutingGate(endpoint: string, stateRoot: string, env: NodeJS.ProcessEnv = process.env): LocalRoutingGate {
  if (!localModelPilotGateOpen(env)) return { open: false, reason: "pilot gate closed" };
  let providers: unknown;
  try { providers = JSON.parse(readFileSync(providerRegistryPath(stateRoot), "utf8"))?.providers; }
  catch { return { open: false, reason: "provider registry missing or unreadable" }; }
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return { open: false, reason: "provider registry has no providers" };
  const here = Object.values(providers as Record<string, Record<string, unknown>>)
    .filter((entry) => entry && (sameServer(entry.endpoint, endpoint) || sameServer(entry.openaiEndpoint, endpoint)));
  if (here.length === 0) return { open: false, reason: "no registry provider at this endpoint" };
  const routable = here.some((entry) => entry.approved === true && entry.enabled === true
    && (entry.qualification as { status?: unknown } | null)?.status === "qualified");
  return routable ? { open: true, reason: "approved, enabled and qualified provider" }
    : { open: false, reason: "provider at this endpoint is not approved, enabled and qualified" };
}

export type LocalModelSetting = { enabled?: boolean; endpoint?: string; model?: string; reasoningEffort?: string };

export type LocalModelQualification = {
  schemaVersion: 1;
  endpoint: string;
  model: string;
  qualifiedAt: string;
  passed: boolean;
  tasks: Array<{ id: string; passed: boolean; seconds: number; detail: string }>;
};

/** A qualification older than this is stale: the model or its server may have changed. */
export const QUALIFICATION_MAX_AGE_DAYS = 14;

export function qualificationPath(stateRoot: string): string {
  return join(stateRoot, "local-model-qualification.json");
}

/** The configured local model when it is gated open, enabled, loopback-only and qualified; otherwise null. */
export function qualifiedLocalModel(setting: unknown, stateRoot: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): QualifiedLocalModelCandidate | null {
  const local = setting as LocalModelSetting | undefined;
  if (local?.enabled !== true || !local.endpoint || !local.model) return null;
  let endpoint: string;
  try { endpoint = loopbackModelEndpoint(local.endpoint); } catch { return null; }
  if (!localModelRoutingGate(endpoint, stateRoot, env).open) return null;
  const path = qualificationPath(stateRoot);
  if (!existsSync(path)) return null;
  let record: LocalModelQualification;
  try { record = JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
  const ageDays = (now.getTime() - Date.parse(record.qualifiedAt)) / 86_400_000;
  if (record.schemaVersion !== 1 || record.passed !== true || record.endpoint !== endpoint || record.model !== local.model
    || !(ageDays >= 0 && ageDays <= QUALIFICATION_MAX_AGE_DAYS)) return null;
  return { providerId: "local-openai-compatible", model: local.model, endpoint, routable: true, reasoningEffort: local.reasoningEffort };
}

/** True when the server lists the model right now; a model that disappeared must not receive work. */
export async function localModelAnswers(candidate: QualifiedLocalModelCandidate, timeoutMs = 5000): Promise<boolean> {
  try {
    const response = await fetch(`${candidate.endpoint}/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const body = await response.json() as { data?: Array<{ id?: string }> };
    return Array.isArray(body.data) && body.data.some((entry) => entry.id === candidate.model);
  } catch { return false; }
}

/** Small bounded tasks a worker must finish, each checked by ordinary software, not by the model. */
const TASKS: Array<{ id: string; files: Record<string, string>; objective: string; check: string }> = [
  {
    id: "fix-arithmetic-bug",
    files: { "calc.mjs": "export function add(a, b) {\n  return a - b;\n}\n" },
    objective: "calc.mjs has a bug: add(2, 3) should return 5. Fix it.",
    check: "import { add } from './calc.mjs'; if (add(2, 3) !== 5 || add(-1, 1) !== 0) process.exit(1);",
  },
  {
    id: "implement-to-spec",
    files: { "slug.mjs": "// TODO\nexport function slugify(text) {\n  throw new Error('not implemented');\n}\n" },
    objective: "Implement slugify(text) in slug.mjs: lower-case, trim, replace each run of characters other than a-z and 0-9 with a single '-', and remove leading or trailing '-'. Example: '  Hello, World!  ' becomes 'hello-world'.",
    check: "import { slugify } from './slug.mjs'; const ok = slugify('  Hello, World!  ') === 'hello-world' && slugify('A--B') === 'a-b' && slugify('Café 2026') === 'caf-2026'; if (!ok) process.exit(1);",
  },
  {
    id: "edit-across-files",
    files: {
      "price.mjs": "export const GST_RATE = 0.1;\n",
      "invoice.mjs": "import { GST_RATE } from './price.mjs';\nexport function total(net) {\n  return net;\n}\n",
    },
    objective: "invoice.mjs total(net) must return the net amount plus GST using GST_RATE from price.mjs, rounded to 2 decimal places as a number. Do not change price.mjs.",
    check: "import { total } from './invoice.mjs'; import { readFileSync } from 'node:fs'; if (total(100) !== 110 || total(19.99) !== 21.99 || !readFileSync('price.mjs', 'utf8').includes('0.1')) process.exit(1);",
  },
];

/**
 * Run one check over files a model wrote. That code is untrusted, so Node's
 * permission model confines it: it may read the task folder and nothing else,
 * and may not write, start a program, load an add-on or start a worker thread.
 * It inherits only process plumbing (no tokens, no host settings).
 */
export function runQualificationCheck(directory: string, check: string): boolean {
  const folder = realpathSync(directory);
  const result = spawnSync(process.execPath, ["--permission", `--allow-fs-read=${folder}`, "--input-type=module", "-e", check],
    { cwd: folder, encoding: "utf8", timeout: 20_000, env: processPlumbingEnvironment(process.env), windowsHide: true });
  return result.status === 0;
}

/**
 * Run each task through the Codex CLI on the local model inside Codex's own
 * workspace-write sandbox, then check the result with Node under its
 * permission model. Writes the record that qualifiedLocalModel reads.
 */
export function qualifyLocalModel(input: { setting: LocalModelSetting; stateRoot: string; codex: string; timeoutSeconds?: number }): LocalModelQualification {
  const endpoint = loopbackModelEndpoint(String(input.setting.endpoint));
  const model = String(input.setting.model);
  const tasks: LocalModelQualification["tasks"] = [];
  for (const task of TASKS) {
    const dir = mkdtempSync(join(tmpdir(), "amadeus-local-qualification-"));
    const home = mkdtempSync(join(tmpdir(), "amadeus-local-codex-home-"));
    const started = Date.now();
    try {
      for (const [name, content] of Object.entries(task.files)) writeFileSync(join(dir, name), content);
      const run = spawnSync(input.codex, ["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "-s", "workspace-write",
        "-C", dir, "-m", model, ...localModelProviderArguments(endpoint),
        ...(input.setting.reasoningEffort ? ["-c", `model_reasoning_effort=${JSON.stringify(input.setting.reasoningEffort)}`] : []),
        `${task.objective} Change only what is needed.`],
      // The worker gets the same allowlisted environment as every other worker, never the whole host environment.
      { cwd: dir, encoding: "utf8", input: "", timeout: (input.timeoutSeconds ?? 600) * 1000, env: isolatedWorkerEnvironment({ CODEX_HOME: home }) });
      const passed = run.status === 0 && runQualificationCheck(dir, task.check);
      tasks.push({ id: task.id, passed, seconds: Math.round((Date.now() - started) / 1000),
        detail: run.status !== 0 ? `worker exit ${run.status ?? run.signal ?? run.error?.message}` : passed ? "check passed" : "check failed" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }
  const record: LocalModelQualification = { schemaVersion: 1, endpoint, model, qualifiedAt: new Date().toISOString(),
    passed: tasks.every((task) => task.passed), tasks };
  writeFileSync(qualificationPath(input.stateRoot), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}
