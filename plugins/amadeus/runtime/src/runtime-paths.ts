/**
 * Worker configs outlive the Amadeus install that wrote them. A plugin update
 * installs a new version in a new folder and may remove the old one, so a path
 * a config saved into an install's runtime (acceptance harness, security-state
 * probe, shims) goes stale. Every load migrates such paths to the running
 * runtime, or drops them so the runtime derives them again; the saved file is
 * healed so later readers agree. Paths outside an Amadeus runtime are never
 * touched. Decided by rule (a file in an install's runtime folder), never by a
 * machine's folder names.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/** Fields that always name a file shipped in the Amadeus runtime. */
export const RUNTIME_FILE_FIELDS = ["isolationAcceptanceHarness", "isolationSecurityStateProbe", "userInfoShim", "pathVerifierShim"] as const;

export type RuntimePathChange = { field: string; from: string; to: string | null; reason: "missing" | "another Amadeus install" };

const fold = (path: string) => resolve(path).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

/** A file directly inside an installed Amadeus runtime (`…/runtime/src/<file>`). */
function insideInstalledRuntime(path: string): boolean {
  return /\/runtime\/src$/.test(fold(dirname(path)));
}

export function refreshRuntimePaths<T extends Record<string, unknown>>(input: T, options: {
  runtimeDir?: string; exists?: (path: string) => boolean;
} = {}): { config: T; changes: RuntimePathChange[] } {
  const runtimeDir = resolve(options.runtimeDir ?? import.meta.dirname);
  const present = options.exists ?? existsSync;
  const config: Record<string, unknown> = { ...input };
  const changes: RuntimePathChange[] = [];
  for (const [field, value] of Object.entries(input)) {
    if (typeof value !== "string" || !isAbsolute(value)) continue;
    const known = (RUNTIME_FILE_FIELDS as readonly string[]).includes(field);
    if (!known && !insideInstalledRuntime(value)) continue;
    if (fold(dirname(value)) === fold(runtimeDir) && present(value)) continue;
    const counterpart = join(runtimeDir, basename(value));
    const counterpartPresent = present(counterpart);
    if (!present(value)) {
      if (counterpartPresent) { config[field] = counterpart; changes.push({ field, from: value, to: counterpart, reason: "missing" }); }
      else if (known) { config[field] = null; changes.push({ field, from: value, to: null, reason: "missing" }); }
    } else if (insideInstalledRuntime(value) && counterpartPresent) {
      config[field] = counterpart;
      changes.push({ field, from: value, to: counterpart, reason: "another Amadeus install" });
    }
  }
  return { config: config as T, changes };
}

/** Read a saved worker config, migrate its runtime paths and heal the file. A missing file is an empty config. */
export function loadWorkerConfig(path: string, options: Parameters<typeof refreshRuntimePaths>[1] & { write?: boolean } = {}):
  { config: Record<string, any>; changes: RuntimePathChange[] } {
  if (!path || !existsSync(path)) return { config: {}, changes: [] };
  const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
  const { config, changes } = refreshRuntimePaths(saved, options);
  if (changes.length && options.write !== false) {
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
  }
  return { config, changes };
}
