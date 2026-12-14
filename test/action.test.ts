import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { recordAction, runAction } from '../src/action.js';
import type { Io } from '../src/cli.js';
import type { State } from '../src/rules.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'flaky-quarantine-action-'));
  copyFileSync(join(import.meta.dirname, 'fixtures', 'action', 'runner.mjs'), join(dir, 'runner.mjs'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A state in which t.test.ts's test `a` is quarantined: it flaked on main a moment ago. */
const quarantined = (): State => ({
  version: 1,
  tests: {
    't.test.ts > a': { events: [{ at: new Date().toISOString(), kind: 'flaky', sha: 's0', branch: 'main', job: 'j' }] },
  },
});

/** GitHub's API serving `state` as the state file, or saying there is none; and the requests it got. */
function api(state: State | undefined): { fetch: typeof fetch; asked: Array<{ url: string; authorization: string }> } {
  const asked: Array<{ url: string; authorization: string }> = [];
  const serve = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    asked.push({ url: String(url), authorization: (init?.headers as Record<string, string>).authorization ?? '' });
    return state === undefined ? new Response('', { status: 404 }) : new Response(JSON.stringify(state));
  };
  return { fetch: serve as typeof fetch, asked };
}

/** A step of the run action in a job of GitHub Actions, with `inputs` and the state GitHub's API serves. */
async function step(inputs: Record<string, string>, state?: State) {
  const lines: string[] = [];
  const served = api(state);
  const io: Io = {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_API_URL: 'https://api.github.example',
      GITHUB_SHA: 's1',
      GITHUB_REF_NAME: 'feature',
      GITHUB_WORKFLOW: 'ci',
      GITHUB_JOB: 'test',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_SERVER_URL: 'https://github.example',
      GITHUB_RUN_ID: '7',
      RUNNER_OS: 'Linux',
      RUNNER_ARCH: 'X64',
      RUNNER_TEMP: join(dir, 'temp'),
      GITHUB_OUTPUT: join(dir, 'output.txt'),
      FLAKY_QUARANTINE_TOKEN: 'secret',
      INPUT_REPORT: 'reports/junit.xml',
      ...inputs,
    },
    out: (line) => lines.push(line),
    fetch: served.fetch,
  };
  const code = await runAction(io);
  const outputs = Object.fromEntries(
    (existsSync(join(dir, 'output.txt')) ? readFileSync(join(dir, 'output.txt'), 'utf8') : '')
      .split('\n')
      .filter((line) => line)
      .map((line) => line.split(/=(.*)/s).slice(0, 2)),
  );
  return { code, out: lines.join('\n'), outputs: outputs as Record<string, string>, asked: served.asked };
}

it('runs the command, fails on a failure, and names the observations after the job', async () => {
  const { code, outputs } = await step({ INPUT_COMMAND: 'node runner.mjs 1 a', INPUT_VARIANT: 'node 24' });

  expect(code).toBe(1);
  expect(outputs['exit-code']).toBe('1');
  expect(outputs['artifact-name']).toBe('flaky-quarantine-1-test-Linux-X64-node-24');
  const seen = JSON.parse(readFileSync(outputs.observations ?? '', 'utf8'));
  expect(seen.job).toBe('ci/test/Linux/X64/node 24');
});

it('reads the quarantined tests through the API with the token, which the test command never sees', async () => {
  const { code, out, asked } = await step({ INPUT_COMMAND: 'node runner.mjs 1 a' }, quarantined());

  expect(out).toContain('1 quarantined and ignored');
  expect(code).toBe(0);
  expect(asked).toEqual([
    { url: 'https://api.github.example/repos/o/r/contents/state.json?ref=flaky-tests', authorization: 'Bearer secret' },
  ]);
  expect(readFileSync(join(dir, 'reports', 'token.txt'), 'utf8')).toBe('no token');
});

it('decides from the outcome of a test step that already ran', async () => {
  spawnSync('node', ['runner.mjs', '0'], { cwd: dir });
  // The tests crashed after writing a report with no failure in it.
  expect((await step({ INPUT_TEST_OUTCOME: 'failure' })).code).toBe(1);
  expect((await step({ INPUT_TEST_OUTCOME: 'success' })).code).toBe(0);

  const skipped = await step({ INPUT_TEST_OUTCOME: 'skipped' });
  expect(skipped.code).toBe(2);
  expect(skipped.out).toContain('::error::flaky-quarantine: test-outcome must be "success" or "failure", not "skipped"');
});

it('gives a second use in one job a name of its own', async () => {
  await step({ INPUT_COMMAND: 'node runner.mjs 0' });
  const second = await step({ INPUT_COMMAND: 'node runner.mjs 0' });

  expect(second.outputs['artifact-name']).toBe('flaky-quarantine-1-test-Linux-X64-2');
});

it('refuses a mode it does not know', async () => {
  const { code, out } = await step({ INPUT_COMMAND: 'node runner.mjs 0', INPUT_MODE: 'both' });

  expect(code).toBe(2);
  expect(out).toContain('mode must be "artifact" or "direct", not "both"');
});

it('records the downloaded observations on the state branch, and nothing for a fork', async () => {
  const git = (cwd: string, ...args: string[]): string => {
    const done = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (done.status !== 0) throw new Error(`git ${args.join(' ')}: ${done.stderr}`);
    return done.stdout.trim();
  };
  git(dir, 'init', '--quiet', '--bare', 'remote.git');
  git(dir, 'clone', '--quiet', join(dir, 'remote.git'), 'work');
  const ran = await step({ INPUT_COMMAND: 'node runner.mjs 1 a' });
  // As download-artifact leaves them: a folder per artifact.
  const downloaded = join(dir, 'downloaded', ran.outputs['artifact-name'] ?? '');
  mkdirSync(downloaded, { recursive: true });
  copyFileSync(ran.outputs.observations ?? '', join(downloaded, 'observations.json'));
  writeFileSync(join(dir, 'downloaded', 'notes.txt'), 'not one of them');

  const lines: string[] = [];
  const io = (more: Record<string, string>): Io => ({
    cwd: join(dir, 'work'),
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_SHA: 's1',
      GITHUB_REF_NAME: 'feature',
      INPUT_OBSERVATIONS: join(dir, 'downloaded'),
      ...more,
    },
    out: (line) => lines.push(line),
  });

  expect(await recordAction(io({ INPUT_HEAD_REPOSITORY: 'someone/fork' }))).toBe(0);
  expect(lines.join('\n')).toContain('a pull request from a fork cannot write the state');
  expect(git(dir, '--git-dir', 'remote.git', 'branch', '--list')).toBe('');

  expect(await recordAction(io({ INPUT_HEAD_REPOSITORY: 'o/r' }))).toBe(0);
  const state = JSON.parse(git(dir, '--git-dir', 'remote.git', 'show', 'flaky-tests:state.json')) as State;
  expect(state.tests['t.test.ts > a']?.events.map((event) => [event.kind, event.branch, event.job])).toEqual([
    ['failed', 'feature', 'ci/test/Linux/X64'],
  ]);
});

it('keeps the state in a file of your own where the inputs name one, and asks GitHub nothing', async () => {
  writeFileSync(join(dir, 'own.json'), JSON.stringify(quarantined()));
  const ran = await step({ INPUT_COMMAND: 'node runner.mjs 1 a,b', INPUT_STATE: 'own.json' }, quarantined());
  expect(ran.out).toContain('1 failed, 1 quarantined and ignored');
  expect(ran.asked).toEqual([]);

  const downloaded = join(dir, 'downloaded');
  mkdirSync(downloaded);
  copyFileSync(ran.outputs.observations ?? '', join(downloaded, 'observations.json'));
  const env = { GITHUB_ACTIONS: 'true', GITHUB_SHA: 's1', GITHUB_REF_NAME: 'feature', INPUT_OBSERVATIONS: downloaded, INPUT_STATE: 'own.json' };
  expect(await recordAction({ cwd: dir, env, out: () => {} })).toBe(0);
  const state = JSON.parse(readFileSync(join(dir, 'own.json'), 'utf8')) as State;
  expect(state.tests['t.test.ts > b']?.events).toMatchObject([{ kind: 'failed', branch: 'feature' }]);
});

it('says so where there is nothing to record', async () => {
  const lines: string[] = [];
  const code = await recordAction({
    cwd: dir,
    env: { INPUT_OBSERVATIONS: join(dir, 'none') },
    out: (line) => lines.push(line),
  });

  expect(code).toBe(0);
  expect(lines).toEqual(['flaky-quarantine: no observations in this run; nothing to record.']);
});
