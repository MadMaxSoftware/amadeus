# Amadeus 0.4.7 - Finished jobs stay clean and inside their limits

Amadeus 0.4.7 fixes finished jobs failing their last check with "Worker
repository is not clean", and stops test output and stray files from reaching
the project.

## Test-runner output never counts as a change

- **Removed before the check and the patch.** Test runners and language tools
  leave scratch output where they run. Before a finished job is checked and its
  patch captured, Amadeus removes that output: pytest temporary folders
  (whatever the worker named them), test caches such as `.pytest_cache`, and
  coverage data. It recognises them by the tools' own naming, on any project
  and any PC, and only ever removes files Git does not track. What was removed
  is recorded with the job's patch.
- **The saved patch holds only real project changes.**

## The check after a job accepts exactly that job's change

- After a Cursor or Claude job, the independent verification re-runs the Codex
  isolation acceptance on the finished workspace. That acceptance used to
  require an unchanged workspace, so every finished job with changes failed.
  It now accepts a workspace that holds exactly the job's captured patch and
  nothing else. Every isolation probe still runs unchanged.

## Files outside the goal's limits are held

- When a goal's constraints state path limits in plain words ("Only files under
  docs/rebuild/ and their tests"), each changed file is compared with them
  before anything is verified or applied. A change that reaches outside them is
  held, with a plain reason naming the files, and nothing is applied. The next
  attempt starts from the held change and only has to undo the stray files.

## Checked live on Windows

- A preserved Cursor job that had failed with "Worker repository is not clean"
  was re-verified without a new model run: 285 test-output files were dropped,
  its patch held only its 8 real changes, the isolation acceptance passed
  (1,508 paths around the worker probed, none readable), the project's own
  tests passed, and the one file outside the goal's limits was flagged.

## Privacy

Amadeus 0.4.7 contains no telemetry.
