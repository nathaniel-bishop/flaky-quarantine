// What a run saw, as a file: `run --observations` writes it in a test job that can only read, and `record` applies it
// to the state in a job that can write. The test job runs the project's code, so the file is not trusted with more
// than it has to say: the job and how each test ended. The commit and branch are the recording job's own.
import { readFileSync } from 'node:fs';
import type { Outcome, Results } from './results.js';
import { byId, type State } from './rules.js';

export type Observed = Exclude<Outcome, 'skipped'>;

export interface Observations {
  version: 1;
  /** The job that ran the tests: a pass counts against a failure only within one job. */
  job: string;
  /** When, as an ISO date: the order the files of one `record` are applied in. */
  at: string;
  tests: Record<string, Observed>;
}

const OBSERVED: readonly string[] = ['failed', 'flaky', 'passed'];

/**
 * A run's observations: every failed and flaky test, and a pass only where the state holds the test, as no other pass
 * can change it. With no state (it could not be read) the passes are left out.
 */
export function observe(results: Results, state: State | undefined, job: string, now: Date): Observations {
  const tests = byId<Observed>();
  for (const [id, outcome] of results) {
    if (outcome === 'failed' || outcome === 'flaky' || (outcome === 'passed' && state?.tests[id] !== undefined)) {
      tests[id] = outcome;
    }
  }
  return { version: 1, job, at: now.toISOString(), tests };
}

/** Reads an observation file, checked whole: anything that is not one throws. */
export function readObservations(path: string): Observations {
  const file = JSON.parse(readFileSync(path, 'utf8')) as Partial<Observations> | null;
  if (file?.version !== 1) throw new Error('not a flaky-quarantine observation file');
  if (typeof file.job !== 'string' || file.job === '') throw new Error('no "job"');
  if (typeof file.at !== 'string' || Number.isNaN(Date.parse(file.at))) throw new Error('no "at"');
  if (typeof file.tests !== 'object' || file.tests === null || Array.isArray(file.tests)) throw new Error('no "tests"');
  for (const [id, outcome] of Object.entries(file.tests)) {
    if (!OBSERVED.includes(outcome)) throw new Error(`not an outcome for ${JSON.stringify(id)}: ${JSON.stringify(outcome)}`);
  }
  return { version: 1, job: file.job, at: file.at, tests: file.tests };
}

export const resultsOf = (observations: Observations): Results => new Map(Object.entries(observations.tests));
