# Amadeus 0.4.5 - default-deny workers

Amadeus 0.4.5 changes how every worker is fenced. On some computers no worker
could start at all, because the old fence let workers read whole folders it
was meant to block. Workers now start from "nothing is readable" and get only
what their job needs.

## Why

Development workers used to run under "read everything, then deny a list of
folders". On Windows, a deny under that read-everything baseline is not
enforced for folders that get their access through inherited permissions. So
whichever application folders happened to inherit those permissions stayed
readable, and Amadeus's own isolation check (correctly) refused to start the
worker. Development workers could also read the main project and its history.

## One rule for every worker

- **Default deny for Codex, Claude and Cursor, in every mode.** A worker can
  read and write its own copy of the project and its runtime folder, and read
  its provider's program, its sign-in file, and the tools its job needs.
  Everything else is denied: other projects, the main project and its history,
  your private and application folders, and credentials.
- **Tools found by rule.** The tools a job needs come from the project's own
  files (package manifests and `.amadeus/verify.json`) and are found on PATH,
  so this works the same on any computer. A grant is never the home folder or
  anything above it, the project, the evidence folder, or another job.
- **A check that does not depend on folder names.** The isolation check lists
  whatever exists around the worker (your home folder three levels deep, the
  folders beside the worker, project and evidence folder, and freshly made
  random folders) and requires every one outside the grants to be unreadable.
  The project and the isolation record must be unreadable too, and the
  provider's own program must start inside the fence. Files Windows itself
  makes readable to every sandboxed app are reported separately.

## Making workers run under the stricter rule

- **Claude** renews its own sign-in on your computer before each job, because
  the worker may read its sign-in file but not rewrite it.
- **Worker programs** are copied under `~/.amadeus/worker-runtimes`, because
  the Windows sandbox could not start programs from the application-data area.
- **Git and Node** get settings that work when the folders above the worker
  cannot be read; Codex workers get their own temporary folder.

## Cursor

- **Found without a config file**, from the Cursor command line and its own
  sign-in check.
- **Refused with a plain reason when it cannot sign in inside the fence.**
  Before Cursor is offered work, Amadeus asks it, inside a real sandbox,
  whether it is signed in (once per version, re-checked weekly). Where its
  sign-in is kept somewhere a fenced worker must not reach, such as the
  system credential store, Cursor is declined and the work goes to another
  provider. Cursor never runs unfenced.

## Known limits

- In Windows `cmd`, `cd /d <full path>` prints "Access is denied", because the
  folders above the worker cannot be listed. Workers start in their own folder
  and carry on.
- Claude's sign-in file also holds its MCP connector sign-ins, so a Claude
  worker can read those.
