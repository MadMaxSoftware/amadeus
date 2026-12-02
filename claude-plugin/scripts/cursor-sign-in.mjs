#!/usr/bin/env node
/**
 * Sign Cursor in for Amadeus (or out, with --sign-out).
 *
 * Amadeus keeps its own Cursor sign-in, separate from yours: Cursor's own
 * `agent login` runs once inside the same sandbox a Cursor worker runs in, so
 * the sign-in is stored in Amadeus's Cursor folder, the only place a Cursor
 * worker can reach. Your own Cursor sign-in is never read or copied.
 *
 * Cursor prints a sign-in link; open it and approve the sign-in in your
 * browser. Then Amadeus asks Cursor, inside the sandbox, whether it is signed
 * in, and Cursor becomes available to the router.
 *
 * Usage: node scripts/cursor-sign-in.mjs [--sign-out]
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildProductionPaths } from "./amadeus-runtime.mjs";

const signOut = process.argv.includes("--sign-out");
const paths = buildProductionPaths();
const { signCursorInForAmadeus } = await import(pathToFileURL(join(paths.coordinatorRoot, "src", "cursor-detection.ts")).href);

try {
  if (!signOut) console.log("Signing Cursor in for Amadeus. Open the link Cursor prints below and approve the sign-in in your browser.\n");
  const result = await signCursorInForAmadeus(paths.stateRoot, signOut ? "logout" : "login");
  if (signOut) {
    console.log(result.signedIn ? "\nCursor still reports a sign-in for Amadeus." : "\nCursor is signed out for Amadeus and will not take work.");
  } else {
    console.log(result.signedIn
      ? `\nCursor ${result.version} is signed in for Amadeus and can now take work inside the sandbox.`
      : result.timedOut
        ? "\nThe sign-in link expired after 15 minutes. Run this again and approve the sign-in in your browser."
        : "\nCursor did not finish signing in for Amadeus. Run this again and approve the sign-in in your browser.");
  }
  process.exitCode = result.signedIn === signOut ? 1 : 0;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
