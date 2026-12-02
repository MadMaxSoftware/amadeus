/**
 * Find the Cursor agent CLI and its sign-in the same way on every machine, and
 * derive a complete Cursor worker config from it, so a signed-in install is
 * available to the router without any hand-written configuration.
 *
 * - The launcher comes from CURSOR_AGENT_EXECUTABLE, then PATH (`agent`,
 *   `cursor-agent`), then the folder Cursor's own installer uses.
 * - The CLI itself says which version it runs (`--version`); that version's
 *   folder holds the bundled Node runtime and the agent's entry script, which
 *   the worker runs directly inside the sandbox.
 * - Amadeus keeps its own Cursor sign-in, separate from the owner's: Cursor
 *   signs in once from inside the worker sandbox (`agent login`), and stores
 *   that sign-in in Amadeus's Cursor provider folder, the only place a Cursor
 *   worker can read and refresh it. The owner's own Cursor sign-in is never
 *   read or copied, and nothing is read from any credential store.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { sandboxReachableDataRoot, stageWorkerFolder } from "./portable-runtime.ts";

export type CursorInstall = {
  launcher: string;
  version: string;
  /** The bundled Node runtime and the agent entry script the launcher runs. */
  executable: string;
  executableArguments: string[];
};

export type CursorDetection = {
  install: CursorInstall | null;
  signedIn: boolean;
  /** Plain-language reason when Cursor cannot be used. */
  reason: string | null;
};

export type CursorDetectionDependencies = {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  isFile?: (path: string) => boolean;
  realpath?: (path: string) => string;
  /** Run the launcher with arguments; returns exit code and output. */
  run?: (launcher: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
};

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function defaults(deps: CursorDetectionDependencies) {
  const platform = deps.platform ?? process.platform;
  return {
    platform,
    environment: deps.environment ?? process.env,
    isFile: deps.isFile ?? ((path: string) => { try { return statSync(path).isFile(); } catch { return false; } }),
    realpath: deps.realpath ?? ((path: string) => realpathSync(path)),
    run: deps.run ?? ((launcher: string, args: string[]) => {
      // A Windows .cmd launcher needs the command interpreter; nothing else uses a shell.
      const viaCmd = platform === "win32" && /\.(cmd|bat)$/i.test(launcher);
      const result = viaCmd
        ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${launcher}" ${args.join(" ")}`], { encoding: "utf8", windowsHide: true, timeout: 30_000, windowsVerbatimArguments: true })
        : spawnSync(launcher, args, { encoding: "utf8", windowsHide: true, timeout: 30_000 });
      return { status: result.status, stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
    }),
  };
}

/** Candidate launchers, most explicit first. */
export function cursorLauncherCandidates(deps: CursorDetectionDependencies = {}): string[] {
  const d = defaults(deps);
  const env = d.environment;
  const names = d.platform === "win32" ? ["agent.cmd", "cursor-agent.cmd", "agent.exe", "cursor-agent.exe"] : ["agent", "cursor-agent"];
  const folders = String(env.PATH ?? env.Path ?? "").split(d.platform === "win32" ? ";" : ":").filter((folder) => folder && isAbsolute(folder));
  const home = env.USERPROFILE || env.HOME || homedir();
  // The installer's own default location.
  const installerFolders = d.platform === "win32"
    ? (env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "cursor-agent")] : [])
    : [join(home, ".local", "bin")];
  const explicit = env.CURSOR_AGENT_EXECUTABLE?.trim();
  const candidates = [
    ...(explicit && isAbsolute(explicit) ? [explicit] : []),
    ...[...folders, ...installerFolders].flatMap((folder) => names.map((name) => join(folder, name))),
  ];
  return [...new Set(candidates.map((path) => resolve(path)))].filter((path) => d.isFile(path));
}

/** The installed Cursor agent: launcher, version, and the runtime + entry script inside that version's folder. */
export function findCursorInstall(deps: CursorDetectionDependencies = {}): CursorInstall | null {
  const d = defaults(deps);
  for (const launcher of cursorLauncherCandidates(deps)) {
    const version = d.run(launcher, ["--version"]);
    const text = `${version.stdout}`.replace(ANSI, "").trim().split(/\r?\n/).find((line) => /^\d{4}\.\d{1,2}\.\d{1,2}/.test(line.trim()))?.trim();
    if (version.status !== 0 || !text) continue;
    let real = launcher;
    try { real = d.realpath(launcher); } catch { /* keep the launcher path */ }
    // The version folder sits next to the launcher (Windows installer) or above
    // a bin link (macOS/Linux installer); both are checked by rule, not by name.
    for (const root of [dirname(real), dirname(dirname(real)), join(dirname(dirname(real)), "share", "cursor-agent")]) {
      const folder = join(root, "versions", text);
      const node = join(folder, d.platform === "win32" ? "node.exe" : "node");
      const entry = join(folder, "index.js");
      if (d.isFile(node) && d.isFile(entry)) return { launcher, version: text, executable: node, executableArguments: [entry] };
    }
  }
  return null;
}

/** Ask the CLI whether it is signed in. */
export function cursorSignedIn(launcher: string, deps: CursorDetectionDependencies = {}): boolean {
  const result = defaults(deps).run(launcher, ["status"]);
  const text = `${result.stdout}\n${result.stderr}`.replace(ANSI, "");
  return result.status === 0 && /\blogged in\b/i.test(text) && !/\bnot logged in\b/i.test(text);
}

export function detectCursor(deps: CursorDetectionDependencies = {}): CursorDetection {
  const install = findCursorInstall(deps);
  if (!install) return { install: null, signedIn: false, reason: "The Cursor agent CLI is not installed (no working `agent` command was found)." };
  const signedIn = cursorSignedIn(install.launcher, deps);
  return { install, signedIn, reason: signedIn ? null : "The Cursor agent CLI is installed but not signed in. Run `agent login`, then retry." };
}

/** Where the Cursor CLI keeps its sign-in file for a given environment (its own rule, per platform). */
export function cursorAuthenticationFile(environment: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const home = environment.USERPROFILE || environment.HOME || homedir();
  return platform === "win32"
    ? join(environment.APPDATA ?? join(home, "AppData", "Roaming"), "Cursor", "auth.json")
    : join(environment.XDG_CONFIG_HOME ?? join(home, ".config"), "cursor", "auth.json");
}

/**
 * Amadeus's own Cursor folders: the worker's APPDATA and home, where its
 * sign-in lives. Cursor writes its sign-in from inside the sandbox, so they sit
 * where a sandboxed worker can write (see sandboxReachableDataRoot).
 */
export function amadeusCursorFolders(stateRoot: string, platform: NodeJS.Platform = process.platform, home: string = homedir()) {
  const providerRoot = join(sandboxReachableDataRoot(stateRoot, platform, home), "providers", "cursor");
  const containedAppData = join(providerRoot, "appdata");
  const containedUserProfile = join(providerRoot, "profile");
  const authenticationFile = cursorAuthenticationFile({ APPDATA: containedAppData, XDG_CONFIG_HOME: containedAppData,
    USERPROFILE: containedUserProfile, HOME: containedUserProfile }, platform);
  return { providerRoot, containedAppData, containedUserProfile, authenticationFile, denyProbe: join(providerRoot, "deny-probe") };
}

/**
 * A complete Cursor worker config for one development goal, derived from the
 * detected install and the same project scope as a Codex worker. Cursor runs
 * inside the Codex CLI's MXC sandbox, like Claude.
 */
export function portableCursorConfig(config: Record<string, any>, options: {
  stateRoot: string; codex: Record<string, any>; detection?: CursorDetection; environment?: NodeJS.ProcessEnv;
}): Record<string, any> {
  const detection = options.detection ?? detectCursor({ environment: options.environment });
  // Only the install matters here: the worker uses Amadeus's own sign-in, checked inside the sandbox.
  if (!detection.install) throw new Error(detection.reason ?? "Cursor is unavailable");
  const home = (options.environment ?? process.env).USERPROFILE || (options.environment ?? process.env).HOME || homedir();
  const { containedAppData, containedUserProfile, denyProbe, authenticationFile } = amadeusCursorFolders(options.stateRoot, process.platform, home);
  for (const directory of [containedAppData, containedUserProfile, denyProbe, dirname(authenticationFile)]) mkdirSync(directory, { recursive: true });
  const codex = options.codex;
  // Run Cursor's own bundled runtime from the Amadeus staging folder (see workerRuntimeStagingRoot).
  const staged = stageWorkerFolder(dirname(detection.install.executable), options.stateRoot, "cursor-agent", detection.install.version);
  const executable = join(staged, basename(detection.install.executable));
  const executableArguments = detection.install.executableArguments.map((path) => join(staged, basename(path)));
  return {
    ...config,
    schemaVersion: 1,
    enabled: true, dispatchAuthorized: true, implementationPrepared: true, implementationDispatchAuthorized: true,
    automaticStartup: false, readOnlyOnly: false, developmentMode: true,
    executable, executableArguments,
    containmentExecutable: codex.executable, containmentProfile: "cursor_contained", containmentWindowsSandbox: "mxc",
    containedAppData, containedUserProfile, containedUsername: config.containedUsername || "amadeus-worker",
    userInfoShim: join(import.meta.dirname, "cursor-windows-userinfo-shim.cjs"),
    pathVerifierShim: join(import.meta.dirname, "cursor-path-verifier-shim.cjs"),
    authentication: "browser-login", authenticationFile, apiKeyAuthenticationAllowed: false, spendingRouteReviewed: true,
    mode: "ask", sandbox: "disabled", outputFormat: "stream-json",
    configurationDirectory: config.configurationDirectory && isAbsolute(config.configurationDirectory) ? resolve(config.configurationDirectory) : join(home, ".cursor"),
    maximumRuntimeSeconds: config.maximumRuntimeSeconds ?? codex.maximumRuntimeSeconds ?? 1800,
    maximumIdleSeconds: config.maximumIdleSeconds ?? 180,
    deniedSourceRoot: codex.deniedSourceRoot, assignedProjectRoot: codex.assignedProjectRoot,
    readableProjectRoots: codex.readableProjectRoots, deniedParentPaths: [denyProbe], protectedPaths: codex.protectedPaths,
    isolationAcceptanceHarness: join(import.meta.dirname, "cursor-project-scope-acceptance.mjs"),
    isolationSecurityStateProbe: config.isolationSecurityStateProbe ?? codex.isolationSecurityStateProbe,
  };
}

/** The command that signs Cursor in for Amadeus (run from the installed Amadeus plugin folder or this repository). */
export const CURSOR_SIGN_IN_COMMAND = "node scripts/cursor-sign-in.mjs";

/** Why Cursor is refused when it is not signed in for Amadeus inside the sandbox. */
export const CURSOR_SANDBOX_SIGN_IN_REASON = "Cursor is installed but not signed in for Amadeus. Amadeus keeps its own Cursor sign-in, "
  + "separate from yours, so an isolated worker never reads your main sign-in. Sign Cursor in for Amadeus once with "
  + `\`${CURSOR_SIGN_IN_COMMAND}\` in the Amadeus plugin folder (it opens Cursor's sign-in page); until then the other providers take its work.`;

/** How long a recorded "not reachable in the sandbox" answer stands before Cursor is asked again. */
const SANDBOX_SIGN_IN_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;

function sandboxSignInRecord(stateRoot: string): string {
  return join(stateRoot, "providers", "cursor", "sandbox-sign-in.json");
}

/** Remember whether this Cursor version's sign-in works inside the sandbox (yes/no only). */
export function recordCursorSandboxSignIn(stateRoot: string, version: string, signedIn: boolean): void {
  mkdirSync(dirname(sandboxSignInRecord(stateRoot)), { recursive: true });
  writeFileSync(sandboxSignInRecord(stateRoot), `${JSON.stringify({ schemaVersion: 1, version, signedInInSandbox: signedIn, checkedAt: new Date().toISOString() })}\n`);
}

/** Whether a recent answer is recorded for this Cursor version. */
export function cursorSandboxSignInKnown(stateRoot: string, version: string, now = Date.now()): boolean {
  try {
    const record = JSON.parse(readFileSync(sandboxSignInRecord(stateRoot), "utf8"));
    return record.version === version && typeof record.signedInInSandbox === "boolean" && now - Date.parse(record.checkedAt) < SANDBOX_SIGN_IN_RECHECK_MS;
  } catch { return false; }
}

/**
 * Before Cursor is offered to the router for the first time (per version, per
 * week), ask it from inside a real worker sandbox whether it is signed in,
 * using a throwaway one-file project. No model call; only yes/no is kept.
 */
export async function checkCursorSandboxSignIn(stateRoot: string, version: string): Promise<boolean> {
  const { cursorSignedInInSandbox } = await import("./cursor-adapter.ts");
  return await withThrowawayCursorSandbox(stateRoot, async (config, workspace, runtimeDirectory) => {
    const signedIn = await cursorSignedInInSandbox(config, workspace, runtimeDirectory);
    recordCursorSandboxSignIn(stateRoot, version, signedIn);
    return signedIn;
  });
}

/**
 * Run one Cursor command inside a real worker sandbox over a throwaway
 * one-file project: the same launch, grants and environment a Cursor job gets.
 */
export async function withThrowawayCursorSandbox<T>(stateRoot: string,
  run: (config: any, workspace: string, runtimeDirectory: string) => T | Promise<T>): Promise<T> {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const { portableWorkerConfig } = await import("./portable-runtime.ts");
  const { writeDevelopmentManifest } = await import("./development-project.ts");
  const { materializeWorkspace } = await import("./worker-isolation.ts");
  const { prepareWorkspaceRuntimeRoot } = await import("./worker-runtime-layout.ts");
  const root = mkdtempSync(join(tmpdir(), "amadeus-cursor-sign-in-"));
  try {
    const project = join(root, "project");
    mkdirSync(project);
    writeFileSync(join(project, "README.md"), "Amadeus sign-in check\n");
    execFileSync("git", ["-C", project, "init", "-q"], { windowsHide: true });
    const manifest = join(root, "manifest.json");
    writeDevelopmentManifest(project, manifest);
    const { workspace } = materializeWorkspace({ manifestPath: manifest, workspaceRoot: join(root, "workspaces"), workspaceId: "sign-in-check" });
    const codex = portableWorkerConfig({}, project);
    const config = portableCursorConfig({ developmentMode: true, writableWorkspacePaths: [] }, { stateRoot, codex }) as any;
    const runtimeRoot = prepareWorkspaceRuntimeRoot(workspace);
    return await run({ ...config, runtimeConfigurationRoot: runtimeRoot }, workspace, join(runtimeRoot, "sign-in-check"));
  } finally {
    // Cleanup never hides the answer; a folder still in use is retried, then left for the system's temp clean-up.
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* left in the temp folder */ }
  }
}

/** Whether Cursor recently said, inside the sandbox, that it is signed in for Amadeus (this version). */
export function cursorSandboxSignInConfirmed(stateRoot: string, version: string, now = Date.now()): boolean {
  try {
    const record = JSON.parse(readFileSync(sandboxSignInRecord(stateRoot), "utf8"));
    return record.version === version && record.signedInInSandbox === true && now - Date.parse(record.checkedAt) < SANDBOX_SIGN_IN_RECHECK_MS;
  } catch { return false; }
}

/**
 * Sign Cursor in (or out) for Amadeus: runs Cursor's own `login`/`logout`
 * inside a worker sandbox, so the sign-in is stored in Amadeus's Cursor folder,
 * then asks Cursor there whether it is signed in and records the answer.
 */
export async function signCursorInForAmadeus(stateRoot: string, action: "login" | "logout" = "login"): Promise<{ signedIn: boolean; version: string; timedOut: boolean }> {
  const install = findCursorInstall();
  if (!install) throw new Error("The Cursor agent CLI is not installed (no working `agent` command was found).");
  const { runCursorAccountCommandInSandbox, cursorSignedInInSandbox } = await import("./cursor-adapter.ts");
  return await withThrowawayCursorSandbox(stateRoot, async (config, workspace, runtimeDirectory) => {
    const { timedOut } = await runCursorAccountCommandInSandbox(config, workspace, runtimeDirectory, action);
    const signedIn = await cursorSignedInInSandbox(config, workspace, runtimeDirectory);
    recordCursorSandboxSignIn(stateRoot, install.version, signedIn);
    return { signedIn, version: install.version, timedOut };
  });
}

/** The plain reason Cursor is unavailable, when this version was found unusable in the sandbox recently. */
export function cursorSandboxSignInRefusal(stateRoot: string, version: string, now = Date.now()): string | null {
  try {
    const record = JSON.parse(readFileSync(sandboxSignInRecord(stateRoot), "utf8"));
    if (record.version === version && record.signedInInSandbox === false && now - Date.parse(record.checkedAt) < SANDBOX_SIGN_IN_RECHECK_MS) {
      return CURSOR_SANDBOX_SIGN_IN_REASON;
    }
  } catch { /* nothing recorded */ }
  return null;
}
