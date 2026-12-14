import type { Outcome, Results } from './results.js';
import { type State } from './rules.js';
export type Observed = Exclude<Outcome, 'skipped'>;
export interface Observations {
    version: 1;
    /** The job that ran the tests: a pass counts against a failure only within one job. */
    job: string;
    /** When, as an ISO date: the order the files of one `record` are applied in. */
    at: string;
    tests: Record<string, Observed>;
}
/**
 * A run's observations: every failed and flaky test, and a pass only where the state holds the test, as no other pass
 * can change it. With no state (it could not be read) the passes are left out.
 */
export declare function observe(results: Results, state: State | undefined, job: string, now: Date): Observations;
/** Reads an observation file, checked whole: anything that is not one throws. */
export declare function readObservations(path: string): Observations;
export declare const resultsOf: (observations: Observations) => Results;
