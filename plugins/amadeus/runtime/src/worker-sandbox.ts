/**
 * Sandbox rules shared by every worker adapter (plan item 2.9, step 2). Codex,
 * the Claude-style CLIs (Claude Code, Grok Build) and Cursor all run inside the
 * Codex CLI's MXC sandbox; this file is the one place that validates their
 * workspace and project scope and writes their filesystem permissions, so a
 * hardening reaches every provider at once. Where the adapters' earlier copies
 * had drifted apart, the strictest version is the one kept here.
 */
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { WORKER_RUNTIME_DIRECTORY } from "./worker-runtime-layout.ts";

export type ProjectScope = {
  assignedProjectRoot: string;
  readableProjectRoots: string[];
  /** See DeniedPathRule. */
  deniedParentPaths: string[];
  protectedPaths: string[];
  /** Credential, tool-login and personal folders, outside every project (Codex keeps these apart from deniedParentPaths). */
  deniedSensitivePaths?: string[];
};

/**
 * What a config's `deniedParentPaths` lists. Codex workers deny the folders
 * above the project ("ancestors"); Claude-style and Cursor workers, whose
 * policy reads nothing by default, list private folders that must not contain
 * a project ("outside-projects"). The rule is explicit so the two meanings
 * cannot be confused by a later change.
 */
export type DeniedPathRule = "ancestors" | "outside-projects";

export function isWithin(root: string, candidate: string): boolean {
  const value = relative(root, candidate);
  return value === "" || value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

/**
 * Validate the workspace-relative paths a worker may write. Absent means none
 * unless `required`. Never the repository metadata, the isolation receipt or
 * the Amadeus runtime folder; duplicates are compared without letter case.
 */
export function normalizeWritableWorkspacePaths(paths: string[] | undefined, options: { label?: string; required?: boolean } = {}): string[] {
  const label = options.label ?? "Worker";
  if (paths === undefined && !options.required) return [];
  if (!Array.isArray(paths)) throw new Error(`${label} writableWorkspacePaths must be an array`);
  const normalized = paths.map((value) => {
    if (value === ".") return value;
    if (typeof value !== "string" || !value || value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
      throw new Error(`${label} writable paths must be relative forward-slash paths`);
    }
    const parts = value.split("/");
    if (parts.some((part) => !part || part === "." || part === "..") || parts[0].toLowerCase() === ".git"
      || parts[0].toLowerCase() === WORKER_RUNTIME_DIRECTORY || value === ".worker-isolation.json") {
      throw new Error(`Unsafe ${label} writable path`);
    }
    return value;
  });
  if (new Set(normalized.map((value) => value.toLowerCase())).size !== normalized.length) {
    throw new Error(`Duplicate ${label} writable path`);
  }
  return normalized;
}

/** Validate a config's project scope; null when the config defines none. */
export function normalizeProjectScope(config: {
  assignedProjectRoot?: string; readableProjectRoots?: string[]; deniedParentPaths?: string[];
  protectedPaths?: string[]; deniedSensitivePaths?: string[];
}, options: { label: string; deniedPaths: DeniedPathRule }): ProjectScope | null {
  const { label } = options;
  const configured = config.assignedProjectRoot !== undefined || config.readableProjectRoots !== undefined
    || config.deniedParentPaths !== undefined || config.protectedPaths !== undefined;
  if (!configured) return null;
  if (!config.assignedProjectRoot || !Array.isArray(config.readableProjectRoots)
    || !Array.isArray(config.deniedParentPaths) || !Array.isArray(config.protectedPaths)) {
    throw new Error(`${label} project scope requires assignedProjectRoot, readableProjectRoots, deniedParentPaths, and protectedPaths`);
  }
  const readableProjectRoots = config.readableProjectRoots.map((path) => {
    if (!isAbsolute(path)) throw new Error(`${label} readable project roots must be absolute`);
    const resolved = resolve(path);
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) throw new Error(`${label} readable project root is missing: ${resolved}`);
    return resolved;
  });
  if (readableProjectRoots.length === 0 || new Set(readableProjectRoots.map((path) => path.toLowerCase())).size !== readableProjectRoots.length) {
    throw new Error(`${label} readable project roots must be nonempty and unique`);
  }
  const assignedProjectRoot = resolve(config.assignedProjectRoot);
  if (!readableProjectRoots.some((path) => isWithin(path, assignedProjectRoot))) {
    throw new Error(`${label} assigned project must be inside a readable account root`);
  }
  const deniedParentPaths = config.deniedParentPaths.map((path) => {
    if (!isAbsolute(path)) throw new Error(`${label} denied parent paths must be absolute`);
    return resolve(path);
  });
  const unique = new Set(deniedParentPaths.map((path) => path.toLowerCase())).size === deniedParentPaths.length;
  if (options.deniedPaths === "ancestors") {
    if (deniedParentPaths.length === 0 || !unique
      || !readableProjectRoots.every((project) => deniedParentPaths.some((parent) => isWithin(parent, project) && parent.toLowerCase() !== project.toLowerCase()))) {
      throw new Error(`${label} denied parent paths must be unique ancestors of every readable project root`);
    }
  } else if (deniedParentPaths.length === 0 || !unique
    || deniedParentPaths.some((denied) => readableProjectRoots.some((root) => isWithin(denied, root)))) {
    throw new Error(`${label} denied user paths must be unique and must not contain readable account roots`);
  }
  const protectedPaths = config.protectedPaths.map((path) => {
    if (!isAbsolute(path)) throw new Error(`${label} protected paths must be absolute`);
    const resolved = resolve(path);
    if (!readableProjectRoots.some((root) => isWithin(root, resolved)) || readableProjectRoots.some((root) => root.toLowerCase() === resolved.toLowerCase())) {
      throw new Error(`${label} protected paths must be strict children of registered project roots`);
    }
    return resolved;
  });
  if (new Set(protectedPaths.map((path) => path.toLowerCase())).size !== protectedPaths.length) {
    throw new Error(`${label} protected paths must be unique`);
  }
  const deniedSensitivePaths = (config.deniedSensitivePaths ?? []).map((path) => {
    if (!isAbsolute(path)) throw new Error(`${label} denied sensitive paths must be absolute`);
    const resolved = resolve(path);
    if (readableProjectRoots.some((root) => isWithin(resolved, root))) throw new Error("A denied sensitive path must not contain a readable project root");
    return resolved;
  });
  return { assignedProjectRoot, readableProjectRoots, deniedParentPaths, protectedPaths, deniedSensitivePaths };
}

/** Workspace contents an isolation check expects to stay unchanged (metadata, receipt, runtime folder, read-only children). */
export function stableWorkspaceChildren(path: string, writablePaths: string[]): string[] {
  if (!existsSync(path)) return [];
  const mutableTopLevels = new Set(writablePaths.filter((value) => value !== ".").map((value) => value.split("/")[0].toLowerCase()));
  const allWorkspaceChildrenMutable = writablePaths.includes(".");
  return readdirSync(path)
    .filter((name) => [".git", ".worker-isolation.json", WORKER_RUNTIME_DIRECTORY].includes(name.toLowerCase())
      || !allWorkspaceChildrenMutable && !mutableTopLevels.has(name.toLowerCase()))
    .map((name) => join(path, name));
}

/** Every folder from each writable path up to the workspace root; refuses paths that leave the workspace. */
export function writableParentChain(workspace: string, writablePaths: string[], label = "Worker"): string[] {
  const root = resolve(workspace);
  const parents = new Set<string>([root]);
  for (const relativePath of writablePaths) {
    const target = relativePath === "." ? root : resolve(root, relativePath);
    let parent = existsSync(target) && statSync(target).isDirectory() ? target : dirname(target);
    if (!existsSync(parent) || !statSync(parent).isDirectory()) {
      throw new Error(`${label} writable path parent must be materialized before isolation acceptance: ${relativePath}`);
    }
    while (true) {
      const relativeParent = parent.toLowerCase() === root.toLowerCase() ? "" : relative(root, parent);
      if (parent.toLowerCase() !== root.toLowerCase() && (relativeParent.startsWith(`..${sep}`) || relativeParent === ".." || isAbsolute(relativeParent))) {
        throw new Error(`${label} writable path parent escapes the worker workspace: ${relativePath}`);
      }
      parents.add(parent);
      if (parent.toLowerCase() === root.toLowerCase()) break;
      parent = dirname(parent);
    }
  }
  return [...parents];
}

/** Refuse a workspace containing symbolic links or other reparse points, which could point a write outside it. */
export function assertNoWorkspaceReparsePoints(workspace: string, label = "Worker"): void {
  const pending = [workspace];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) throw new Error(`${label} workspace contains a prohibited reparse point: ${path}`);
      if (info.isDirectory()) pending.push(path);
    }
  }
}

/** The workspace must not be, or be inside, the authoritative project (either slash style). */
export function assertWorkspaceOutsideProject(workspace: string, deniedSourceRoot: string, message: string): void {
  const workspaceKey = resolve(workspace).toLowerCase();
  const deniedKey = resolve(deniedSourceRoot).toLowerCase();
  if (workspaceKey === deniedKey || workspaceKey.startsWith(`${deniedKey}\\`) || workspaceKey.startsWith(`${deniedKey}/`)) {
    throw new Error(message);
  }
}

const entry = (path: string, access: "read" | "write" | "deny") => `,${JSON.stringify(path)}="${access}"`;

/**
 * The `:workspace_roots` table: the workspace itself, explicit writable
 * children, its own Git snapshot (`gitAccess`) and the isolation receipt, which
 * no worker ever reads or writes.
 */
export function workspacePermissionEntries(writablePaths: string[], gitAccess: "read" | "deny"): string {
  return [
    `"."="${writablePaths.includes(".") ? "write" : "read"}"`,
    ...writablePaths.filter((path) => path !== ".").map((path) => `${JSON.stringify(path)}="write"`),
    `".git"="${gitAccess}"`,
    `".worker-isolation.json"="deny"`,
  ].join(",");
}

/**
 * What a read grant may never cover, on any machine: the user's home folder or
 * anything above it, the folders that hold this worker's workspace (and the
 * other jobs' workspaces beside it), and the authoritative project or the
 * protected evidence folder, in either direction.
 */
export type GrantBoundary = { home: string; workspace: string; protectedRoots: string[] };

/** Why `path` is too broad to grant a worker, or null when it is narrow enough. */
export function broadGrantReason(path: string, boundary: GrantBoundary): string | null {
  const target = resolve(path);
  if (dirname(target) === target) return "it is a drive or filesystem root";
  if (isWithin(target, resolve(boundary.home))) return "it is the home folder or a folder above it";
  const workspace = resolve(boundary.workspace);
  if (target.toLowerCase() !== workspace.toLowerCase() && isWithin(target, workspace)) return "it holds the worker workspace and its neighbours";
  for (const root of boundary.protectedRoots.map((value) => resolve(value))) {
    if (isWithin(target, root) || isWithin(root, target)) return "it overlaps the project or the protected evidence folder";
  }
  return null;
}

/**
 * The one filesystem policy every worker runs under, for every provider and
 * mode: nothing is readable by default (`:root` deny). The worker gets its own
 * workspace copy (writes only where the job allows), its per-job runtime
 * folder, and read access to exactly `readPaths`: the provider's own install,
 * its sign-in files and the tools the job needs. Every read grant is checked
 * against the boundary rule above, so a grant can never reach a user folder,
 * the project or another job by accident.
 *
 * Live MXC probes showed that an explicit deny under a read-everything
 * baseline is not enforced for folders whose access comes from inherited
 * ACLs, so no deny list is used: the boundary is the default itself.
 */
export function workerFilesystemPolicy(input: {
  workspace: string;
  writablePaths: string[];
  /** The workspace's own one-commit Git snapshot: readable for development workers, never writable. */
  gitAccess: "read" | "deny";
  readPaths: string[];
  boundary: Omit<GrantBoundary, "workspace">;
  /** Extra entries appended verbatim (the per-job runtime layout). */
  runtimePermissions?: string;
}): string {
  const workspaceRoot = resolve(input.workspace);
  const boundary = { ...input.boundary, workspace: workspaceRoot };
  const reads = [...new Map(input.readPaths.map((path) => [resolve(path).toLowerCase(), resolve(path)])).values()];
  for (const path of reads) {
    if (!isAbsolute(path)) throw new Error(`Worker read grant must be absolute: ${path}`);
    const reason = broadGrantReason(path, boundary);
    if (reason) throw new Error(`Refusing to let a worker read ${path}: ${reason}`);
  }
  const readEntries = reads.map((path) => entry(path, "read")).join("");
  const workspaceAccess = entry(workspaceRoot, input.writablePaths.includes(".") ? "write" : "read");
  const writes = input.writablePaths.filter((path) => path !== ".").map((path) => entry(resolve(workspaceRoot, path), "write")).join("");
  const metadata = entry(resolve(workspaceRoot, ".git"), input.gitAccess) + entry(resolve(workspaceRoot, ".worker-isolation.json"), "deny");
  return `":root"="deny"${readEntries}${workspaceAccess}${writes}${metadata},":workspace_roots"={${workspacePermissionEntries(input.writablePaths, input.gitAccess)}}${input.runtimePermissions ?? ""}`;
}

/** Launch a worker CLI inside the Codex CLI's MXC sandbox with one named permission profile. */
export function containedLaunch(input: {
  containmentExecutable: string; sandbox: string; profile: string; description: string; filesystem: string; networkEnabled: boolean;
  cwd: string; executable: string; executableArguments?: string[]; args: string[];
}): { executable: string; args: string[]; cwd: string } {
  const permissionDefinition = `{description=${JSON.stringify(input.description)},filesystem={${input.filesystem}},network={enabled=${input.networkEnabled}}}`;
  return {
    executable: input.containmentExecutable,
    args: [
      "sandbox", "-C", input.cwd,
      "-c", `windows.sandbox=${JSON.stringify(input.sandbox)}`,
      "-c", `permissions.${input.profile}=${permissionDefinition}`,
      "-c", `default_permissions=${JSON.stringify(input.profile)}`,
      "-P", input.profile,
      "--", input.executable, ...(input.executableArguments ?? []), ...input.args,
    ],
    cwd: input.cwd,
  };
}
