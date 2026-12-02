/**
 * Which Amadeus version each host on this machine has installed, read-only.
 *
 * Looks in the known plugin folders of each host: the Claude Code CLI plugin
 * cache, the Codex plugin cache, and the Claude desktop app's account-synced
 * plugin copies under the app-data folders. Only plugin.json and manifest.json
 * files (and the CLI's own installed-plugins index) are opened, and only their
 * name/version fields are used. Nothing is written and nothing else is read.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { compareSemver, parseSemver } from "./update-manager.mjs";

const PLUGIN_NAME = "amadeus";
/** Folders under an app-data root that never hold plugin copies; skipped to keep the walk short. */
const SKIPPED_FOLDERS = new Set([
  "cache", "code cache", "gpucache", "dawncache", "dawngraphitecache", "dawnwebgpucache", "indexeddb",
  "local storage", "session storage", "blob_storage", "crashpad", "logs", "node_modules", "service worker",
  "webstorage", "shared dictionary", "shared_proto_db", "videodecodestats", "sentry", ".git",
]);
const DESKTOP_WALK_DEPTH = 8;
const DESKTOP_WALK_FOLDER_LIMIT = 20_000;

const HOST_LABELS = {
  "claude-code-cli": "Claude Code CLI",
  codex: "Codex",
  "claude-desktop-app": "Claude desktop app",
};

/** The folders each host keeps plugins in, for this machine or an injected fake one. */
export function resolveHostRoots(injected = null, env = process.env, platform = process.platform) {
  if (injected) {
    const home = injected.home;
    return {
      home,
      claudeConfigDir: injected.claudeConfigDir ?? join(home, ".claude"),
      codexHome: injected.codexHome ?? join(home, ".codex"),
      appDataRoots: (injected.appDataRoots ?? []).filter(Boolean),
    };
  }
  const home = homedir();
  const appDataRoots = platform === "win32" ? [env.APPDATA, env.LOCALAPPDATA]
    : platform === "darwin" ? [join(home, "Library", "Application Support")]
      : [env.XDG_CONFIG_HOME || join(home, ".config")];
  return {
    home,
    claudeConfigDir: env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
    codexHome: env.CODEX_HOME || join(home, ".codex"),
    appDataRoots: [...new Set(appDataRoots.filter(Boolean))],
  };
}

function readJsonFile(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/** The core version of an Amadeus plugin.json, or null when it is another plugin or unreadable. */
function amadeusPluginVersion(pluginJsonPath) {
  const parsed = readJsonFile(pluginJsonPath);
  if (!parsed || parsed.name !== PLUGIN_NAME || typeof parsed.version !== "string") return null;
  const version = parsed.version.split("+")[0].trim();
  try { parseSemver(version); return version; } catch { return null; }
}

function subfolders(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch { return []; }
}

function newest(versions) {
  return versions.reduce((best, version) => best === null || compareSemver(version, best) > 0 ? version : best, null);
}

/** A location shown relative to the home or app-data folder, so no account name is printed. */
function displayLocation(path, roots) {
  const under = (base) => base && (path === base || path.startsWith(base.endsWith(sep) ? base : `${base}${sep}`));
  const slashes = (text) => text.split(sep).join("/");
  if (under(roots.home)) return `~/${slashes(relative(roots.home, path))}`;
  for (const root of roots.appDataRoots) {
    if (under(root)) return `${basename(root)}/${slashes(relative(root, path))}`;
  }
  return slashes(basename(path));
}

/**
 * Plugin caches laid out as <cache>/<marketplace>/amadeus/<version>/<manifestFolder>/plugin.json.
 * One entry per marketplace; the installed version is the one the host's index
 * names when it has one, otherwise the newest cached copy.
 */
function cachedInstalls(cacheRoot, manifestFolder, installedIndex = {}) {
  const installs = [];
  for (const marketplace of subfolders(cacheRoot)) {
    const pluginRoot = join(cacheRoot, marketplace, PLUGIN_NAME);
    const found = new Map();
    for (const folder of subfolders(pluginRoot)) {
      const version = amadeusPluginVersion(join(pluginRoot, folder, manifestFolder, "plugin.json"));
      if (version) found.set(version, join(pluginRoot, folder));
    }
    if (!found.size) continue;
    const indexed = installedIndex[marketplace];
    const version = indexed && found.has(indexed) ? indexed : newest([...found.keys()]);
    installs.push({ marketplace, version, path: found.get(version), cachedVersions: [...found.keys()] });
  }
  return installs;
}

/** Version the Claude Code CLI's own index says is installed, per marketplace (version fields only). */
function claudeCliInstalledIndex(claudeConfigDir) {
  const parsed = readJsonFile(join(claudeConfigDir, "plugins", "installed_plugins.json"));
  const plugins = parsed?.plugins && typeof parsed.plugins === "object" ? parsed.plugins : {};
  const index = {};
  for (const [key, entries] of Object.entries(plugins)) {
    const [name, marketplace] = key.split("@");
    if (name !== PLUGIN_NAME || !marketplace) continue;
    const versions = (Array.isArray(entries) ? entries : [entries]).map((entry) => entry?.version).filter((value) => typeof value === "string");
    if (versions.length) index[marketplace] = versions.at(-1).split("+")[0];
  }
  return index;
}

/** Every .claude-plugin/plugin.json named amadeus inside an app-data folder whose name starts with Claude. */
function desktopInstalls(appDataRoots) {
  const installs = [];
  let visited = 0;
  const walk = (folder, depth) => {
    if (depth > DESKTOP_WALK_DEPTH || visited >= DESKTOP_WALK_FOLDER_LIMIT) return;
    visited += 1;
    for (const name of subfolders(folder)) {
      if (name === ".claude-plugin") {
        const version = amadeusPluginVersion(join(folder, name, "plugin.json"));
        if (version) installs.push({ version, path: folder, ...desktopIndexEntry(folder) });
        continue;
      }
      if (SKIPPED_FOLDERS.has(name.toLowerCase())) continue;
      walk(join(folder, name), depth + 1);
    }
  };
  for (const root of appDataRoots) {
    for (const name of subfolders(root).filter((entry) => /^claude/i.test(entry))) walk(join(root, name), 1);
  }
  return installs;
}

/** The desktop app's manifest.json entry for a synced plugin copy, when the index is beside it. */
function desktopIndexEntry(pluginFolder) {
  const manifest = join(dirname(pluginFolder), "manifest.json");
  if (!existsSync(manifest)) return {};
  const parsed = readJsonFile(manifest);
  const entry = Array.isArray(parsed?.plugins) ? parsed.plugins.find((plugin) => plugin?.id === basename(pluginFolder)) : null;
  if (!entry) return {};
  return {
    marketplace: typeof entry.marketplaceName === "string" ? entry.marketplaceName : null,
    syncedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : null,
  };
}

function refreshStep(host, marketplace) {
  if (host === "claude-code-cli") {
    return `Run \`claude plugin marketplace update ${marketplace}\`, then \`claude plugin update ${PLUGIN_NAME}@${marketplace}\`, then restart Claude Code.`;
  }
  if (host === "codex") return `Run \`codex plugin marketplace upgrade ${marketplace}\`, then restart Codex.`;
  return "Refresh Amadeus in the Claude desktop app's plugin settings (or wait for account sync to bring the new version), then restart the app.";
}

/**
 * Installed Amadeus versions per detected host, the newest one found, and a
 * plain statement of which hosts are behind and what refreshes each.
 */
export function detectHostVersions(options = {}) {
  const roots = resolveHostRoots(options.hostRoots ?? null, options.env ?? process.env, options.platform ?? process.platform);
  const hosts = [];
  for (const install of cachedInstalls(join(roots.claudeConfigDir, "plugins", "cache"), ".claude-plugin", claudeCliInstalledIndex(roots.claudeConfigDir))) {
    hosts.push({ host: "claude-code-cli", ...install });
  }
  for (const install of cachedInstalls(join(roots.codexHome, "plugins", "cache"), ".codex-plugin")) {
    hosts.push({ host: "codex", ...install });
  }
  for (const install of desktopInstalls(roots.appDataRoots)) hosts.push({ host: "claude-desktop-app", ...install });

  const newestVersion = newest([...hosts.map((host) => host.version), ...(options.runningVersion ? [options.runningVersion] : [])]
    .filter((version) => { try { parseSemver(version); return true; } catch { return false; } }));
  const listed = hosts.map(({ path, ...host }) => ({
    ...host,
    label: HOST_LABELS[host.host],
    marketplace: host.marketplace ?? null,
    location: displayLocation(path, roots),
    behind: newestVersion !== null && compareSemver(host.version, newestVersion) < 0,
    refresh: refreshStep(host.host, host.marketplace),
  }));
  const behind = listed.filter((host) => host.behind)
    .map((host) => `${host.label}${host.marketplace ? ` (${host.marketplace})` : ""} is on ${host.version}, behind ${newestVersion}. To refresh: ${host.refresh}`);
  const summary = !listed.length
    ? "No installed Amadeus copy was found in the known Claude Code, Codex or Claude desktop app folders."
    : behind.length
      ? behind.join(" ")
      : `Every detected Amadeus install (${listed.map((host) => host.label).join(", ")}) is up to date at ${newestVersion}.`;
  return { newestVersion, hosts: listed, behind, summary };
}
