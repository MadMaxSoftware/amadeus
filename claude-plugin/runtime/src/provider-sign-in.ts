/**
 * Preflight sign-in check for a subscription provider, before anything is
 * spent. It asks the provider's own CLI on the host (its status command, never
 * a model call) and never reads, copies or logs credentials: only the signed-in
 * yes/no leaves the call. When the sign-in looks expired, or the provider's last
 * attempt failed on sign-in, it gives the CLI one chance to refresh its own
 * sign-in (the provider's refresh command, or its status call). Only when that
 * fails does it report an auth failure, with one plain question for the owner.
 */
import { spawnSync } from "node:child_process";
import { PROVIDER_API_KEY_VARIABLES, type WorkerProviderDescriptor } from "./worker-providers.ts";

export type SignInState = "signed-in" | "refreshed" | "signed-out" | "unknown" | "not-installed";
export type SignInCheck = {
  provider: string;
  state: SignInState;
  detail: string;
  /** Set only for signed-out: the one thing the owner must do. */
  question: string | null;
  failureClass: "auth-sign-in" | null;
  modelInvoked: false;
};
type Run = (executable: string, args: string[], environment: NodeJS.ProcessEnv) => { status: number | null; stdout: string };

const defaultRun: Run = (executable, args, environment) => {
  const result = spawnSync(executable, args, { encoding: "utf8", shell: false, windowsHide: true, timeout: 30_000, env: environment });
  return { status: result.error ? null : result.status, stdout: String(result.stdout ?? "") };
};

function signedIn(provider: WorkerProviderDescriptor, result: { status: number | null; stdout: string }): boolean {
  if (provider.signInStatus?.signedIn === "exit-zero") return result.status === 0;
  try { return result.status === 0 && JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1) ?? "").loggedIn === true; }
  catch { return false; }
}

export function checkProviderSignIn(provider: WorkerProviderDescriptor, input: {
  executable: string | null; recentAuthFailure: boolean; environment?: NodeJS.ProcessEnv; run?: Run;
}): SignInCheck {
  const base = { provider: provider.id, question: null, failureClass: null, modelInvoked: false as const };
  if (!input.executable) return { ...base, state: "not-installed", detail: `${provider.label} is not installed.` };
  if (!provider.signInStatus) return { ...base, state: "unknown", detail: `${provider.label} has no supported sign-in status command; its sign-in is checked when it runs.` };
  // Never hand a paid-API variable to the provider, even for a status call.
  const environment = { ...(input.environment ?? process.env) };
  for (const variable of PROVIDER_API_KEY_VARIABLES) delete environment[variable];
  const run = input.run ?? defaultRun;
  const first = signedIn(provider, run(input.executable, provider.signInStatus.args, environment));
  if (first && !input.recentAuthFailure) return { ...base, state: "signed-in", detail: `${provider.label} reports it is signed in.` };
  // One chance for the CLI to refresh its own sign-in.
  // With a refresh command, run it and check again; otherwise the status call itself is the CLI's refresh path.
  if (provider.signInRefreshArgs) run(input.executable, provider.signInRefreshArgs, environment);
  const afterRefresh = signedIn(provider, run(input.executable, provider.signInStatus.args, environment));
  if (afterRefresh) {
    return { ...base, state: "refreshed", detail: input.recentAuthFailure
      ? `${provider.label}'s last attempt failed on sign-in; its own status call refreshed and confirmed the sign-in.`
      : `${provider.label}'s sign-in had lapsed; its own status call refreshed it.` };
  }
  return { ...base, state: "signed-out", failureClass: "auth-sign-in",
    detail: `${provider.label} is not signed in, and its own refresh did not restore the sign-in.`,
    question: `${provider.label} is not signed in for Amadeus. Please run "${provider.loginCommand}" in a terminal, sign in with your subscription, then reply "continue".` };
}
