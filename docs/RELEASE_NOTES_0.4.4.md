# Amadeus 0.4.4 - macOS and Linux, and a gated local-model route

Amadeus 0.4.4 runs on macOS and Linux as well as Windows, and finishes the
route that lets a local model on your own computer take routine work. Most of
this release is a community contribution (#4), with safety corrections added
after review (#5).

## macOS and Linux

- **Starts when installed through a symlink.** On macOS the install folder is
  often reached through a link (`/var` is `/private/var`). Amadeus's server and
  workers used to exit silently there; they now start.
- **Worker safety checks work with forward slashes.** A worker folder inside
  your project is refused whichever slash style the path uses.
- **Verification and worker shutdown.** Checks run through `/bin/sh` where
  there is no PowerShell, npm is found where macOS and Linux install it, and
  stopping a worker also stops the programs it started.
- **Codex is found.** Amadeus finds the Codex command and its model list in
  your home folder.
- **A lighter safety record.** On macOS and Linux the record of a worker's
  safety boundary is taken from folder ownership and permissions. It is a
  lighter check than the Windows one, and the record now says so.

## Local models

- **A qualified local model can take routine work.** It must be on this
  computer, answer right now, and pass three small coding tasks
  (`npm run amadeus:qualify-local`) within the last 14 days.
- **Your approval still decides.** It also needs the provider approved and
  enabled by you, qualified in your provider registry, and the pilot gate
  open. On the stable channel the gate is closed, so no local model gets work
  in this release unless you deliberately switch to the experimental pilot.
- **Code the model writes is fenced in.** During qualification, the model's
  answers are checked inside Node's permission model: they can read only their
  own task folder, and cannot write files, start programs or see your tokens
  and settings.
- **Quality-first routing option.** With `"routingPolicy": "quality-first"` in
  the worker config, complex work goes to the top tier and other model work
  to the workhorse tier at high effort, a qualified local model takes routine
  implementation, and a failed local attempt moves to the strongest
  subscription tier.

## Other changes

- A failed Grok attempt is avoided on retry, like the other providers.
- The packaged file list is sorted by the build, so it is the same on every
  operating system.

## Upgrading

- **Codex / ChatGPT desktop:** `codex plugin marketplace upgrade amadeus`,
  then restart the app.
- **Claude Code:** `claude plugin update amadeus@amadeus`, then restart it.
- **Claude desktop app:** chats there use a copy synced to your claude.ai
  account, separate from Claude Code's. It updates after claude.ai has synced
  the new version; restart the app to pick it up.

See [UPDATE.md](UPDATE.md) for consent-based update checks.
