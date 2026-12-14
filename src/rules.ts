// The rules, as pure functions of the state, a run's results and the time.
//
// One definition: a test is flaky when it has passed and failed on the same code. That is seen two ways: the runner
// retried a failed test and it passed (`flaky` in the run's results), or a job that failed is run again on the same
// code and the test passes. The same code is the same commit, or another commit of the same files: the same git tree,
// as a merge queue makes when it tries a pull request again. Only what goes wrong is kept, so the state stays small
// and most runs write nothing.
import { matches, type Config } from './config.js';
import type { Results } from './results.js';

export interface Event {
  /** When, as an ISO date. */
  at: string;
  /**
   * `flaky`: passed and failed on the same code. `failed`: failed, with no pass on that code yet. `passed`: a pass on a
   * stable branch that followed a failure there in the same job, kept only to end a run of failures.
   */
  kind: 'flaky' | 'failed' | 'passed';
  sha: string;
  /** The commit's git tree: its files. Not in an event written before 0.2.0, or where git could not say. */
  tree?: string;
  branch: string;
  /** The job that ran it: a pass counts against a failure only within one job, never across platforms. */
  job: string;
  url?: string;
}

/** A GitHub issue: the one opened for a quarantined test, with config `issues`. */
export interface Issue {
  number: number;
  url: string;
}

export interface TestRecord {
  events: Event[];
  issue?: Issue;
}

export interface State {
  version: 1;
  /** By test id: the tests that have failed or flaked lately. A test that only passes is not here. */
  tests: Record<string, TestRecord>;
}

/** Where and what a run ran. */
export interface Run {
  sha: string;
  /** The commit's git tree, where git can say: two commits of one tree are the same code. */
  tree?: string;
  branch: string;
  job: string;
  url?: string;
}

/**
 * `flaky`: proven to pass and fail on the same code. `broken`: flaky before, now failing every time on the stable
 * branches, which is a regression to fix and not one to hide. `watching`: has failed, with no proof it is flaky.
 */
export type Status = 'flaky' | 'broken' | 'watching';

const DAY = 24 * 60 * 60 * 1000;
/** How long a failure on a branch in development waits for a rerun to prove it flaky. */
const PENDING_DAYS = 3;
/** This many failures in a row in one job on the stable branches, and a flaky test is broken. */
const BROKEN_AFTER = 3;
const MAX_EVENTS = 30;

/**
 * An object to keep things by test id in. It has no prototype: a test may be named `constructor` or `__proto__`,
 * which an ordinary object answers to before anything is put in it.
 */
export const byId = <T>(from: Record<string, T> = {}): Record<string, T> => Object.assign(Object.create(null), from);

export const emptyState = (): State => ({ version: 1, tests: byId() });

/**
 * The state without what has aged out: events past their time, and tests with no failure or flake left. A test's
 * flakes age out together, `days` after the last of them: while it still flakes anywhere, what proved it flaky stands.
 */
export function prune(state: State, config: Config, now: Date): State {
  const next = emptyState();
  const age = (at: string): number => (now.getTime() - Date.parse(at)) / DAY;
  for (const [id, test] of Object.entries(state.tests)) {
    const lastFlake = test.events.findLast((event) => event.kind === 'flaky');
    const flaking = lastFlake !== undefined && age(lastFlake.at) <= config.days;
    const events = test.events.filter((event) => {
      if (event.kind === 'flaky') return flaking;
      const pending = event.kind === 'failed' && !matches(config.stableBranches, event.branch);
      return age(event.at) <= (pending ? Math.min(PENDING_DAYS, config.days) : config.days);
    });
    // Copies: what is made of the result never writes into the state it was made from. A test that goes takes its issue
    // with it: that is how the issue is known to be closed.
    if (events.some((event) => event.kind !== 'passed')) {
      next.tests[id] = { events: events.map((event) => ({ ...event })), ...(test.issue ? { issue: { ...test.issue } } : {}) };
    }
  }
  return next;
}

/** A test's status, from its events (already pruned). */
export function classify(events: readonly Event[], config: Config): Status {
  const stable = (event: Event): boolean => matches(config.stableBranches, event.branch);
  const flakes = events.filter((event) => event.kind === 'flaky');
  // One flake where the code is meant to pass, or flakes on two branches: one branch's own change is not the cause.
  const proven = flakes.some(stable) || new Set(flakes.map((event) => event.branch)).size >= 2;
  if (!proven) return 'watching';
  // Broken: in one job, the latest events on the stable branches are all failures. Job by job, so that a pass on one
  // platform does not hide a test that now fails every time on another, and one commit failing on three is no run.
  const onStable = events.filter(stable);
  const broken = [...new Set(onStable.map((event) => event.job))].some((job) => {
    const latest = onStable.filter((event) => event.job === job).slice(-BROKEN_AFTER);
    return latest.length === BROKEN_AFTER && latest.every((event) => event.kind === 'failed');
  });
  return broken ? 'broken' : 'flaky';
}

/** Whether a test is quarantined on its own evidence, as opposed to by the config's `always`. `state` is pruned. */
export function autoQuarantined(id: string, state: State, config: Config): boolean {
  const test = state.tests[id];
  return config.autoQuarantine && !matches(config.never, id) && test !== undefined && classify(test.events, config) === 'flaky';
}

/** Whether a test's failures are ignored. `state` is pruned. */
export function quarantined(id: string, state: State, config: Config): boolean {
  if (matches(config.never, id)) return false;
  return matches(config.always, id) || autoQuarantined(id, state, config);
}

export interface Verdict {
  /** Failed, and fails the run. */
  failed: string[];
  /** Failed, quarantined: ignored. */
  ignored: string[];
  /** Passed only on a retry. */
  flaky: string[];
}

/** What a run's results come to, given what is quarantined. `state` is pruned. */
export function gate(results: Results, state: State, config: Config): Verdict {
  const verdict: Verdict = { failed: [], ignored: [], flaky: [] };
  for (const [id, outcome] of results) {
    if (outcome === 'flaky') verdict.flaky.push(id);
    else if (outcome === 'failed') (quarantined(id, state, config) ? verdict.ignored : verdict.failed).push(id);
  }
  return verdict;
}

/**
 * A run's exit code. The test command's own (`ran`), but 0 where it failed and every failed test is quarantined: a
 * failure with no failed test in the reports (a crash, a build error) stays a failure. Where the command's exit code is
 * not known (`undefined`), the reports alone decide.
 */
export function exitCode(ran: number | undefined, verdict: Verdict): number {
  if (ran === undefined) return verdict.failed.length > 0 ? 1 : 0;
  return ran !== 0 && verdict.failed.length === 0 && verdict.ignored.length > 0 ? 0 : ran;
}

export interface Recorded {
  state: State;
  /** Whether the run's failures were left out as too many to be the tests' own ({@link Config.maxFailures}). */
  skipped: boolean;
}

/** Whether an event is of the code a run ran: its commit, or another commit of the same tree. */
const sameCode = (event: Event, run: Run): boolean =>
  event.sha === run.sha || (run.tree !== undefined && event.tree === run.tree);

/** The state with a run's results added. */
export function record(state: State, results: Results, run: Run, config: Config, now: Date): Recorded {
  const next = prune(state, config, now);
  const at = now.toISOString();
  const stable = matches(config.stableBranches, run.branch);
  const troubled = [...results.values()].filter((outcome) => outcome === 'failed' || outcome === 'flaky').length;
  const skipped = troubled > config.maxFailures;

  for (const [id, outcome] of results) {
    if (outcome === 'skipped') continue;
    const events = next.tests[id]?.events ?? [];
    // What is already known of this test on this code in this job, which counts once however often it runs: a
    // failure there and anything else make a flake, and a flake stays one.
    const here = events.find((event) => event.kind !== 'passed' && event.job === run.job && sameCode(event, run));
    if (here?.kind === 'failed' && outcome !== 'failed') Object.assign(here, { kind: 'flaky', at });
    else if (here === undefined && outcome !== 'passed') {
      if (!skipped) events.push({ at, kind: outcome, ...run });
    } else if (
      outcome === 'passed' &&
      stable &&
      events.findLast((event) => event.job === run.job && matches(config.stableBranches, event.branch))?.kind === 'failed'
    ) {
      events.push({ at, kind: 'passed', ...run });
    }
    // The code of a flake, now seen on a stable branch (a fast-forward or a squash merge): the flake is that branch's.
    if (stable && here?.kind === 'flaky') here.branch = run.branch;

    if (events.length > 0 && next.tests[id] === undefined) next.tests[id] = { events };
    events.sort((a, b) => a.at.localeCompare(b.at));
    events.splice(0, Math.max(0, events.length - MAX_EVENTS));
  }
  return { state: next, skipped };
}
