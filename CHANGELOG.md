# Changelog

All notable changes are written here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- README: a picture of a job summary, and a link to a demo repository where one test is flaky on purpose.
- README: a comparison with the hosted services (Trunk Flaky Tests, BuildPulse, Datadog Test Optimization).
- Tested with Playwright 1.66 from end to end, in the demo repository. No change in the tool.

## [0.3.1] - 2026-12-14

### Added

- README: quarantine by commit, for a team that wants a person to decide each quarantine. Nothing new in the tool:
  observe mode and the `always` list, said as a way to work.
- README: a Status section that says what is tested (GitHub Actions on three systems, Node 22 and 24, Vitest 5) and
  what is not yet (GitLab CI, Vitest 3 and 4).

### Changed

- The run action is named `flaky-quarantine` (it was `flaky-quarantine run`), and described by what the tool does.
  Nothing changes for a workflow that uses it.

## [0.3.0] - 2026-12-13

### Added

- The `state` input of both actions: a state file of the workflow's own, as `--state` is on the command line, for a
  store that is not the git branch. The README says how, and what the workflow then takes on.
- `flaky-quarantine --version`, and `flaky-quarantine help`.

### Changed

- The state's commits are authored by `github-actions[bot]`, not by an address made of a GitHub user name that
  nobody had registered.
- The actions use `upload-artifact` and `download-artifact` by commit, not by tag.
- A release makes the GitHub release and moves the major tag itself, and refuses a `dist/` that is not what the
  source builds. It publishes from an environment that takes only version tags.

### Removed

- The `issues` config and the GitHub issues it opened and closed. It was the only part that wrote anywhere but the
  state, and closing an issue by hand changed what was quarantined. `status --json` lists the tests for a script of
  your own; the README has an example. A config that still has the key is read as before, without it. Issues the
  tool opened stay open: close them by hand. The record action's `github-token` input goes with it.

### Fixed

- A test named `constructor`, `toString` or `__proto__` (with no file or class before it) no longer ends `run` with
  an error, and is recorded like any other.
- A mistake in the config's JSON names the file. A negative `days` or `maxFailures` is refused, and a `$schema` key
  is left alone.

## [0.2.0] - 2026-12-13

### Added

- Two commits with the same files (the same git tree) are the same code. A test that fails in a merge queue and
  passes when the pull request is queued again is found flaky, and a flake on a pull request counts as the stable
  branch's when a squash merge puts the same files there. The state's events gain an optional `tree`; a state
  written by 0.1.0 is read as before, and 0.1.0 reads this one.
- The run action's `github-token` input (the job's own token by default), and `FLAKY_QUARANTINE_TOKEN` for
  `run --observations`: the quarantined tests are read through GitHub's API, so a test job whose checkout keeps no
  credentials (`persist-credentials: false`) can read them. The test command does not get the token.

### Changed

- The two actions are run by Node, with no shell: their steps no longer need `bash`, which on a Windows runner is
  Git Bash, or WSL, and had the test command run inside it. What the steps did in shell is `src/action.ts`, with
  tests.
- The run action fails in the step that ran the tests, not in a step after the upload.

## [0.1.0] - 2026-12-13

### Added

- `flaky-quarantine run`: runs a test command, reads its JUnit XML and flaky-quarantine JSON reports, and fails only on failures
  of tests that are not quarantined. Records failures and flakes in `state.json` (`version: 1`) on the `flaky-tests`
  branch.
- Flaky detection two ways: a pass on a retry within a run, and a pass and a failure of one test on the same commit
  in one job. A flake whose commit is later seen on a stable branch counts as that branch's.
- Quarantine of proven flaky tests, release after `days` without a flake, and `broken` for a quarantined test that
  fails every time on the stable branches.
- Observe mode (`"autoQuarantine": false`): find and list flaky tests, ignore nothing but `always`.
- `run --observations <file>` and `flaky-quarantine record <file...>`, so test jobs need only read access.
- `issues` config: one GitHub issue per newly quarantined test, closed when the test has been quiet for `days`;
  closing it by hand releases the test.
- `flaky-quarantine status [--json]`.
- `flaky-quarantine/vitest`: a Vitest reporter that keeps a pass on a retry as flaky, and writes a file that could not be
  loaded and a suite whose hook threw as failures.
- `duplicatesAreRetries` config: read repeated test cases of one id as tries of one test, for gotestsum
  `--rerun-fails`.
- Reports checked against real output of ten runners (`test/fixtures/reports/`).
- GitHub Actions: the run action (`action.yml`) and the record action (`record/action.yml`).
- `run --exit-code <n>`, and the run action's `test-outcome` input: for tests that ran in a step of their own, the
  same decision as for a wrapped command, so that a crash with no failed test in the reports stays a failure.
