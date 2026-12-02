/**
 * The tools and runtimes a worker job may read, found the same way on every
 * machine: from the command names the job needs (the shell and Git every worker
 * uses, plus what the project declares through its own manifest files and
 * `.amadeus/verify.json`), resolved on the host's PATH, reduced to each tool's
 * own install folder. Nothing here names a machine folder; a tool whose install
 * folder would be too broad to grant (see broadGrantReason) is left out and
 * reported, never widened.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { broadGrantReason, workerFilesystemPolicy, type GrantBoundary } from "./worker-sandbox.ts";

export type ToolPathDependencies = {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  isFile?: (path: string) => boolean;
  realpath?: (path: string) => string;
  readText?: (path: string) => string | null;
  listNames?: (path: string) => string[];
  /** Asks a runtime where its own package folders are (Python's user site). */
  runtimePackageFolders?: (tool: string, executable: string) => string[];
};

export type JobToolPaths = {
  /** Folders the worker may read. */
  readPaths: string[];
  /** Tools that were found but left out, and why. */
  skipped: Array<{ tool: string; path: string; reason: string }>;
  /** Tool names the job asked for. */
  tools: string[];
};

/** Folder names that hold a tool's launchers rather than the tool itself; the install root is their parent. */
const LAUNCHER_FOLDERS = new Set(["bin", "cmd", "scripts", "sbin"]);
/** Platform prefixes some distributions nest their launchers in (Git for Windows, MSYS2); the install root is above them. */
const PREFIX_FOLDERS = new Set(["mingw64", "mingw32", "clang64", "ucrt64", "usr", "local"]);

/** Variables naming the certificate file or folder runtimes trust for TLS. */
const CERTIFICATE_VARIABLES = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"];

/** Project manifest files and the commands they imply. */
const PROJECT_MARKERS: ReadonlyArray<{ match: (name: string) => boolean; tools: string[] }> = [
  { match: (name) => name === "package.json", tools: ["node", "npm", "npx"] },
  { match: (name) => name === "pnpm-lock.yaml", tools: ["pnpm"] },
  { match: (name) => name === "yarn.lock", tools: ["yarn"] },
  { match: (name) => name === "bun.lockb" || name === "bun.lock", tools: ["bun"] },
  { match: (name) => ["pyproject.toml", "setup.py", "setup.cfg", "pipfile", "tox.ini"].includes(name) || /^requirements.*\.txt$/.test(name),
    tools: ["python", "python3", "py", "uv", "pytest"] },
  { match: (name) => name === "go.mod", tools: ["go"] },
  { match: (name) => name === "cargo.toml", tools: ["cargo", "rustc"] },
  { match: (name) => name === "global.json" || name.endsWith(".sln") || name.endsWith(".csproj") || name.endsWith(".fsproj"), tools: ["dotnet"] },
  { match: (name) => name === "pom.xml", tools: ["java", "mvn"] },
  { match: (name) => name.startsWith("build.gradle") || name.startsWith("settings.gradle"), tools: ["java", "gradle"] },
  { match: (name) => name === "gemfile", tools: ["ruby", "bundle"] },
  { match: (name) => name === "composer.json", tools: ["php", "composer"] },
  { match: (name) => name === "makefile", tools: ["make"] },
];

let environmentForTests: NodeJS.ProcessEnv | null = null;

/** Tests that record sandbox rules (not this machine's tools) set an empty environment here. */
export function setToolDiscoveryEnvironmentForTests(environment: NodeJS.ProcessEnv | null): () => void {
  const previous = environmentForTests;
  environmentForTests = environment;
  return () => { environmentForTests = previous; };
}

function defaults(deps: ToolPathDependencies) {
  return {
    platform: deps.platform ?? process.platform,
    environment: deps.environment ?? environmentForTests ?? process.env,
    exists: deps.exists ?? existsSync,
    isFile: deps.isFile ?? ((path: string) => { try { return statSync(path).isFile(); } catch { return false; } }),
    realpath: deps.realpath ?? ((path: string) => realpathSync(path)),
    readText: deps.readText ?? ((path: string) => { try { return readFileSync(path, "utf8"); } catch { return null; } }),
    listNames: deps.listNames ?? ((path: string) => { try { return readdirSync(path); } catch { return []; } }),
    runtimePackageFolders: deps.runtimePackageFolders ?? hostRuntimePackageFolders,
  };
}

/** The first word of a command line, without quotes or a path. */
function commandName(command: string): string | null {
  const first = command.trim().match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
  const value = first?.[1] ?? first?.[2] ?? first?.[3];
  if (!value) return null;
  const name = basename(value.replaceAll("\\", "/")).replace(/\.(exe|cmd|bat|ps1)$/i, "");
  return /^[A-Za-z0-9._+-]+$/.test(name) ? name : null;
}

/** Commands declared in `.amadeus/verify.json` (any string field named like a command, at any depth). */
function verifyCommands(text: string | null): string[] {
  if (!text) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return []; }
  const names: string[] = [];
  const visit = (value: unknown, key = "") => {
    if (typeof value === "string" && /command|run|build|test|script|step/i.test(key)) {
      const name = commandName(value);
      if (name) names.push(name);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && /command|run|build|test|script|step|argv|args/i.test(key)) {
          const name = commandName(item);
          if (name) names.push(name);
          if (/argv|args/i.test(key)) break; // only the program, not its arguments
        } else visit(item, key);
      }
    } else if (value && typeof value === "object") {
      for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
    }
  };
  visit(parsed);
  return names;
}

/** The command names a job in `workspace` needs: the shell, Git, and what the project declares. */
export function declaredJobTools(workspace: string, deps: ToolPathDependencies = {}): string[] {
  const d = defaults(deps);
  const tools = new Set<string>(["git", ...(d.platform === "win32" ? ["pwsh", "powershell"] : ["sh", "bash", "env"])]);
  for (const name of d.listNames(workspace)) {
    const lower = name.toLowerCase();
    for (const marker of PROJECT_MARKERS) if (marker.match(lower)) for (const tool of marker.tools) tools.add(tool);
  }
  for (const tool of verifyCommands(d.readText(join(workspace, ".amadeus", "verify.json")))) tools.add(tool);
  return [...tools];
}

/** Resolve a command on PATH the way the host shell would (PATHEXT on Windows). */
export function findOnPath(tool: string, deps: ToolPathDependencies = {}): string | null {
  const d = defaults(deps);
  const pathValue = d.environment.PATH ?? d.environment.Path ?? "";
  const separator = d.platform === "win32" ? ";" : ":";
  const extensions = d.platform === "win32"
    ? (d.environment.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((value) => value.toLowerCase())
    : [""];
  for (const folder of pathValue.split(separator).filter(Boolean)) {
    if (!isAbsolute(folder)) continue;
    for (const extension of extensions) {
      const candidate = join(folder, `${tool}${extension}`);
      if (d.isFile(candidate)) return candidate;
    }
  }
  return null;
}

/** A tool's own install folder: the folder holding the real executable, or its parent when that is a launcher folder. */
export function toolInstallFolder(executable: string, deps: ToolPathDependencies = {}): string {
  const d = defaults(deps);
  let real = executable;
  try { real = d.realpath(executable); } catch { /* an alias the OS resolves itself */ }
  let folder = dirname(real);
  if (LAUNCHER_FOLDERS.has(basename(folder).toLowerCase())) folder = dirname(folder);
  while (PREFIX_FOLDERS.has(basename(folder).toLowerCase()) && dirname(folder) !== folder) folder = dirname(folder);
  return folder;
}

/** Python reports its user package folder itself; nothing is guessed. */
function hostRuntimePackageFolders(tool: string, executable: string): string[] {
  if (!/^python3?$|^py$/i.test(tool)) return [];
  try {
    const output = execFileSync(executable, ["-c", "import json,site;print(json.dumps([site.getusersitepackages()]))"],
      { encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
    const folders = JSON.parse(output.trim());
    return Array.isArray(folders) ? folders.filter((value) => typeof value === "string" && isAbsolute(value)) : [];
  } catch { return []; }
}

/**
 * The folders a job's worker may read for its tools. Each found tool contributes
 * its install folder (and, for a language runtime, the package folder it
 * reports for itself) when that folder passes the boundary rule.
 */
export function jobToolReadPaths(input: { workspace: string; boundary: Omit<GrantBoundary, "workspace">; extraTools?: string[] },
  deps: ToolPathDependencies = {}): JobToolPaths {
  const d = defaults(deps);
  const tools = [...new Set([...declaredJobTools(input.workspace, deps), ...(input.extraTools ?? [])])];
  const boundary: GrantBoundary = { ...input.boundary, workspace: input.workspace };
  const readPaths = new Map<string, string>();
  const skipped: JobToolPaths["skipped"] = [];
  const consider = (tool: string, path: string) => {
    if (!d.exists(path)) return;
    const reason = broadGrantReason(path, boundary);
    if (reason) skipped.push({ tool, path: resolve(path), reason });
    else readPaths.set(resolve(path).toLowerCase(), resolve(path));
  };
  // Certificate files the environment tells every runtime to trust (a company
  // proxy or an antivirus that inspects TLS): without them network calls fail.
  for (const name of CERTIFICATE_VARIABLES) {
    const value = d.environment[name]?.trim();
    if (value && isAbsolute(value)) consider(name, value);
  }
  for (const tool of tools) {
    const executable = findOnPath(tool, deps);
    if (!executable) continue;
    consider(tool, toolInstallFolder(executable, deps));
    for (const folder of d.runtimePackageFolders(tool, executable)) consider(tool, folder);
  }
  return { readPaths: [...readPaths.values()], skipped, tools };
}

/**
 * The complete filesystem policy for one worker job, for any provider: the
 * shared default-deny rule, granting the provider's own files (install,
 * shims, sign-in files) plus the tools this job needs. The project and the
 * protected evidence folder bound every grant.
 */
export function jobFilesystemPolicy(input: {
  workspace: string;
  writablePaths: string[];
  gitAccess: "read" | "deny";
  /** The provider's own install, launcher, shims and sign-in files. */
  providerReadPaths: string[];
  deniedSourceRoot: string;
  evidenceRoot?: string | null;
  runtimePermissions?: string;
  home?: string;
}, deps: ToolPathDependencies = {}): string {
  const boundary = { home: input.home ?? homedir(),
    protectedRoots: [resolve(input.deniedSourceRoot), ...(input.evidenceRoot ? [resolve(input.evidenceRoot)] : [])] };
  const tools = jobToolReadPaths({ workspace: resolve(input.workspace), boundary, extraTools: ["node"] }, deps);
  return workerFilesystemPolicy({ workspace: input.workspace, writablePaths: input.writablePaths, gitAccess: input.gitAccess,
    readPaths: [...input.providerReadPaths, ...tools.readPaths], boundary, runtimePermissions: input.runtimePermissions });
}
