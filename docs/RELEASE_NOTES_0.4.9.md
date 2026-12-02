# Amadeus 0.4.9 - A goal's own checks decide "complete"

Amadeus 0.4.9 no longer accepts a worker's word that the commands a goal names
passed. It runs them.

## The commands a goal names are run before "complete" is accepted

- When doneWhen or the task names runnable commands, written as code spans or
  plainly ("pytest docs/rebuild -q", "go test ./..."), Amadeus extracts them.
- When a worker reports the goal complete, each one runs in the isolated
  workspace with the same rules as declared test checks: inside the sandbox,
  no network, a short temporary folder of its own and a time limit.
- Each outcome is compared with what the goal says it should be: passes,
  prints a given text, or refuses with a message naming a given text. Pass or
  fail per command is recorded with the verify step and in the completion
  audit.
- Only the project's own tools and interpreters run: Python scripts and test
  modules, pytest, the project's npm, pnpm or yarn scripts, node scripts, and
  go, dotnet and cargo test or build. Shell operators, paths outside the
  project, inline code, package downloads and scripts the project does not
  contain are never run.

## Shown before work starts

- `delegate_work` lists the commands Amadeus will run and what each must do,
  plus any it will not run with the reason, so the wording can be corrected
  first.

## A named check that does not hold keeps the goal open

- If any named check fails or cannot run, "complete" is not accepted and the
  change is not applied. The goal continues with a same-scope recovery that
  quotes the failing command and its first error line, starting from the
  rejected change rather than redoing it.

## Unverified "no data" claims are shown

- When a worker completes a goal while reporting that a measure had no data,
  each such statement is listed as unverified in the completion audit, so the
  result is not shown as a clean complete.

## Privacy

Amadeus 0.4.9 contains no telemetry.
