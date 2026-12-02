/**
 * What preflight_goal shows about each route before anything is spent: saved
 * worker configs whose runtime paths would be migrated (a dry run; the next
 * dispatch heals the files), and each installed provider's sign-in as its own
 * CLI reports it. No model call, no credential read.
 */
import { resolveCodexExecutable } from "./codex-adapter.ts";
import { findClaudeExecutable, findGrokExecutable } from "./portable-runtime.ts";
import { checkProviderSignIn, type SignInCheck } from "./provider-sign-in.ts";
import { loadWorkerConfig, type RuntimePathChange } from "./runtime-paths.ts";
import { WORKER_PROVIDERS, type SubscriptionModelProvider } from "./worker-providers.ts";

export type RoutePreflight = {
  runtimePaths: Array<{ config: string; changes: RuntimePathChange[] }>;
  signIn: SignInCheck[];
  /** One plain question per provider that needs the owner; empty when none does. */
  questions: string[];
};

export function routePreflight(input: {
  configs: Array<{ name: string; path: string }>;
  /** Providers whose newest attempt in this goal failed on sign-in. */
  recentAuthFailures?: SubscriptionModelProvider[];
  executables?: Partial<Record<SubscriptionModelProvider, string | null>>;
  checkSignIn?: typeof checkProviderSignIn;
  runtimeDir?: string;
}): RoutePreflight {
  const runtimePaths = input.configs.map(({ name, path }) => ({ config: name,
    changes: loadWorkerConfig(path, { write: false, runtimeDir: input.runtimeDir }).changes }))
    .filter((entry) => entry.changes.length > 0);
  const located: Record<SubscriptionModelProvider, () => string | null> = {
    "codex-chatgpt-signin": () => { const found = resolveCodexExecutable(); return found || null; },
    "claude-subscription-signin": () => findClaudeExecutable(),
    "grok-subscription-signin": () => findGrokExecutable(),
  };
  const check = input.checkSignIn ?? checkProviderSignIn;
  const signIn = WORKER_PROVIDERS.map((provider) => check(provider, {
    executable: input.executables && provider.id in input.executables ? input.executables[provider.id] ?? null : located[provider.id](),
    recentAuthFailure: (input.recentAuthFailures ?? []).includes(provider.id),
  }));
  return { runtimePaths, signIn, questions: signIn.flatMap((result) => result.question ? [result.question] : []) };
}
