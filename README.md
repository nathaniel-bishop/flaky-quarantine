# flaky-quarantine

Finds the flaky tests in your CI runs and quarantines them, so they stop failing builds while they wait to be fixed.
It is one command around your test command, with no server, no account and no dependencies; what it knows lives in
one JSON file on a branch of your repository.

![A job summary that lists one test as failed, quarantined and ignored](https://raw.githubusercontent.com/nathaniel-bishop/flaky-quarantine/main/docs/images/job-summary.png)

The summary of a job that passed although a test failed, because that test is quarantined. It is from the
[demo repository](https://github.com/nathaniel-bishop/flaky-quarantine-demo), where two tests are flaky on purpose, one
in Vitest and one in Playwright: its Actions tab shows each test found, quarantined and then ignored.

## Quick start

1. Make your test runner write a report flaky-quarantine can read ([Reports](#reports)).
2. Add `flaky-quarantine.json` at the repository's root, to start in observe mode:

   ```json
   { "autoQuarantine": false }
   ```

3. Run your tests through it in CI. With GitHub Actions, copy the workflow for your runner from
   [docs/examples](docs/examples). Anywhere else:

   ```sh
   npx flaky-quarantine run --report "reports/*.xml" --sha <commit> --branch <branch> --job <job name> -- npm test
   ```

   It needs Node 22 or newer.

4. Later, list what it found: `npx flaky-quarantine status`.

## Start in observe mode, then quarantine

A tool that changes exit codes should earn trust first. With `"autoQuarantine": false`, flaky tests are found and
listed by `flaky-quarantine status`, a run's log and job summary mark the failed tests that are proven flaky, and nothing is
ignored except the tests you put in `always`.

When the list looks right, remove the key (the default is `true`). From then on a failure of a quarantined test no
longer fails the run.

### Or quarantine by commit

A team that wants a person to decide each quarantine can stay in observe mode for good. flaky-quarantine still finds
the flaky tests, and what is quarantined is the `always` list in `flaky-quarantine.json`, changed in a pull request
like any other code:

```json
{
  "autoQuarantine": false,
  "always": ["src/cart.test.ts > cart > adds an item"]
}
```

A failed test that is proven flaky then still fails the run, and the log says
`proven flaky, not ignored: autoQuarantine is off`. This prints the proven ones as a list to paste into `always`:

```sh
npx flaky-quarantine status --json | jq '[.[] | select(.status == "flaky") | .id]'
```

What it costs: a flaky test keeps failing runs until that pull request merges, and it stays quarantined until
someone takes the line out. Nothing is released by itself after `days`, as it is with auto-quarantine on.

## What it does

**One definition.** A test is flaky when it has passed and failed on the same code. flaky-quarantine sees that two ways:

- the test runner retried a failed test and it passed, within one run;
- a job failed, was run again on the same code, and the test passed.

The same code is the same commit, or another commit with the same files (the same git tree). So a merge queue that
fails a pull request and passes it on a second try has shown a flaky test, though the two tries are two commits.

**Quarantine.** A test proven flaky keeps running, and its failures no longer fail the run. The run still fails if any
other test fails, or if the command fails with no failed test in its reports (a crash, a build error).

**Release.** A test with no flake for 14 days (`days`) is healthy again, on its own. A quarantined test that starts
failing every time on the stable branches (three times in a row in one job) is called broken and fails the run again:
that is a regression, not a flake.

## GitHub Actions

### Recommended: least privilege

The test jobs only read. They write what they saw (their observations) to an artifact, and one small job afterwards
records them all to the state branch. Only that job can push.

```yaml
permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24 }
      - run: npm ci
      - uses: nathaniel-bishop/flaky-quarantine@v0
        with:
          command: npm test
          report: reports/junit.xml

  flaky-quarantine:
    needs: test
    if: ${{ !cancelled() }} # it must run when the tests failed
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v7
      - uses: nathaniel-bishop/flaky-quarantine/record@v0
```

| Run action: input | Default | |
| --- | --- | --- |
| `command` | | The test command. Empty: read reports that are already there. |
| `test-outcome` | | For [tests in a step of their own](#tests-in-a-step-of-their-own): that step's outcome. |
| `report` | the config's `reports` | Report files to read, one glob per line. |
| `variant` | | What tells a matrix leg from the others, such as `node-${{ matrix.node }}`. |
| `mode` | `artifact` | `artifact`: upload what the run saw for the record action. `direct`: record from this job. |
| `github-token` | the job's token | Reads the quarantined tests through GitHub's API. Never given to the test command. |
| `state` | the state branch | [A state file of your own](#the-state-somewhere-else). |
| `config` | `flaky-quarantine.json` | The config file. |
| `working-directory` | `.` | Where to run, relative to the workspace. |

Its one output is `exit-code`, the exit code flaky-quarantine decided. The record action takes `config`, `state`
and `working-directory`.

| Job | Permissions |
| --- | --- |
| Tests, mode `artifact` | `contents: read` |
| Tests, mode `direct` | `contents: write` |
| Record | `contents: write` |

In a matrix, give each leg a `variant`; the operating system is told apart already. Two legs left alike fail at the
upload, because flaky-quarantine would take them for one job.

The test job reads the quarantined tests through GitHub's API, with the job's own token (`github-token`), so its
checkout needs no credentials: `persist-credentials: false` works. The test command does not get the token.

The actions are run by Node, with no shell of their own: on a Windows runner the test command runs as Node starts it
(through `cmd`), not inside Git Bash or WSL.

The record job does nothing on a pull request from a fork, whose token cannot write.

### Simple: one job

```yaml
permissions:
  contents: write # to push the state branch

steps:
  - uses: actions/checkout@v7
  - uses: actions/setup-node@v7
    with: { node-version: 24 }
  - run: npm ci
  - uses: nathaniel-bishop/flaky-quarantine@v0
    with:
      command: npm test
      report: reports/junit.xml
      mode: direct
```

Every test job can then push to the repository, which is why this is not the recommended setup.

### Tests in a step of their own

Where the test step has to stay as it is, let it fail without stopping the job, and give its outcome to the action:

```yaml
  - id: tests
    run: npm test
    continue-on-error: true
  - uses: nathaniel-bishop/flaky-quarantine@v0
    with:
      test-outcome: ${{ steps.tests.outcome }}
      report: reports/junit.xml
```

The job fails exactly as it would with `command`. Without `test-outcome` the action sees only the reports, and tests
that crashed without reporting a failed test would pass unnoticed.

### Other CI systems

The same commands work anywhere the job can push one branch. GitLab CI's variables are read as GitHub's are (that
is written, and not yet run on GitLab: see [Status](#status)); elsewhere `--sha`, `--branch` and `--job` say what
the run ran. They are needed: a run that nothing names is not recorded, and says so, because a failure in one job
and a pass in another would be taken for one flaky test. (That is also why a run on your own machine honours the
quarantine and records nothing.) For least privilege, run tests with `--observations <file>`, then
`flaky-quarantine record <file...>` in a job that can push.

The job that records pushes with git, so its checkout needs credentials that may push the state branch. A GitLab
job's own token may not, unless the project allows it to: give that job a project access token.

Under GitHub Actions without the action, a run with `--observations` reads the state through GitHub's API where
`FLAKY_QUARANTINE_TOKEN` holds a token, and with git otherwise. The test command does not get that variable.

### The state somewhere else

The state is one JSON file, and the git branch is only where flaky-quarantine keeps it unless told otherwise. With the
actions' `state` input, or `--state <file>` on the command line, it reads and writes a file you name instead. Getting
that file from your store and back is the workflow's part: a bucket, another repository, anything that holds a file.

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: npm ci
      # No file yet is an empty state.
      - run: aws s3 cp s3://my-bucket/flaky-quarantine/state.json "$RUNNER_TEMP/state.json" || true
      - uses: nathaniel-bishop/flaky-quarantine@v0
        with:
          command: npm test
          state: ${{ runner.temp }}/state.json

  flaky-quarantine:
    needs: test
    if: ${{ !cancelled() }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: aws s3 cp s3://my-bucket/flaky-quarantine/state.json "$RUNNER_TEMP/state.json" || true
      - uses: nathaniel-bishop/flaky-quarantine/record@v0
        with:
          state: ${{ runner.temp }}/state.json
      - run: aws s3 cp "$RUNNER_TEMP/state.json" s3://my-bucket/flaky-quarantine/state.json
```

No job then needs `contents: write`, and there is no state branch.

What you take on is the writing. flaky-quarantine does not lock a file of your own: two record jobs that run at once
both read the old file, and the one that uploads last overwrites what the other recorded. Nothing breaks, and what is
lost is one run's failures, which a flaky test will repeat. To lose nothing, let one record job run at a time, or
upload only where the stored file has not changed since it was read. The git branch does that by itself, which is
why it is the default.

## Reports

Each row was checked against a real report from that runner ([how](test/fixtures/reports/README.md)).

| Runner | Report to write | A pass on the runner's retry |
| --- | --- | --- |
| Vitest | flaky-quarantine's reporter: `reporters: ['default', ['flaky-quarantine/vitest', { outputFile: 'reports/flaky-quarantine.json' }]]` | Seen. (Vitest's own JUnit reporter writes it as a plain pass.) Tested with Vitest 5. |
| Playwright | `reporter: [['junit', { outputFile: 'reports/junit.xml', includeRetries: true, includeProjectInTestName: true }]]`. Without the project in the name, all projects share ids. | Seen. Tested with Playwright 1.66. |
| Jest | [jest-junit](https://github.com/jest-community/jest-junit) with the file in the id: see [the example](docs/examples/jest/jest.config.js). Its defaults leave the file out, so tests of one name in two files share an id. | Not seen: written as a plain pass. |
| pytest | `pytest --junit-xml=reports/junit.xml` | Not seen: pytest-rerunfailures writes it as a plain pass. |
| Go | `gotestsum --junitfile reports/junit.xml --rerun-fails=2 --packages ./...` with `"duplicatesAreRetries": true` | Seen, with that key. |
| Maven | Surefire, with `rerunFailingTestsCount` | Seen. |
| Gradle | The test-retry plugin with `reports.junitXml.mergeReruns = true`. In `src/test/resources/junit-platform.properties`, set `junit.jupiter.params.displayname.default = {displayName} [{index}] {argumentsWithNames}` before you start recording, or parameterized cases of different methods share ids. | Seen. |
| Mocha (11 or older) | mocha-junit-reporter with `jenkinsMode=true` and `includePending=true`. The file is never in the id, so tests of one name in two files share an id. | Not seen. |
| RSpec | rspec_junit_formatter | Not seen (rspec-retry). |
| .NET | JunitXml.TestLogger (checked with NUnit) | Not seen (NUnit `[Retry]`). |
| Anything else | JUnit XML. Retries are read from Surefire's `flakyFailure` / `flakyError` elements. | Seen where the runner writes those. |

Retries are optional, and "not seen" is not "not found": a flaky test is still found the first time someone reruns a
failed job on the same commit and it passes.

Two tests that share an id are treated as one, and the worse result stands.

## Commands

```
flaky-quarantine run [options] [-- <test command>]   run the tests; fail only on a failure that is not quarantined
flaky-quarantine record [options] <file...>          apply observation files to the state and save it
flaky-quarantine status [--json]                     list the tests that have failed or flaked lately
```

| `run` option | |
| --- | --- |
| `--report <glob>` | Report files to read (repeatable). Default: the config's `reports`. |
| `--observations <file>` | Do not write the state: write this run's observations to `<file>` for a later `record`. The job then needs only read access. |
| `--exit-code <n>` | Without a test command: the exit code of the test command, which ran in a step of its own. |
| `--variant <name>` | What tells this job from others of the same name, such as a matrix's Node version. |
| `--sha`, `--branch`, `--job` | The run's commit, branch and job, where the CI's environment does not say. |
| `--state <file>` | Keep the state in a local file instead of the git branch: [the state somewhere else](#the-state-somewhere-else). |
| `--dry-run` | Decide the exit code, record nothing. |
| `--config <file>` | Default: `flaky-quarantine.json`, where there is one. |

Without a test command, `run` reads reports that are already there, for a pipeline that runs its tests in a step of
its own. That step must then be allowed to fail, and its exit code given to `run`:

```sh
npm test; code=$?
npx flaky-quarantine run --exit-code $code
```

`run` then decides as if it had run the command: a crash with no failed test in the reports stays a failure. Without
`--exit-code` it sees only the reports, and such a crash passes unnoticed.

`record` takes the commit and branch from its own environment and accepts globs. It never fails a workflow over
bookkeeping: if it cannot save, it warns and exits 0. Only a usage error (no file given, a bad config) exits 2.

### Issues for quarantined tests

flaky-quarantine opens no issues. `status --json` prints each test with its `id`, `status`, `quarantined`, `flakes`,
`failures`, `last` and `url`, and a step of your own can do what your team wants with that. For example, an issue
for each quarantined test that has none, with GitHub's `gh` and `jq`:

```sh
npx flaky-quarantine status --json | jq -r '.[] | select(.quarantined) | .id' | while read -r id; do
  open=$(gh issue list --state open --search "in:title \"Flaky test: $id\"" --json number --jq length)
  [ "$open" = 0 ] && gh issue create --title "Flaky test: $id" --body "Quarantined as flaky by flaky-quarantine."
done
```

## Config

`flaky-quarantine.json` at the repository's root, found from any folder inside it. Every key is optional; these are
the defaults.

```json
{
  "reports": ["**/junit*.xml"],
  "stateBranch": "flaky-tests",
  "remote": "origin",
  "stableBranches": ["main", "master", "gh-readonly-queue/*"],
  "days": 14,
  "autoQuarantine": true,
  "maxFailures": 20,
  "always": [],
  "never": [],
  "duplicatesAreRetries": false
}
```

- `stableBranches`: where the code is meant to pass. One flake there proves a test flaky. Elsewhere it takes flakes
  on two branches, so that a pull request that makes a test flaky does not get it quarantined for everyone. A flake
  counts once per commit (or tree) and job; when its code is later seen on a stable branch (a fast-forward or a
  squash merge), it counts as that branch's.
- `days`: how long after its last flake a test stays quarantined.
- `autoQuarantine`: `false` for observe mode: find and list flaky tests, ignore nothing but `always`.
- `maxFailures`: a run with more failed or flaky tests than this is not recorded. That many at once is the machine or
  the commit, not the tests.
- `always`, `never`: test ids to quarantine or never quarantine, whatever is known of them. `*` matches anything.
- `duplicatesAreRetries`: read two test cases of one id in one suite as two tries of one test (a pass after a
  failure is a flake) instead of two tests. Only for runners that write each try as a test case of its own and cannot
  have two tests of one name in a suite, which is gotestsum's `--rerun-fails`. Elsewhere it can take a failing test
  and a passing one of the same name for one flaky test.

A test's id is its file or class, then its name: `src/cart.test.ts > cart > adds an item`. `flaky-quarantine status` prints
them.

## How it works

- **Only what goes wrong is kept.** A test that passes leaves no trace, so the state holds a few tests, most runs
  write nothing, and there is nothing to prune or host.
- **The state is a git branch,** unless you [keep it somewhere else](#the-state-somewhere-else). One file,
  `state.json`, on `flaky-tests`. Each change is a commit made with git's
  plumbing, so the working tree is never touched and the branch's log is the audit trail. Two jobs that write at once
  do not lose anything: a push that is not on top of the latest state is refused, and the job loads and tries again.
- **The same code is the same git tree.** The tree is read with git from the checkout, in the job that records. Where
  that checkout does not have the run's commit, only commits are compared.
- **It fails safe.** If the state cannot be read, nothing is quarantined but the config's `always`. If it cannot be
  written, the run's result stands and a warning says so.

The rules follow what the hosted services agree on: pass and fail on the same code as the definition, quarantine as
"runs, but ignored" rather than skipped, flaky kept apart from broken, and release after a quiet period.

## What this is not

- Not a service: no server, no account, no dashboard.
- No failure rates or analytics. Passes are not recorded, so there is no rate to show.
- No AI root-cause analysis. It says which tests are flaky, not why.
- No issues, tickets or chat messages. `flaky-quarantine status --json` lists what it knows for a script of your own:
  [an example](#issues-for-quarantined-tests).
- Not a test runner and not a retry tool. Your runner runs and retries the tests; flaky-quarantine reads what it reports.

## Compared with hosted services

[Trunk Flaky Tests](https://docs.trunk.io/flaky-tests/overview),
[BuildPulse](https://buildpulse.io/products/flaky-tests) and
[Datadog Test Optimization](https://docs.datadoghq.com/tests/flaky_management/) are services: your test results are
uploaded to them, and they keep the history. This is how their own documentation described them in December 2026.

| | flaky-quarantine | Trunk Flaky Tests | BuildPulse | Datadog Test Optimization |
| --- | --- | --- | --- | --- |
| Where the results are kept | A branch of your repository | Trunk | BuildPulse | Datadog |
| To set it up | Nothing to sign up for | An account and an API key | An API token | An API key |
| A test is flaky when | It passed and failed on the same code | The same, or by failure rates you set | The same, or by its failure rate | It passed and failed on the same commit |
| How a quarantined failure is ignored | Its command sets the exit code | Its command sets the exit code | It is a label: your pipeline reads the list and decides | Its test library, inside the test run |
| Dashboard, history, failure rates | No | Yes | Yes | Yes |
| Tickets and alerts | No: [a script of your own](#issues-for-quarantined-tests) | Jira, Linear, webhooks | Jira, GitHub issues, Slack | Jira, messages to code owners |
| Price | Free, MIT licence | Free up to 5 committers, then paid | Paid plans, after a trial | Priced per committer |

Choose one of them for failure rates, a dashboard, tickets opened for you, or one view over many repositories. Choose
flaky-quarantine for the quarantine alone, with nothing to sign up for, nothing to pay and no test results sent
anywhere.

## Status

New: first released in December 2026, version 0.x, and in use on a few repositories so far. The
[demo repository](https://github.com/nathaniel-bishop/flaky-quarantine-demo) shows it working in public.

- **Tested:** GitHub Actions on Linux, macOS and Windows runners, with Node 22 and 24. The Vitest reporter, with
  Vitest 5. Playwright 1.66, through its JUnit report. Every runner in [Reports](#reports), against a real report from
  it.
- **Not tested yet:** GitLab CI, where its variables are read but flaky-quarantine has never run. Vitest 3 and 4,
  which the package allows. Any runner but Vitest and Playwright from end to end in a CI job: for the others, only the
  reports were read.

If it does not work where you run it, please [open an issue](https://github.com/nathaniel-bishop/flaky-quarantine/issues).

## Known limits

- **A pass after a failure is seen; a failure after a pass is not.** A rerun of a job that passed is not evidence.
- **Other failures can hide behind a quarantined one.** When the only failed tests are quarantined, the exit code
  becomes 0, including for anything else the command failed on without a failed test (a coverage threshold, say).
- **Pull requests from forks cannot write the state.** Their runs honour the quarantine and record nothing.
- **A command given as several arguments is quoted for Windows' shell as well as it can be.** Elsewhere it is run with
  exactly those arguments. Where an argument holds quotes or `%`, give the command as one string.
- **Matrix jobs need telling apart.** A test that fails on Node 22 and passes on Node 24 is not flaky: pass
  `--variant` so the two are not taken for one job.

## Compatibility

`state.json` carries `"version": 1`. Within a major version of flaky-quarantine, changes to it are additive only, and a
newer flaky-quarantine reads the state an older one wrote. A change that is not additive comes with a new major version.

## Develop

See [CONTRIBUTING.md](CONTRIBUTING.md). Node 22 or later. MIT licence.
