// What a run saw, as a file: `run --observations` writes it in a test job that can only read, and `record` applies it
// to the state in a job that can write. The test job runs the project's code, so the file is not trusted with more
// than it has to say: the job and how each test ended. The commit and branch are the recording job's own.
import { readFileSync } from 'node:fs';
import { byId } from './rules.js';
const OBSERVED = ['failed', 'flaky', 'passed'];
/**
 * A run's observations: every failed and flaky test, and a pass only where the state holds the test, as no other pass
 * can change it. With no state (it could not be read) the passes are left out.
 */
export function observe(results, state, job, now) {
    const tests = byId();
    for (const [id, outcome] of results) {
        if (outcome === 'failed' || outcome === 'flaky' || (outcome === 'passed' && state?.tests[id] !== undefined)) {
            tests[id] = outcome;
        }
    }
    return { version: 1, job, at: now.toISOString(), tests };
}
/** Reads an observation file, checked whole: anything that is not one throws. */
export function readObservations(path) {
    const file = JSON.parse(readFileSync(path, 'utf8'));
    if (file?.version !== 1)
        throw new Error('not a flaky-quarantine observation file');
    if (typeof file.job !== 'string' || file.job === '')
        throw new Error('no "job"');
    if (typeof file.at !== 'string' || Number.isNaN(Date.parse(file.at)))
        throw new Error('no "at"');
    if (typeof file.tests !== 'object' || file.tests === null || Array.isArray(file.tests))
        throw new Error('no "tests"');
    for (const [id, outcome] of Object.entries(file.tests)) {
        if (!OBSERVED.includes(outcome))
            throw new Error(`not an outcome for ${JSON.stringify(id)}: ${JSON.stringify(outcome)}`);
    }
    return { version: 1, job: file.job, at: file.at, tests: file.tests };
}
export const resultsOf = (observations) => new Map(Object.entries(observations.tests));
