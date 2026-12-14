import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runInfo } from '../src/ci.js';
import { main, save, type Io } from '../src/cli.js';
import { issueKeeper } from '../src/github.js';
import { DEFAULTS, loadConfig } from '../src/config.js';
import type { State } from '../src/rules.js';
import type { Store } from '../src/store.js';
import { fakeGitHub } from './fake-github.js';

let dir: string;

/** A test command: writes a JUnit report of tests `a` and `b`, the named ones failing, and exits as told. */
const RUNNER = `
import { writeFileSync } from 'node:fs';
const [code, failing = '', report = 'junit.xml'] = process.argv.slice(2);
const cases = ['a', 'b'].map((name) =>
  '<testcase classname="t.test.ts" name="' + name + '">' + (failing.split(',').includes(name) ? '<failure message="no"/>' : '') + '</testcase>');
if (report !== 'none') writeFileSync(report, '<testsuites><testsuite name="t.test.ts">' + cases.join('') + '</testsuite></testsuites>');
process.exit(Number(code));
`;

/** The environment of a machine that is not CI, whatever this one is. */
const LOCAL = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CI|GITHUB_|GITLAB_|RUNNER_)/.test(key)));

type Ran = { code: number; out: string };

/** Runs the command line in the temp folder, with `io` over the defaults; returns the exit code and what it printed. */
async function cliWith(io: Partial<Io>, ...argv: string[]): Promise<Ran> {
  const lines: string[] = [];
  const code = await main(argv, { cwd: dir, env: LOCAL, out: (line) => lines.push(line), ...io });
  return { code, out: lines.join('\n') };
}
const cli = (...argv: string[]): Promise<Ran> => cliWith({}, ...argv);
const run = (where: string[], ...runner: string[]): Promise<Ran> =>
  cli('run', '--report', 'junit.xml', '--state', 'state.json', '--job', 'test', ...where, '--', 'node', 'runner.mjs', ...runner);
/** Writes the report of one test, `name`, in t.test.ts. */
const report = (name: string, failed: boolean): void =>
  writeFileSync(join(dir, 'junit.xml'), `<testsuite name="t.test.ts"><testcase classname="t.test.ts" name="${name}">${failed ? '<failure/>' : ''}</testcase></testsuite>`);
const kinds = (id: string): string[] =>
  (JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).tests[id]?.events ?? []).map((event: { kind: string }) => event.kind);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'flaky-quarantine-cli-'));
  writeFileSync(join(dir, 'runner.mjs'), RUNNER);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('fails on a failure, finds it flaky when the rerun passes, and ignores it from then on', async () => {
  const first = await run(['--sha', 's1', '--branch', 'main'], '1', 'a');
  expect(first.code).toBe(1);
  expect(first.out).toContain('FAILED       t.test.ts > a');
  expect(kinds('t.test.ts > a')).toEqual(['failed']);

  expect((await run(['--sha', 's1', '--branch', 'main'], '0')).code).toBe(0);
  expect(kinds('t.test.ts > a')).toEqual(['flaky']);

  const later = await run(['--sha', 's2', '--branch', 'feature'], '1', 'a');
  expect(later.code).toBe(0);
  expect(later.out).toContain('flaky-quarantine: 0 failed, 1 quarantined and ignored, 0 passed only on a retry');
  expect(later.out).toMatch(/QUARANTINED {2}t\.test\.ts > a {2}\(1 flake on \d{4}-\d\d-\d\d\)/);
});

it('still fails when a test that is not quarantined fails too', async () => {
  const both = await run(['--sha', 's3', '--branch', 'feature'], '1', 'a,b');
  expect(both.code).toBe(1);
  expect(both.out).toContain('FAILED       t.test.ts > b');
  expect(both.out).toContain('QUARANTINED  t.test.ts > a');
});

it('keeps the exit code of a command that failed with no failed test in its report', async () => {
  expect((await run(['--sha', 's4', '--branch', 'feature'], '3')).code).toBe(3);
});

it('keeps the exit code where there is no report, and does not read one an earlier run left', async () => {
  rmSync(join(dir, 'junit.xml'));
  expect(await run(['--sha', 's5', '--branch', 'feature'], '4', '', 'none')).toMatchObject({ code: 4, out: expect.stringContaining('no report matches') });

  report('a', true);
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, 'junit.xml'), old, old);
  const stale = await run(['--sha', 's5', '--branch', 'feature'], '5', '', 'none');
  expect(stale.code).toBe(5);
  expect(stale.out).toContain('left unread, written before this run: junit.xml');
});

it('reads reports that are already there when given no command', async () => {
  const later = (): Promise<Ran> =>
    cli('run', '--report', 'junit.xml', '--state', 'state.json', '--sha', 's6', '--branch', 'feature', '--job', 'test');
  report('a', true);
  expect((await later()).code).toBe(0);
  report('b', true);
  expect((await later()).code).toBe(1);
});

it('decides as if it had run the command when given the exit code of one that already ran', async () => {
  const later = (...more: string[]): Promise<Ran> =>
    cli('run', '--report', 'junit.xml', '--state', 'state.json', '--sha', 's7', '--branch', 'feature', '--job', 'test', ...more);
  // The command crashed, and its report holds no failed test: with the exit code, a failure; without, unnoticed.
  report('a', false);
  expect((await later('--exit-code', '3')).code).toBe(3);
  expect((await later()).code).toBe(0);
  // Every failed test is quarantined.
  report('a', true);
  expect((await later('--exit-code', '1')).code).toBe(0);
  // A failure that is not quarantined keeps the command's exit code.
  report('b', true);
  expect((await later('--exit-code', '7')).code).toBe(7);
  // No report at all: the command's exit code, not a usage error.
  const none = await cli('run', '--report', 'none.xml', '--state', 'state.json', '--exit-code', '1');
  expect(none.code).toBe(1);
  expect(none.out).toContain('no report matches none.xml');
  // Usage errors.
  expect((await later('--exit-code', '1', '--', 'node', 'runner.mjs', '0')).out).toContain('--exit-code is for a test command that already ran');
  expect((await later('--exit-code', 'failure')).code).toBe(2);
});

it('records nothing on a dry run', async () => {
  const dry = await cli('run', '--dry-run', '--report', 'junit.xml', '--state', 'dry.json', '--', 'node', 'runner.mjs', '1', 'a');
  expect(dry.code).toBe(1);
  expect(existsSync(join(dir, 'dry.json'))).toBe(false);
});

it('lists what is known', async () => {
  const listed = await cli('status', '--state', 'state.json');
  expect(listed.code).toBe(0);
  expect(listed.out).toMatch(/flaky\s+yes\s+1\s+\d\s+\d{4}-\d\d-\d\d\s+t\.test\.ts > a/);
  const json = JSON.parse((await cli('status', '--state', 'state.json', '--json')).out) as Array<{ id: string; quarantined: boolean }>;
  expect(json.find((test) => test.id === 't.test.ts > a')?.quarantined).toBe(true);
});

it('keeps tests named as every object\'s own properties are: constructor, __proto__, toString', async () => {
  const names = ['constructor', '__proto__', 'toString'];
  const reported = (failed: boolean): void =>
    writeFileSync(join(dir, 'junit.xml'), `<testsuite>${names.map((name) => `<testcase name="${name}">${failed ? '<failure/>' : ''}</testcase>`).join('')}</testsuite>`);
  const ran = (sha: string): Promise<Ran> => cli('run', '--report', 'junit.xml', '--state', 'names.json', '--sha', sha, '--branch', 'main', '--job', 'test');

  reported(true);
  expect(await ran('n1')).toMatchObject({ code: 1, out: expect.stringContaining('3 failed') });
  reported(false);
  expect((await ran('n1')).code).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, 'names.json'), 'utf8')) as State;
  expect(Object.keys(state.tests).sort()).toEqual([...names].sort());
  expect(Object.values(state.tests).map((test) => test.events.map((event) => event.kind))).toEqual([['flaky'], ['flaky'], ['flaky']]);
  reported(true);
  expect(await ran('n2')).toMatchObject({ code: 0, out: expect.stringContaining('3 quarantined and ignored') });
});

it('says its version, and its usage when asked', async () => {
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
  expect(await cli('--version')).toEqual({ code: 0, out: version });
  expect(await cli('help')).toMatchObject({ code: 0, out: expect.stringContaining('Usage:') });
  expect(await cli()).toMatchObject({ code: 2, out: expect.stringContaining('Usage:') });
});

it('reads the config, and says what is wrong with it', async () => {
  writeFileSync(join(dir, 'flaky-quarantine.json'), JSON.stringify({ reports: ['junit.xml'], always: ['t.test.ts > b'] }));
  const always = await cli('run', '--state', 'state.json', '--sha', 's7', '--branch', 'feature', '--job', 'test', '--', 'node', 'runner.mjs', '1', 'b');
  expect(always.code).toBe(0);
  const refused = async (text: string): Promise<string> => {
    writeFileSync(join(dir, 'flaky-quarantine.json'), text);
    const listed = await cli('status', '--state', 'state.json');
    expect(listed.code).toBe(2);
    return listed.out;
  };
  expect(await refused('{ "day": 3 }')).toContain('unknown key "day"');
  expect(await refused('{ "toString": 3 }')).toContain('unknown key "toString"');
  expect(await refused('{ "days": -5 }')).toContain('"days" must be 0 or more');
  expect(await refused('[]')).toContain('must be a JSON object');
  // A mistake in the JSON names the file it is in.
  expect(await refused('{ days: 3 }')).toMatch(/flaky-quarantine\.json: .*JSON/s);
  // An editor's "$schema" is no key of ours, and no error.
  writeFileSync(join(dir, 'flaky-quarantine.json'), JSON.stringify({ $schema: './schema.json', days: 7 }));
  expect((await cli('status', '--state', 'state.json')).code).toBe(0);
  rmSync(join(dir, 'flaky-quarantine.json'));
});

it('finds the config from a folder inside the repository, and looks no further up than its root', () => {
  const repo = join(dir, 'repo');
  const inside = join(repo, 'packages', 'web');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(inside, { recursive: true });
  expect(loadConfig(undefined, inside)).toEqual(DEFAULTS);
  writeFileSync(join(repo, 'flaky-quarantine.json'), JSON.stringify({ autoQuarantine: false }));
  expect(loadConfig(undefined, inside).autoQuarantine).toBe(false);
  // One above the repository is not the repository's.
  rmSync(join(repo, 'flaky-quarantine.json'));
  writeFileSync(join(dir, 'flaky-quarantine.json'), JSON.stringify({ autoQuarantine: false }));
  expect(loadConfig(undefined, inside)).toEqual(DEFAULTS);
  rmSync(join(dir, 'flaky-quarantine.json'));
  expect(() => loadConfig('missing.json', inside)).toThrow('no config at');
});

it('knows what nothing says of a run: its commit, its branch, its job', () => {
  expect(runInfo({}, dir, {}).unknown).toEqual(['sha', 'branch', 'job']);
  expect(runInfo({}, dir, { sha: 's', branch: 'main', job: 'test', variant: 'node-24' })).toEqual({
    run: { sha: 's', branch: 'main', job: 'test/node-24' },
    unknown: [],
  });
  const github = { GITHUB_ACTIONS: 'true', GITHUB_SHA: 's', GITHUB_REF_NAME: '7/merge', GITHUB_HEAD_REF: 'feature', GITHUB_WORKFLOW: 'CI', GITHUB_JOB: 'test', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64' };
  expect(runInfo(github, dir, {})).toMatchObject({ run: { branch: 'feature', job: 'CI/test/Linux/X64' }, unknown: [] });
  // GitLab: a merge request's own branch, and the job's name and page.
  const gitlab = { GITLAB_CI: 'true', CI_COMMIT_SHA: 's', CI_COMMIT_REF_NAME: 'main', CI_JOB_NAME: 'test', CI_JOB_URL: 'https://gitlab.example/o/r/-/jobs/7' };
  expect(runInfo(gitlab, dir, {})).toEqual({ run: { sha: 's', branch: 'main', job: 'test', url: 'https://gitlab.example/o/r/-/jobs/7' }, unknown: [] });
  expect(runInfo({ ...gitlab, CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: 'feature' }, dir, {}).run.branch).toBe('feature');
});

it('knows the tree of a run\'s commit, the same for two commits of the same files', () => {
  const repo = join(dir, 'trees');
  mkdirSync(repo);
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  writeFileSync(join(repo, 'file.txt'), 'one');
  git('add', '.');
  git('commit', '--quiet', '-m', 'one');
  const first = git('rev-parse', 'HEAD');
  git('commit', '--quiet', '--allow-empty', '-m', 'the same files');
  const second = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'file.txt'), 'two');
  git('commit', '--quiet', '-am', 'two');

  const tree = (flags: { sha?: string }): string | undefined => runInfo({}, repo, { branch: 'main', job: 'test', ...flags }).run.tree;
  expect(first).not.toBe(second);
  expect(tree({ sha: first })).toMatch(/^[0-9a-f]{40,64}$/);
  expect(tree({ sha: second })).toBe(tree({ sha: first }));
  expect(tree({})).not.toBe(tree({ sha: first })); // HEAD, with other files
  // A commit this checkout does not have, and a name that is no commit id: no tree, and the commit alone counts.
  expect(tree({ sha: '0123456789abcdef0123456789abcdef01234567' })).toBeUndefined();
  expect(tree({ sha: 'HEAD' })).toBeUndefined();
});

it('writes no observations for a run whose job nothing says: two jobs would be taken for one', async () => {
  report('b', true);
  const ran = await cli('run', '--report', 'junit.xml', '--state', 'state.json', '--observations', 'unnamed.json', '--sha', 's8', '--branch', 'feature');
  expect(ran.code).toBe(1);
  expect(ran.out).toContain("the observations were not written: nothing says this run's job: pass --job");
  expect(existsSync(join(dir, 'unnamed.json'))).toBe(false);
});

it('explains itself', async () => {
  expect(await cli('--help')).toMatchObject({ code: 0, out: expect.stringContaining('Usage:') });
  expect(await cli('nonsense')).toMatchObject({ code: 2, out: expect.stringContaining('unknown command') });
  expect(await cli('run', 'npm', 'test')).toMatchObject({ code: 2, out: expect.stringContaining('after --') });
});

const stateIn = (file: string): { tests: Record<string, { events: Array<{ kind: string; sha: string; branch: string; job: string }>; issue?: { number: number } }> } =>
  JSON.parse(readFileSync(join(dir, file), 'utf8'));

it('splits reading from writing: run writes observations and never the state, record applies them', async () => {
  const observing = (sha: string, ...runner: string[]): Promise<Ran> =>
    cli('run', '--report', 'junit.xml', '--state', 'split.json', '--job', 'test', '--sha', sha, '--branch', 'main',
      '--observations', 'obs/one.json', '--', 'node', 'runner.mjs', ...runner);
  const recording = (sha: string): Promise<Ran> => cli('record', 'obs/*.json', '--state', 'split.json', '--sha', sha, '--branch', 'main');

  expect((await observing('s1', '1', 'a')).code).toBe(1);
  expect(existsSync(join(dir, 'split.json'))).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, 'obs', 'one.json'), 'utf8'))).toMatchObject({ version: 1, job: 'test', tests: { 't.test.ts > a': 'failed' } });

  // The commit and branch are record's own, the job the file's.
  expect(await recording('r1')).toEqual({ code: 0, out: '' });
  expect(stateIn('split.json').tests['t.test.ts > a']?.events).toMatchObject([{ kind: 'failed', sha: 'r1', branch: 'main', job: 'test' }]);

  // A pass is observed for a test the state holds, and makes the failure a flake.
  expect((await observing('s1', '0')).code).toBe(0);
  expect(JSON.parse(readFileSync(join(dir, 'obs', 'one.json'), 'utf8')).tests).toEqual({ 't.test.ts > a': 'passed' });
  await recording('r1');
  expect(stateIn('split.json').tests['t.test.ts > a']?.events.map((event) => event.kind)).toEqual(['flaky']);

  const written = readFileSync(join(dir, 'split.json'), 'utf8');
  expect((await observing('s2', '1', 'a')).code).toBe(0);
  expect(readFileSync(join(dir, 'split.json'), 'utf8')).toBe(written);
  rmSync(join(dir, 'obs'), { recursive: true });
});

it('records observation files in the order they were seen', async () => {
  mkdirSync(join(dir, 'seen'));
  const file = (name: string, at: string, outcome: string): void =>
    writeFileSync(join(dir, 'seen', name), JSON.stringify({ version: 1, job: 'j', at, tests: { x: outcome } }));
  file('a-rerun.json', '2026-12-01T00:10:00Z', 'passed');
  file('b-first.json', '2026-12-01T00:00:00Z', 'failed');
  await cli('record', 'seen/*.json', '--state', 'seen.json', '--sha', 's1', '--branch', 'main');
  expect(stateIn('seen.json').tests.x?.events.map((event) => event.kind)).toEqual(['flaky']);
});

it('record warns and exits 0 whatever goes wrong with the state, and 2 only on a usage error', async () => {
  writeFileSync(join(dir, 'broken.json'), 'not json');
  writeFileSync(join(dir, 'odd.json'), '{"version":1}');
  const bad = await cli('record', 'odd.json', 'missing-*.json', '--state', 'broken.json');
  expect(bad.code).toBe(0);
  expect(bad.out).toContain('flaky-quarantine: warning: odd.json left out (no "job")');
  expect(bad.out).toContain('the state could not be read, so nothing was recorded');
  expect((await cli('record', 'missing-*.json', '--state', 'empty.json')).out).toBe('flaky-quarantine: warning: no observation file matches missing-*.json');
  expect(await cli('record')).toMatchObject({ code: 2, out: expect.stringContaining('record needs the observation files') });
});

it('makes warnings annotations under GitHub Actions', async () => {
  const env = { ...LOCAL, GITHUB_ACTIONS: 'true' };
  expect((await cliWith({ env }, 'record', '100%-missing.json', '--state', 'empty.json', '--sha', 's', '--branch', 'b')).out).toBe(
    '::warning::flaky-quarantine: no observation file matches 100%25-missing.json',
  );
});

it('lists a proven flaky test that still fails when auto-quarantine is off', async () => {
  writeFileSync(join(dir, 'flaky-quarantine.json'), JSON.stringify({ reports: ['junit.xml'], autoQuarantine: false }));
  const observed = await run(['--sha', 's8', '--branch', 'feature', '--dry-run'], '1', 'a');
  expect(observed.code).toBe(1);
  expect(observed.out).toContain('FAILED       t.test.ts > a  (proven flaky, not ignored: autoQuarantine is off)');
  rmSync(join(dir, 'flaky-quarantine.json'));
});

it('opens an issue for a quarantined test, links it in the job summary, and closes it when the test is released', async () => {
  writeFileSync(join(dir, 'flaky-quarantine.json'), JSON.stringify({ reports: ['junit.xml'], issues: true }));
  const github = fakeGitHub();
  const env = { ...LOCAL, GITHUB_STEP_SUMMARY: join(dir, 'summary.md') };
  const issued = (sha: string, ...runner: string[]): Promise<Ran> =>
    cliWith({ github, env }, 'run', '--state', 'issues.json', '--job', 'test', '--sha', sha, '--branch', 'main', '--', 'node', 'runner.mjs', ...runner);

  await issued('s1', '1', 'a');
  expect(github.issues).toEqual([]); // failed once: not quarantined yet
  await issued('s1', '0');
  expect(github.issues.map((issue) => issue.title)).toEqual(['Flaky test: t.test.ts > a']);
  expect(stateIn('issues.json').tests['t.test.ts > a']?.issue?.number).toBe(1);

  const ignored = await issued('s2', '1', 'a');
  expect(ignored.code).toBe(0);
  expect(ignored.out).toContain('issue https://github.example/o/r/issues/1)');
  expect(readFileSync(join(dir, 'summary.md'), 'utf8')).toContain('[#1](https://github.example/o/r/issues/1)');
  expect(github.issues).toHaveLength(1);

  // A person closes the issue: the next record releases the test, and the run after it fails again.
  github.issues[0]!.open = false;
  expect((await issued('s3', '1', 'a')).code).toBe(0);
  expect(stateIn('issues.json').tests['t.test.ts > a']).toMatchObject({ events: [{ kind: 'failed', sha: 's3' }] });
  expect(stateIn('issues.json').tests['t.test.ts > a']?.issue).toBeUndefined();
  expect((await issued('s4', '1', 'a')).code).toBe(1);

  // Quiet for the configured days: released, and the issue it gets on flaking again is closed, saying so.
  await issued('s3', '0');
  expect(github.issues.filter((issue) => issue.open).map((issue) => issue.number)).toEqual([2]);
  await cliWith({ github, env, now: () => new Date(Date.now() + 15 * 24 * 60 * 60 * 1000) }, 'record', '--state', 'issues.json', 'none-*.json');
  expect(stateIn('issues.json').tests).toEqual({});
  expect(github.issues[1]).toMatchObject({ open: false, comments: [expect.stringContaining('No flake in 14 days')] });
  rmSync(join(dir, 'flaky-quarantine.json'));
});

it('warns, and still gates, where issues are on but GitHub is not configured', async () => {
  writeFileSync(join(dir, 'flaky-quarantine.json'), JSON.stringify({ reports: ['junit.xml'], issues: true }));
  const unconfigured = await run(['--sha', 's9', '--branch', 'feature'], '1', 'b');
  expect(unconfigured.code).toBe(1);
  expect(unconfigured.out).toContain('flaky-quarantine: warning: no issues are kept: issues need GITHUB_REPOSITORY and GITHUB_TOKEN or GH_TOKEN');
  rmSync(join(dir, 'flaky-quarantine.json'));
});

it('keeps one issue, and its number, through a save that is refused and retried on a newer state', async () => {
  const flake = { at: new Date().toISOString(), kind: 'flaky' as const, sha: 's', branch: 'main', job: 'j' };
  const older: State = { version: 1, tests: { a: { events: [flake] } } };
  const newer: State = { version: 1, tests: { a: { events: [flake] }, b: { events: [{ ...flake, kind: 'failed' }] } } };
  const saved: State[] = [];
  const store: Store = {
    load: () => ({ state: newer, base: 'newer' }),
    save: (state, base) => {
      saved.push(state);
      return base === 'newer';
    },
  };
  const github = fakeGitHub();
  const warnings: string[] = [];
  const warn = (text: string): void => void warnings.push(text);
  await save(store, { state: older, base: 'older' }, (state) => state, 'm', issueKeeper(github, DEFAULTS, warn), warn);
  expect(github.issues).toHaveLength(1);
  expect(saved.map((state) => Object.keys(state.tests))).toEqual([['a'], ['a', 'b']]);
  expect(saved.map((state) => state.tests.a?.issue?.number)).toEqual([1, 1]);
  expect(warnings).toEqual([]);
});
