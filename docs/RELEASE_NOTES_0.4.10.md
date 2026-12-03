# Amadeus 0.4.10 - Finished work is kept, and updates stay small

Amadeus 0.4.10 keeps a worker's verified changes even when its final receipt
has a problem, flags new code that only its own tests use, and makes progress
updates much smaller.

## A receipt problem no longer loses a finished iteration

- An unknown field inside a nested receipt object (`recovery`, `hostHandoff`,
  `nextRoute`) is kept as a note with a warning and never acted on. The known
  fields are still checked strictly: a missing required field, a wrong type
  or a wrong value still rejects the receipt.
- When a receipt really is invalid, the change the worker left in its
  workspace is verified and held for approval instead of ending as
  "uncertain". The worker's claims are shown as unverified. `apply_held_patch`
  applies it with no new model run, and the goal then continues so a worker
  checks those claims against the project.
- The worker prompt states the exact receipt schema, including the fields each
  nested object allows.

## New code reached only by its own tests is reported

- For each source file a change adds, Amadeus looks for the files that import
  it. When only test files do, the completion audit says "new code reached
  only by its own tests: <path>" and marks the related claims unverified.
  This is a report, not a gate.
- The scan covers JavaScript/TypeScript, Python and Go. Files in other
  languages are reported as "not checked", never as passing.

## Compact progress updates are compact

- `wait_for_work_update` in compact mode (the default) no longer repeats the
  task text. What remains is sent as "same as task", "unchanged", or only its
  new text.
- Economics, usage and work allocation appear only when they changed since
  the caller's cursor.
- Non-terminal updates stay under about 2 KB; longer text is cut to its first
  line with a pointer to `work_status` with `includeTechnical:true`.

## Privacy

Amadeus 0.4.10 contains no telemetry.
