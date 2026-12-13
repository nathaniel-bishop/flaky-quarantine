// What a run ran: its commit, branch and job, from the CI's environment, or from git on a machine that is not CI.
// The commit's tree is always git's.
import { spawnSync } from 'node:child_process';
import type { Run } from './rules.js';

export interface RunFlags {
  sha?: string;
  branch?: string;
  job?: string;
  /** What tells this job from others of the same name: a matrix's Node version, say. */
  variant?: string;
}

const join = (...parts: Array<string | undefined>): string => parts.filter((part) => part).join('/');

function detected(env: NodeJS.ProcessEnv): Partial<Run> {
  if (env.GITHUB_ACTIONS === 'true') {
    return {
      sha: env.GITHUB_SHA,
      // A pull request's own branch, not the `123/merge` ref it runs on.
      branch: env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME,
      // A matrix's jobs share GITHUB_JOB; the platform tells the usual ones apart, `--variant` the rest.
      job: join(env.GITHUB_WORKFLOW, env.GITHUB_JOB, env.RUNNER_OS, env.RUNNER_ARCH),
      url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    };
  }
  if (env.GITLAB_CI === 'true') {
    return {
      sha: env.CI_COMMIT_SHA,
      branch: env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_REF_NAME,
      job: env.CI_JOB_NAME,
      url: env.CI_JOB_URL,
    };
  }
  return {};
}

export interface RunInfo {
  run: Run;
  /**
   * Which of `sha`, `branch` and `job` nothing says. A run recorded without them could not be told from another: a
   * failure in one job and a pass in a second would be taken for one flaky test.
   */
  unknown: string[];
}

export function runInfo(env: NodeJS.ProcessEnv, cwd: string, flags: RunFlags): RunInfo {
  const git = (...args: string[]): string | undefined => {
    const done = spawnSync('git', args, { cwd, encoding: 'utf8' });
    return done.status === 0 ? done.stdout.trim() : undefined;
  };
  const found = detected(env);
  const sha = flags.sha || found.sha || git('rev-parse', 'HEAD');
  // git says HEAD for a checkout of a commit, as a CI's is: no branch.
  const branch = flags.branch || found.branch || [git('rev-parse', '--abbrev-ref', 'HEAD')].find((name) => name !== 'HEAD');
  const job = flags.job || found.job;
  const run: Run = { sha: sha || 'unknown', branch: branch || 'unknown', job: join(job || 'local', flags.variant) };
  if (found.url) run.url = found.url;
  // Only for a commit id, which is all git is asked about, and only where the checkout has that commit.
  const tree = sha && /^[0-9a-f]{7,64}$/i.test(sha) ? git('rev-parse', '--verify', '--quiet', `${sha}^{tree}`) : undefined;
  if (tree) run.tree = tree;
  return { run, unknown: [sha ? '' : 'sha', branch ? '' : 'branch', job ? '' : 'job'].filter((name) => name) };
}
