# Amadeus 0.4.6 - Cursor works inside the sandbox

Amadeus 0.4.6 makes Cursor a working provider under the default-deny sandbox
that 0.4.5 introduced. In 0.4.5 Cursor was found but declined on Windows,
because its sign-in could not be reached inside the sandbox. It now signs in
once for Amadeus, and its jobs run inside the same fence as Codex and Claude.

## Cursor gets its own sign-in for Amadeus

- **One sign-in, kept apart from yours.** Run `node scripts/cursor-sign-in.mjs`
  in the Amadeus plugin folder. Cursor's own `agent login` runs inside a
  worker sandbox and prints a sign-in link; approve it in your browser. The
  sign-in is stored in Amadeus's own Cursor folder, the only place a Cursor
  worker can read and renew it. Your own Cursor sign-in is never read or
  copied.
- **Signing out.** `node scripts/cursor-sign-in.mjs --sign-out` removes the
  Amadeus session; you can also revoke it from your Cursor account.
- **Routing.** Cursor is offered work only after it says, inside a real
  sandbox, that it is signed in for Amadeus (per Cursor version, re-checked
  weekly). Until then the router gets a plain reason naming the sign-in
  command, and the other providers take the work.
- **Where it is kept.** On Windows the sandbox cannot write inside the
  application-data area even where it is granted, so Amadeus's Cursor folder
  is `~/.amadeus/providers/cursor`, beside the worker programs. Elsewhere it
  stays in the Amadeus state folder.

## Cursor jobs run inside the fence

- **File edits work.** Amadeus's Cursor path helper had dropped a function
  Cursor calls before every write, so Cursor refused every edit as
  "blocked by permissions configuration". It is kept now.
- **Shell commands work.** On Windows a Cursor worker runs commands in
  PowerShell, the job shell Amadeus grants there. Git Bash cannot start inside
  the sandbox, and Cursor otherwise picks it when it is installed.
- **Stopped completely on timeout.** A short sandboxed Cursor command (the
  sign-in check, sign-in, sign-out) that runs too long is now stopped with its
  whole process tree. Before, only the sandbox wrapper was stopped and Cursor
  kept running.

## Checked live on Windows

- Cursor signed in for Amadeus through the sandbox, and confirmed it from
  inside the sandbox.
- A real Cursor job created a file and ran `git status` inside the fence; the
  one-file change came back as a patch (about 30 seconds).
- Cursor's isolation check still passes: 1,508 paths around the worker were
  probed and none was readable, and Cursor starts inside the fence.

## Privacy

Signing in uses Cursor's own sign-in flow with Cursor, and runs only when you
start it. Cursor keeps the resulting session in Amadeus's Cursor folder until
you sign it out or revoke it. Amadeus itself records only a yes/no per Cursor
version. Amadeus 0.4.6 contains no telemetry.
