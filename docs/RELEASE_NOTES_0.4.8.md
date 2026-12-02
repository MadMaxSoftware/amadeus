# Amadeus 0.4.8 - Stronger models only when the work needs them

Amadeus 0.4.8 stops failures that are not the model's fault from costing a
stronger model, steps routing back down after an escalated step, and keeps a
verified change that only strayed outside its write limits instead of redoing
it.

## Every failed attempt is classified before the next route is chosen

- Each failure is recorded as one of: coordinator defect, environment or
  configuration, provider sign-in, sandbox or isolation, provider outage or
  usage limit, model work quality, unclear task, or scope mismatch.
- Only a model-quality failure raises the tier, and only for the next step.
  Outages and usage limits move sideways to another provider at the same tier.
  Coordinator, configuration, sign-in and sandbox failures retry the same
  cheapest route.
- The "attempts in a row failed, ask the owner" pause counts only model and
  task failures. The same non-model problem repeating stops with its plain
  cause instead of looping.

## Escalation lasts one step

- After an escalated step passes, the next step starts again from the cheapest
  capable route. Consecutive strong steps are capped, and the top tier is used
  only after a model-quality failure on the workhorse tier or an owner pin.
- An escalated step is asked to do the diagnosis, design and change plan and
  hand routine implementation back to the cheapest route. Every route records
  why it went up, sideways or down.

## Preflight before spending

- Saved worker settings that point into an older or removed Amadeus install
  are migrated to the running copy when they are loaded.
- Each provider's sign-in is checked with its own status command (never by
  reading credential files); a lapsed sign-in gets one chance to refresh, and
  only then is the owner asked one plain question. `preflight_goal` shows both.

## Write limits

- Paths in a goal's boundaries are read without trailing sentence punctuation,
  brackets, quotes or backticks; lists and dotted names such as `.gitignore`
  are read correctly. Explicit `writableWorkspacePaths` replace the prose, and
  `delegate_work` and `start_work` show the limits that will be enforced.
- A verified change that touches files outside the limits is a scope
  mismatch: it is kept, no model runs again, and one line names the
  difference. `apply_held_patch` applies that same patch, optionally widening
  the limits. A difference of only punctuation, separator or letter case is
  reported as a likely parsing error.
- New hidden folders of worker notes that the task never named are left out
  of the patch.

## Verification, completion and queued goals

- Project test checks get a short temporary folder of their own on every
  system. With no test policy declared, Amadeus suggests one and tries it on an
  unchanged copy first; it never blocks a patch.
- "Complete" must account for the last gap an earlier step recorded, or the
  goal stays open for one completion check; the completion audit flags any gap
  that was never accounted for.
- A goal queued behind another now starts on its own when that goal finishes,
  even when the first goal changed project files.

## Smaller status replies and version visibility

- Status and wait replies return only what changed since the last cursor,
  with errors cut to their first line; full history comes with
  `includeTechnical`.
- `amadeus_lifecycle_status` lists the installed version in each host it finds
  and says which is behind and how to refresh it.

## Privacy

Amadeus 0.4.8 contains no telemetry.
