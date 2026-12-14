import { expect, it } from 'vitest';
import { DEFAULTS, matches, type Config } from '../src/config.js';
import type { Outcome, Results } from '../src/results.js';
import { autoQuarantined, classify, emptyState, exitCode, gate, prune, quarantined, record, type Run, type State } from '../src/rules.js';

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2026-12-01T00:00:00Z');
const day = (n: number): Date => new Date(START + n * DAY);
const results = (tests: Record<string, Outcome>): Results => new Map(Object.entries(tests));
const on = (branch: string, sha: string, job = 'ci/test/Linux'): Run => ({ branch, sha, job });

/** Feeds runs to the state in order: [day, run, results]. */
function after(runs: Array<[number, Run, Record<string, Outcome>]>, config: Config = DEFAULTS, state = emptyState()): State {
  for (const [n, run, tests] of runs) state = record(state, results(tests), run, config, day(n)).state;
  return state;
}
const status = (state: State, id: string, config = DEFAULTS): string | undefined =>
  state.tests[id] && classify(state.tests[id].events, config);

it('keeps nothing of a test that passes', () => {
  const recorded = record(emptyState(), results({ a: 'passed', b: 'skipped' }), on('main', 's1'), DEFAULTS, day(0));
  expect(recorded).toEqual({ state: emptyState(), skipped: false });
});

it('finds a test flaky when it passes on a retry on a stable branch, and quarantines it', () => {
  const state = after([[0, on('main', 's1'), { a: 'flaky' }]]);
  expect(status(state, 'a')).toBe('flaky');
  expect(quarantined('a', state, DEFAULTS)).toBe(true);
  expect(gate(results({ a: 'failed', b: 'failed', c: 'flaky', d: 'passed' }), state, DEFAULTS)).toEqual({
    failed: ['b'],
    ignored: ['a'],
    flaky: ['c'],
  });
});

it('finds a test flaky when a failed job passes on a rerun of the same commit', () => {
  const failed = after([[0, on('main', 's1'), { a: 'failed' }]]);
  expect(status(failed, 'a')).toBe('watching');
  expect(quarantined('a', failed, DEFAULTS)).toBe(false);

  const recorded = record(failed, results({ a: 'passed' }), on('main', 's1'), DEFAULTS, day(0));
  expect(failed.tests.a?.events.map((event) => event.kind)).toEqual(['failed']); // the state given is not written to
  const rerun = recorded.state;
  expect(rerun.tests.a?.events.map((event) => event.kind)).toEqual(['flaky']);
  expect(quarantined('a', rerun, DEFAULTS)).toBe(true);
});

it('does not take a pass in another job or on another commit for a rerun', () => {
  const state = after([
    [0, on('main', 's1', 'ci/test/Windows'), { a: 'failed' }],
    [0, on('main', 's1', 'ci/test/Linux'), { a: 'passed' }],
    [0, on('feature', 's2', 'ci/test/Windows'), { a: 'passed' }],
  ]);
  expect(status(state, 'a')).toBe('watching');
});

it('takes two commits of one tree for the same code: a merge queue that tries a pull request again', () => {
  const queued = (entry: string, sha: string, tree?: string): Run => ({ ...on(`gh-readonly-queue/main/pr-7-${entry}`, sha), ...(tree ? { tree } : {}) });
  const failed = after([[0, queued('aaa', 's1', 't1'), { a: 'failed' }]]);
  const again = record(failed, results({ a: 'passed' }), queued('bbb', 's2', 't1'), DEFAULTS, day(0)).state;
  expect(again.tests.a?.events).toMatchObject([{ kind: 'flaky', sha: 's1', tree: 't1' }]);
  expect(quarantined('a', again, DEFAULTS)).toBe(true);
  // A failure on the same tree counts once, like one on the same commit.
  expect(after([[0, queued('bbb', 's2', 't1'), { a: 'failed' }]], DEFAULTS, failed).tests.a?.events).toHaveLength(1);

  // Other files are other code, and where git said nothing of the tree only the commit counts.
  expect(status(after([[0, queued('bbb', 's2', 't2'), { a: 'passed' }]], DEFAULTS, failed), 'a')).toBe('watching');
  const unknown = after([
    [0, queued('aaa', 's1'), { a: 'failed' }],
    [0, queued('bbb', 's2'), { a: 'passed' }],
  ]);
  expect(status(unknown, 'a')).toBe('watching');
});

it('counts a flake as the stable branch\'s when a squash merge puts the same tree there', () => {
  const state = after([
    [0, { ...on('feature', 's1'), tree: 't1' }, { a: 'flaky' }],
    [1, { ...on('main', 's2'), tree: 't1' }, { a: 'passed' }],
  ]);
  expect(state.tests.a?.events).toMatchObject([{ kind: 'flaky', branch: 'main' }]);
  expect(status(state, 'a')).toBe('flaky');
});

it('wants flakes on two branches where none is on a stable branch', () => {
  const one = after([
    [0, on('feature-1', 's1'), { a: 'flaky' }],
    [1, on('feature-1', 's2'), { a: 'flaky' }],
  ]);
  expect(status(one, 'a')).toBe('watching');
  const two = after([[2, on('feature-2', 's3'), { a: 'flaky' }]], DEFAULTS, one);
  expect(status(two, 'a')).toBe('flaky');
});

it('counts a flake as the stable branch\'s once its commit is seen there', () => {
  const branch = after([[0, on('feature/x', 's1'), { a: 'flaky' }]]);
  expect(quarantined('a', branch, DEFAULTS)).toBe(false);
  // The branch is merged by fast-forward: the same commit runs on main, and passes.
  const merged = record(branch, results({ a: 'passed' }), on('main', 's1'), DEFAULTS, day(1));
  expect(merged.state.tests.a?.events.map((event) => [event.kind, event.branch])).toEqual([['flaky', 'main']]);
  expect(quarantined('a', merged.state, DEFAULTS)).toBe(true);
  // The same commit on another branch in development is no second branch.
  const other = after([[1, on('feature/y', 's1'), { a: 'failed' }]], DEFAULTS, branch);
  expect(quarantined('a', other, DEFAULTS)).toBe(false);
});

it('counts a merge queue branch as stable', () => {
  const state = after([[0, on('gh-readonly-queue/main/pr-12-abc', 's1'), { a: 'flaky' }]]);
  expect(status(state, 'a')).toBe('flaky');
});

it('releases a test with no flake for the configured days', () => {
  const state = after([[0, on('main', 's1'), { a: 'flaky' }]]);
  expect(quarantined('a', prune(state, DEFAULTS, day(14)), DEFAULTS)).toBe(true);
  expect(prune(state, DEFAULTS, day(14.1))).toEqual(emptyState());
});

it('keeps a quarantine going while the test still flakes', () => {
  const state = after([
    [0, on('main', 's1'), { a: 'flaky' }],
    [10, on('feature', 's2'), { a: 'flaky' }],
  ]);
  expect(quarantined('a', prune(state, DEFAULTS, day(20)), DEFAULTS)).toBe(true);
});

it('calls a flaky test broken after three failures in a row on the stable branches, and stops ignoring it', () => {
  const state = after([
    [0, on('main', 's1'), { a: 'flaky' }],
    [1, on('main', 's2'), { a: 'failed' }],
    [2, on('main', 's3'), { a: 'failed' }],
  ]);
  expect(status(state, 'a')).toBe('flaky');
  const broken = after([[3, on('main', 's4'), { a: 'failed' }]], DEFAULTS, state);
  expect(status(broken, 'a')).toBe('broken');
  expect(quarantined('a', broken, DEFAULTS)).toBe(false);
});

it('does not call it broken when a pass or a failure elsewhere comes between', () => {
  const state = after([
    [0, on('main', 's1'), { a: 'flaky' }],
    [1, on('main', 's2'), { a: 'failed' }],
    [2, on('main', 's3'), { a: 'failed' }],
    [3, on('main', 's4'), { a: 'passed' }],
    [4, on('feature', 's5'), { a: 'failed' }],
    [5, on('main', 's6'), { a: 'failed' }],
  ]);
  expect(state.tests.a?.events.map((event) => event.kind)).toEqual(['flaky', 'failed', 'failed', 'passed', 'failed', 'failed']);
  expect(status(state, 'a')).toBe('flaky');
});

it('counts the failures in a row job by job: a pass on another platform does not end them', () => {
  const linux = (sha: string): Run => on('main', sha, 'ci/test/Linux');
  const windows = (sha: string): Run => on('main', sha, 'ci/test/Windows');
  const state = after([
    [0, linux('s1'), { a: 'flaky' }],
    [1, linux('s2'), { a: 'failed' }],
    [1, windows('s2'), { a: 'passed' }],
    [2, linux('s3'), { a: 'failed' }],
    [2, windows('s3'), { a: 'passed' }],
    [3, linux('s4'), { a: 'failed' }],
    [3, windows('s4'), { a: 'passed' }],
  ]);
  expect(state.tests.a?.events.map((event) => event.kind)).toEqual(['flaky', 'failed', 'failed', 'failed']);
  expect(status(state, 'a')).toBe('broken');
  // One commit that fails in three jobs is one failure in each, not three in a row.
  const once = after([
    [0, linux('s1'), { a: 'flaky' }],
    [1, linux('s2'), { a: 'failed' }],
    [1, windows('s2'), { a: 'failed' }],
    [1, on('main', 's2', 'ci/test/macOS'), { a: 'failed' }],
  ]);
  expect(status(once, 'a')).toBe('flaky');
});

it('records a pass only where it ends a run of failures on a stable branch', () => {
  const state = after([
    [0, on('main', 's1'), { a: 'flaky' }],
    [1, on('main', 's2'), { a: 'passed' }],
    [2, on('feature', 's3'), { a: 'failed' }],
    [3, on('feature', 's4'), { a: 'passed' }],
  ]);
  expect(state.tests.a?.events.map((event) => event.kind)).toEqual(['flaky', 'failed']);
});

it('forgets a failure on a branch in development after three days, and a test with nothing else', () => {
  const state = after([[0, on('feature', 's1'), { a: 'failed' }]]);
  expect(prune(state, DEFAULTS, day(3)).tests.a).toBeDefined();
  expect(prune(state, DEFAULTS, day(3.1))).toEqual(emptyState());
});

it('counts one commit in one job once, however often it runs', () => {
  const state = after([
    [0, on('main', 's1'), { a: 'flaky', b: 'failed' }],
    [0, on('main', 's1'), { a: 'flaky', b: 'failed' }],
    [0, on('main', 's1'), { a: 'failed', b: 'flaky' }],
  ]);
  expect(state.tests.a?.events.map((event) => event.kind)).toEqual(['flaky']);
  expect(state.tests.b?.events.map((event) => event.kind)).toEqual(['flaky']);
});

it('takes a run with more failures than maxFailures as no evidence', () => {
  const config = { ...DEFAULTS, maxFailures: 2 };
  const recorded = record(emptyState(), results({ a: 'flaky', b: 'failed', c: 'failed' }), on('main', 's1'), config, day(0));
  expect(recorded).toEqual({ state: emptyState(), skipped: true });
});

it('decides the exit code: the command\'s own, but 0 where every failed test is quarantined', () => {
  const verdict = (failed: string[], ignored: string[]) => ({ failed, ignored, flaky: [] });
  expect(exitCode(1, verdict([], ['a']))).toBe(0);
  expect(exitCode(3, verdict(['b'], ['a']))).toBe(3);
  expect(exitCode(3, verdict([], []))).toBe(3); // a crash: no failed test in the reports
  expect(exitCode(0, verdict(['b'], []))).toBe(0);
  // The command's exit code is not known: the reports alone decide.
  expect(exitCode(undefined, verdict(['b'], ['a']))).toBe(1);
  expect(exitCode(undefined, verdict([], ['a']))).toBe(0);
});

it('lets the config overrule: never, always, and auto-quarantine off', () => {
  const state = after([[0, on('main', 's1'), { 'src/a.test.ts > a': 'flaky' }]]);
  expect(quarantined('src/a.test.ts > a', state, { ...DEFAULTS, never: ['src/a.test.ts > *'] })).toBe(false);
  expect(quarantined('src/a.test.ts > a', state, { ...DEFAULTS, autoQuarantine: false })).toBe(false);
  expect(quarantined('src/b.test.ts > b', state, { ...DEFAULTS, autoQuarantine: false, always: ['src/b.test.ts > b'] })).toBe(true);
  expect(quarantined('x', state, { ...DEFAULTS, always: ['*'], never: ['x'] })).toBe(false);
});

it('matches patterns literally but for *', () => {
  expect(matches(['a.b'], 'a.b')).toBe(true);
  expect(matches(['a.b'], 'axb')).toBe(false);
  expect(matches(['release/*'], 'release/1/hotfix')).toBe(true);
  expect(matches(['a (b) > *'], 'a (b) > c')).toBe(true);
  expect(matches(['main'], 'maintenance')).toBe(false);
});

it('reads a state that an earlier version wrote an issue into, and leaves the issue out of what it writes', () => {
  const state = after([[0, on('main', 's1'), { a: 'flaky' }]]);
  Object.assign(state.tests.a!, { issue: { number: 7, url: 'https://github.example/o/r/issues/7' } });
  const recorded = after([[1, on('main', 's2'), { a: 'failed' }]], DEFAULTS, state);
  expect(status(recorded, 'a')).toBe('flaky');
  expect(recorded.tests.a).toEqual({ events: [expect.objectContaining({ kind: 'flaky' }), expect.objectContaining({ kind: 'failed' })] });
});

it('tells a test quarantined on its evidence from one quarantined by the config', () => {
  const state = after([[0, on('main', 's1'), { a: 'flaky' }]]);
  expect(autoQuarantined('a', state, DEFAULTS)).toBe(true);
  expect(autoQuarantined('a', state, { ...DEFAULTS, never: ['a'] })).toBe(false);
  expect(autoQuarantined('b', state, { ...DEFAULTS, always: ['b'] })).toBe(false);
  expect(quarantined('b', state, { ...DEFAULTS, always: ['b'] })).toBe(true);
});
