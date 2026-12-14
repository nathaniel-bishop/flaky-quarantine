// One GitHub issue per quarantined test (config `issues`): opened when the test is quarantined, closed when it is
// released, and a person who closes it releases the test. Every call can fail; none is the reason a run fails.
//
// The state is saved with compare-and-swap, so a save can be refused and the change made again on a newer state. The
// order of work keeps that safe: issues are found or opened before the save (an issue opened by a save that is refused
// is found again, by this process or by its title, not opened twice) and closed only after a save that dropped them.
import type { Config } from './config.js';
import { cell } from './report.js';
import { autoQuarantined, byId, type Event, type Issue, type State } from './rules.js';

export interface GitHub {
  /** The open issues that carry {@link LABEL}. */
  openIssues(): Promise<Array<Issue & { title: string }>>;
  createIssue(title: string, body: string): Promise<Issue>;
  isClosed(number: number): Promise<boolean>;
  closeIssue(number: number, comment: string): Promise<void>;
}

/** On every issue flaky-quarantine opens: the issues it lists to find one that another job has just opened. */
export const LABEL = 'flaky-quarantine';

/** GitHub's REST API, for the repository the environment names. Throws where it names none, or no token. */
export function gitHub(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch): GitHub {
  const repo = env.GITHUB_REPOSITORY;
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  const missing = [repo ? '' : 'GITHUB_REPOSITORY', token ? '' : 'GITHUB_TOKEN or GH_TOKEN'].filter((name) => name);
  if (missing.length > 0) throw new Error(`issues need ${missing.join(' and ')}`);
  const base = `${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${repo}`;

  const call = async (method: string, path: string, body?: object): Promise<any> => {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'flaky-quarantine',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub ${method} ${path}: ${response.status} ${response.statusText}`);
    return response.json();
  };
  const issue = (found: { number: number; html_url: string }): Issue => ({ number: found.number, url: found.html_url });

  return {
    // One page: a hundred quarantined tests at once is past what issues are for.
    openIssues: async () =>
      ((await call('GET', `/issues?state=open&labels=${LABEL}&per_page=100`)) as any[])
        .filter((found) => !found.pull_request)
        .map((found) => ({ ...issue(found), title: found.title })),
    createIssue: async (title, body) => issue(await call('POST', '/issues', { title, body, labels: [LABEL] })),
    isClosed: async (number) => (await call('GET', `/issues/${number}`)).state === 'closed',
    closeIssue: async (number, comment) => {
      await call('POST', `/issues/${number}/comments`, { body: comment });
      await call('PATCH', `/issues/${number}`, { state: 'closed' });
    },
  };
}

/** GitHub's limit on a title; ids are cut the same way every time, so a title still finds its issue. */
export const issueTitle = (id: string): string => `Flaky test: ${id}`.slice(0, 256);

/** Text in a code span, whatever backticks it holds, and safe in a table cell. */
function code(text: string): string {
  const fence = '`'.repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  return `${fence} ${cell(text)} ${fence}`;
}

export function issueBody(id: string, events: readonly Event[], config: Config): string {
  return [
    `flaky-quarantine has quarantined ${code(id)}: it passed and failed on the same code. It keeps running, and its failures`,
    'no longer fail the build.',
    '',
    '| when | result | branch | commit | run |',
    '| --- | --- | --- | --- | --- |',
    ...events.map(
      (event) =>
        `| ${event.at.slice(0, 16).replace('T', ' ')} | ${event.kind} | ${code(event.branch)} | ` +
        `${code(event.sha.slice(0, 7))} | ${event.url ? `[run](${event.url})` : ''} |`,
    ),
    '',
    `It is released, and this issue closed, after ${config.days} days with no flake. Close this issue when the test is`,
    'fixed to release it now.',
  ].join('\n');
}

export interface Issues {
  /** The state without the tests whose issue a person has closed: fixed, so released. */
  release(state: State): Promise<State>;
  /** The state with an issue for each test quarantined on its evidence: found by its title, or opened. */
  open(state: State): Promise<State>;
  /** After `after` is saved on top of `before`: closes the issues of the tests that aged out. */
  close(before: State, after: State): Promise<void>;
}

/** Where config `issues` is off: nothing is kept. */
export const NO_ISSUES: Issues = { release: async (state) => state, open: async (state) => state, close: async () => {} };

/** Keeps the issues for the state's saves in one process: what it learns is kept across a save's retries. */
export function issueKeeper(github: GitHub, config: Config, warn: (text: string) => void): Issues {
  /** By issue number: whether a person has closed it. */
  const closed = new Map<number, boolean>();
  /** Issues this process opened or adopted, by test id, so a retry does not open another. */
  const mine = new Map<string, { issue: Issue; opened: boolean }>();
  const failed = (what: string, error: unknown): void => warn(`${what} (${(error as Error).message})`);

  return {
    async release(state) {
      const next: State = { ...state, tests: byId(state.tests) };
      const numbers = Object.values(state.tests).flatMap((test) => (test.issue ? [test.issue.number] : []));
      if (numbers.some((number) => !closed.has(number))) {
        // One request says which are open; only an issue that is not among them is asked after by itself.
        const open = await github.openIssues().catch(() => []);
        for (const { number } of open) if (!closed.has(number)) closed.set(number, false);
      }
      for (const [id, test] of Object.entries(state.tests)) {
        if (test.issue === undefined) continue;
        const { number } = test.issue;
        if (!closed.has(number)) {
          try {
            closed.set(number, await github.isClosed(number));
          } catch (error) {
            closed.set(number, false); // fail safe: the quarantine stands
            failed(`could not read issue #${number}`, error);
          }
        }
        if (closed.get(number)) delete next.tests[id];
      }
      return next;
    },

    async open(state) {
      const next: State = { ...state, tests: byId(state.tests) };
      let open: Map<string, Issue> | undefined;
      for (const [id, test] of Object.entries(state.tests)) {
        const had = mine.get(id);
        if (test.issue !== undefined) {
          // Another job opened one too, between our look and our save: theirs was saved, so ours goes.
          if (had?.opened && had.issue.number !== test.issue.number) {
            mine.delete(id);
            await github.closeIssue(had.issue.number, `Duplicate of #${test.issue.number}.`).catch((error) =>
              failed(`could not close duplicate issue #${had.issue.number}`, error),
            );
          }
          continue;
        }
        if (!autoQuarantined(id, state, config)) continue;
        try {
          let kept = had;
          if (kept === undefined) {
            // Listed once, and only where an issue is wanted: another job may have opened it a moment ago.
            open ??= new Map((await github.openIssues()).map(({ title, ...found }) => [title, found]));
            const found = open.get(issueTitle(id));
            kept = { issue: found ?? (await github.createIssue(issueTitle(id), issueBody(id, test.events, config))), opened: !found };
            mine.set(id, kept);
          }
          next.tests[id] = { ...test, issue: kept.issue };
        } catch (error) {
          failed(`no issue for ${id}`, error);
        }
      }
      return next;
    },

    async close(before, after) {
      for (const [id, test] of Object.entries(before.tests)) {
        // Gone because it aged out, not because a person closed its issue: that one is closed already.
        if (test.issue === undefined || Object.hasOwn(after.tests, id) || closed.get(test.issue.number)) continue;
        const { number } = test.issue;
        await github
          .closeIssue(number, `No flake in ${config.days} days: flaky-quarantine has released this test from quarantine.`)
          .catch((error) => failed(`could not close issue #${number}`, error));
      }
    },
  };
}
