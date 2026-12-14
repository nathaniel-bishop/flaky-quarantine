import { type Config } from './config.js';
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
/**
 * An object to keep things by test id in. It has no prototype: a test may be named `constructor` or `__proto__`,
 * which an ordinary object answers to before anything is put in it.
 */
export declare const byId: <T>(from?: Record<string, T>) => Record<string, T>;
export declare const emptyState: () => State;
/**
 * The state without what has aged out: events past their time, and tests with no failure or flake left. A test's
 * flakes age out together, `days` after the last of them: while it still flakes anywhere, what proved it flaky stands.
 */
export declare function prune(state: State, config: Config, now: Date): State;
/** A test's status, from its events (already pruned). */
export declare function classify(events: readonly Event[], config: Config): Status;
/** Whether a test is quarantined on its own evidence, as opposed to by the config's `always`. `state` is pruned. */
export declare function autoQuarantined(id: string, state: State, config: Config): boolean;
/** Whether a test's failures are ignored. `state` is pruned. */
export declare function quarantined(id: string, state: State, config: Config): boolean;
export interface Verdict {
    /** Failed, and fails the run. */
    failed: string[];
    /** Failed, quarantined: ignored. */
    ignored: string[];
    /** Passed only on a retry. */
    flaky: string[];
}
/** What a run's results come to, given what is quarantined. `state` is pruned. */
export declare function gate(results: Results, state: State, config: Config): Verdict;
/**
 * A run's exit code. The test command's own (`ran`), but 0 where it failed and every failed test is quarantined: a
 * failure with no failed test in the reports (a crash, a build error) stays a failure. Where the command's exit code is
 * not known (`undefined`), the reports alone decide.
 */
export declare function exitCode(ran: number | undefined, verdict: Verdict): number;
export interface Recorded {
    state: State;
    /** Whether the run's failures were left out as too many to be the tests' own ({@link Config.maxFailures}). */
    skipped: boolean;
}
/** The state with a run's results added. */
export declare function record(state: State, results: Results, run: Run, config: Config, now: Date): Recorded;
