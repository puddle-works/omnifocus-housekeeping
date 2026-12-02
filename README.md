# OmniFocus housekeeping CLI

Report the on-hold OmniFocus projects untouched for more than a number of days, without changing anything.

## For the user

Your builder will give you a one-line command to run it. It asks for the values below.

| What to enter | Kind | Default |
|---|---|---|
| An on-hold project untouched for more than this many days (24-hour periods) is reported as stale. | integer, 0 or more | `90` |

**You get:** A list of the stale on-hold projects, each with its name, OmniFocus ID and days since it last changed, most stale first. With none, the answer is exactly "OmniFocus has nothing to tidy."

Or ask the router: "omnifocus housekeeping report" or "what needs tidying in
omnifocus". Both use 90 days.

It only reads OmniFocus. It never drops, deletes, edits or moves anything.

What counts:

- **On hold:** the project is on hold, and so is every folder it is in. An
  on-hold project inside a dropped folder counts as dropped, and is left out.
  Active, completed and dropped projects are never reported.
- **Untouched:** more than N × 24 hours since OmniFocus last changed the
  project. Changing a task inside it counts: OmniFocus moves the project's
  modification date with it. On 2026-12-02, no task in any of 54 projects was
  newer than its project.
- **Days** are whole days, rounded down.

Before the first run:

- OmniFocus should be open. If it has to start up, the read may take longer
  than the 8 s it is allowed, and the run says so.
- macOS asks once whether the program running it may control OmniFocus
  (System Settings > Privacy & Security > Automation). That is whichever runs
  swamp: Terminal for a run by hand, the desk's swamp service for the router.
  Until it is allowed, the run fails with "Not authorized to send Apple events
  to OmniFocus".

## For the builder

Built by puddleworks-factory from the app spec `omnifocus-housekeeping`.
It reads every project with one `osascript` (JavaScript for Automation) call,
five bulk property reads, and filters in TypeScript. See [CLAUDE.md](CLAUDE.md) for the bounded purpose and what is out of scope.

Spec: [where it was agreed](http://127.0.0.1:3002/requests/f69e315a-7fb1-4194-a902-0361fc0aef3b), version 2, hash `48eb4509933853b6356bd5bad02235b8dce34c325e5f98c5abd41e0d4205f2d5`.

- Extension: `@puddleworks/omnifocus-housekeeping` in `extensions/models/omnifocus_housekeeping.ts`
- Entry point: workflow `@puddleworks/omnifocus-housekeeping` in
  `workflows/workflow-omnifocus-housekeeping.yaml`
- Delivery method: `packaged_script`

Create the model instance the workflow runs:

```bash
swamp model create @puddleworks/omnifocus-housekeeping omnifocus-housekeeping-model
```

Run it:

```bash
swamp workflow run @puddleworks/omnifocus-housekeeping
swamp workflow run @puddleworks/omnifocus-housekeeping --input staleDays=30
```

Test it:

```bash
DENO=$(swamp doctor extensions --json | jq -r '.denoPath')
$DENO check extensions/models/omnifocus_housekeeping.ts
$DENO test --allow-read extensions/models/
```

CI (`.github/workflows/ci.yml`) runs the tests and a publish dry run. The
dry run needs two repository secrets, `SWAMP_API_KEY` and
`SWAMP_SIGNIN_TOKEN`: `swamp auth token create` prints both.
