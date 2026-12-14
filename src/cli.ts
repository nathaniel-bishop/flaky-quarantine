// The command line: `run` wraps a test command, reads its reports, decides the exit code and records what went wrong
// (or writes it to a file, for `record` to apply in a job that may write); `status` lists what is known.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runInfo } from './ci.js';
import { loadConfig, type Config } from './config.js';
import { gitHub, issueKeeper, NO_ISSUES, type GitHub, type Issues } from './github.js';
import { writeJson } from './json.js';
import { observe, readObservations, resultsOf, type Observations } from './observations.js';
import { runLines, runMarkdown, statuses, statusLines } from './report.js';
import { expand, readReports, type Results } from './results.js';
import { emptyState, exitCode, gate, prune, record, type Run, type State } from './rules.js';
import { fileStore, gitHubReader, gitStore, type Loaded, type Store } from './store.js';

export interface Io {
  cwd: string;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  now?: () => Date;
  /** GitHub, for config `issues`. Made from the environment where not given. */
  github?: GitHub;
  /** For reading the state through GitHub's API ({@link TOKEN}). */
  fetch?: typeof fetch;
}

/**
 * A GitHub token for `run --observations` to read the state with through GitHub's API, in place of git. The run
 * action sets it. It is the tool's alone: the test command does not get it.
 */
export const TOKEN = 'FLAKY_QUARANTINE_TOKEN';

const HELP = `Usage:
  flaky-quarantine run [options] [-- <test command>]   run the tests; fail only on a failure that is not quarantined
  flaky-quarantine record [options] <file...>          record observation files (globs) that run --observations wrote
  flaky-quarantine status [--json]                     list the tests that have failed or flaked lately
  flaky-quarantine --version | --help

Options:
  --report <glob>       report files to read: JUnit XML, or flaky-quarantine JSON (repeatable; default: the config's "reports")
  --observations <file> run: write what this run saw to the file for record, instead of saving the state
  --exit-code <n>       run, without a test command: the exit code of the test command, which ran in a step of its own
  --config <file>       the config file (default: flaky-quarantine.json, where there is one)
  --state <file>        keep the state in this file instead of on the git branch
  --variant <name>      what tells this job from others of the same name (a matrix's Node version, say)
  --sha, --branch, --job <value>   the run's commit, branch and job, where the CI's environment does not say
  --dry-run             decide the exit code, record nothing
  --json                status: print JSON

Environment:
  FLAKY_QUARANTINE_TOKEN   run --observations under GitHub Actions: a token to read the state with through GitHub's
                           API, where the checkout keeps no credentials for git. Not passed on to the test command.

Without a test command, run reads reports that are already there and exits 1 on a failure that is not quarantined.
Give it --exit-code too, and it decides as if it had run the command: a crash with no failed test stays a failure.
record exits 0 whatever happens to the state: it warns instead.

Exit codes: run exits with the test command's own code, or 0 where every failed test is quarantined; without a
command, 1 on a failure that is not quarantined. 2 is a mistake in the command line or the config.`;

const OPTIONS = {
  report: { type: 'string', multiple: true },
  observations: { type: 'string' },
  'exit-code': { type: 'string' },
  config: { type: 'string' },
  state: { type: 'string' },
  variant: { type: 'string' },
  sha: { type: 'string' },
  branch: { type: 'string' },
  job: { type: 'string' },
  'dry-run': { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];
type Warn = (text: string) => void;

/** How often a save is tried while other jobs keep writing the state. */
const SAVE_TRIES = 5;

/** One argument for Windows' shell: as it is where it is plain, in double quotes otherwise. */
const quote = (arg: string): string => (/^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`);

/**
 * Runs the test command and returns its exit code. A command given as one string is the shell's to read as written.
 * One given as several arguments is run with exactly those: with no shell, so that nothing in them is expanded, but on
 * Windows, where `npm` is `npm.cmd` and only the shell runs it, so each is quoted for it.
 */
function exec(command: readonly string[], io: Io): number {
  const { [TOKEN]: _ours, ...env } = io.env;
  const options = { stdio: 'inherit', cwd: io.cwd, env } as const;
  const [program = '', ...args] = command;
  const done =
    command.length === 1
      ? spawnSync(program, { ...options, shell: true })
      : process.platform === 'win32'
        ? spawnSync(command.map(quote).join(' '), { ...options, shell: true })
        : spawnSync(program, args, options);
  if (done.error) throw done.error;
  return done.status ?? 1;
}

const nowOf = (io: Io): Date => io.now?.() ?? new Date();

const storeOf = (flags: Flags, config: Config, io: Io): Store =>
  flags.state === undefined ? gitStore(io.cwd, config.remote, config.stateBranch) : fileStore(resolve(io.cwd, flags.state));

/** Under GitHub Actions a warning is an annotation, shown on the run's page, where a line in a long log is missed. */
function warner(io: Io): Warn {
  if (io.env.GITHUB_ACTIONS !== 'true') return (text) => io.out(`flaky-quarantine: warning: ${text}`);
  const escape = (text: string): string => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return (text) => io.out(`::warning::${escape(`flaky-quarantine: ${text}`)}`);
}

function issuesOf(config: Config, io: Io, warn: Warn): Issues {
  if (!config.issues) return NO_ISSUES;
  try {
    return issueKeeper(io.github ?? gitHub(io.env), config, warn);
  } catch (error) {
    warn(`no issues are kept: ${(error as Error).message}`);
    return NO_ISSUES;
  }
}

/**
 * Applies `change` to the latest state and saves it: compare-and-swap, so where another job saved first the state is
 * loaded again and the change made again. Issues are kept on the way ({@link issueKeeper} says in what order). Never
 * throws: bookkeeping is never the reason a run fails, so what goes wrong is a warning.
 */
export async function save(
  store: Store,
  loaded: Loaded,
  change: (state: State) => State,
  message: string,
  issues: Issues,
  warn: Warn,
): Promise<void> {
  try {
    for (let attempt = 1; ; attempt++) {
      const next = await issues.open(change(await issues.release(loaded.state)));
      if (JSON.stringify(next) === JSON.stringify(loaded.state)) return;
      if (store.save(next, loaded.base, message)) {
        await issues.close(loaded.state, next);
        return;
      }
      if (attempt === SAVE_TRIES) throw new Error('other jobs kept writing it');
      loaded = await store.load();
    }
  } catch (error) {
    warn(`the state was not saved (${(error as Error).message})`);
  }
}

/** The exit code of a test command that ran before `run` did: `--exit-code`. */
function givenCode(flags: Flags, command: readonly string[]): number | undefined {
  const given = flags['exit-code'];
  if (given === undefined) return undefined;
  if (command.length > 0) throw new Error('--exit-code is for a test command that already ran: leave out one of the two');
  if (!/^\d{1,3}$/.test(given) || Number(given) > 255) throw new Error(`--exit-code must be 0 to 255, not "${given}"`);
  return Number(given);
}

/**
 * Adds runs' results to the state and saves it. The commit and branch are `info`'s; each run names its job. With no
 * run, what has aged out still goes.
 */
async function recordRuns(
  runs: ReadonlyArray<{ job: string; results: Results }>,
  info: Run,
  store: Store,
  loaded: Loaded,
  config: Config,
  io: Io,
  now: Date,
): Promise<void> {
  const warn = warner(io);
  const skipped = new Set<string>();
  const change = (from: State): State =>
    runs.reduce((state, seen) => {
      const next = record(state, seen.results, { ...info, job: seen.job }, config, now);
      if (next.skipped) skipped.add(seen.job);
      return next.state;
    }, prune(from, config, now));
  const jobs = [...new Set(runs.map((seen) => seen.job))].join(', ') || 'nothing';
  await save(store, loaded, change, `flaky-quarantine: ${jobs} @ ${info.sha.slice(0, 7)}`, issuesOf(config, io, warn), warn);
  for (const job of skipped) {
    warn(`more than ${config.maxFailures} tests failed or flaked in ${job}: not taken as evidence of flaky tests`);
  }
}

/** What is missing of a run that cannot be recorded: said so that it is not missed in silence. */
const unnamed = (unknown: readonly string[]): string =>
  `nothing says this run's ${unknown.join(' and ')}: pass ${unknown.map((name) => `--${name}`).join(' and ')}`;

async function run(flags: Flags, command: readonly string[], io: Io): Promise<number> {
  const config = loadConfig(flags.config, io.cwd);
  const warn = warner(io);
  const patterns = flags.report?.length ? flags.report : config.reports;

  const given = givenCode(flags, command);
  const started = Date.now();
  // The test command's exit code: run here, given, or not known.
  const ran = command.length > 0 ? exec(command, io) : given;
  // A report older than the command was written by an earlier run. (Two seconds' grace for coarse file times.)
  const reports = readReports(patterns, io.cwd, command.length > 0 ? started - 2000 : 0, config.duplicatesAreRetries);
  if (reports.stale.length > 0) warn(`left unread, written before this run: ${reports.stale.join(', ')}`);
  if (reports.files.length === 0) {
    warn(`no report matches ${patterns.join(', ')}`);
    return ran ?? 2;
  }

  const now = nowOf(io);
  const store = storeOf(flags, config, io);
  // A run that only reads (what it saw goes to a file) reads through GitHub's API where it was given a token.
  const token = io.env[TOKEN];
  const reads = flags.observations !== undefined && flags.state === undefined && token && io.env.GITHUB_REPOSITORY;
  let loaded: Loaded | undefined;
  try {
    loaded = await (reads ? gitHubReader(io.env, token, config.stateBranch, io.fetch) : store).load();
  } catch (error) {
    // Fail safe: with no state nothing is quarantined but the config's own list.
    warn(`the state could not be read, so only the config's "always" is quarantined (${(error as Error).message})`);
  }

  const state = prune(loaded?.state ?? emptyState(), config, now);
  const verdict = gate(reports.results, state, config);
  const code = exitCode(ran, verdict);

  for (const line of runLines(verdict, state, config)) io.out(line);
  const section = runMarkdown(verdict, state, config);
  if (section !== '' && io.env.GITHUB_STEP_SUMMARY) appendFileSync(io.env.GITHUB_STEP_SUMMARY, `${section}\n`);

  const { run: info, unknown } = runInfo(io.env, io.cwd, flags);
  const troubled = verdict.failed.length + verdict.ignored.length + verdict.flaky.length > 0;
  if (flags.observations !== undefined) {
    // The job is all the file says of the run: without it, two jobs' files would be taken for one job's.
    if (unknown.includes('job')) {
      if (troubled) warn(`the observations were not written: ${unnamed(['job'])}`);
      return code;
    }
    try {
      writeJson(resolve(io.cwd, flags.observations), observe(reports.results, loaded?.state, info.job, now));
    } catch (error) {
      warn(`the observations were not written (${(error as Error).message})`);
    }
    return code;
  }

  if (flags['dry-run'] || loaded === undefined) return code;
  // Recorded where the run is named: by the CI's environment, by the options, or by a state file the caller chose.
  // On a developer's machine none of them does, and the shared state is left alone.
  if (flags.state === undefined && unknown.length > 0) {
    if (troubled) io.out(`flaky-quarantine: not recorded: ${unnamed(unknown)}`);
    return code;
  }
  await recordRuns([{ job: info.job, results: reports.results }], info, store, loaded, config, io, now);
  return code;
}

/**
 * Applies observation files to the state. The commit and branch are this job's own: the files come from jobs that ran
 * the project's code, and are trusted with no more than the job's name and how its tests ended.
 */
async function recordFiles(flags: Flags, patterns: readonly string[], io: Io): Promise<number> {
  if (patterns.length === 0) throw new Error('record needs the observation files: flaky-quarantine record <file...>');
  const config = loadConfig(flags.config, io.cwd);
  const warn = warner(io);
  const files = expand(patterns, io.cwd);
  if (files.length === 0) warn(`no observation file matches ${patterns.join(', ')}`);
  const observed: Observations[] = [];
  for (const file of files) {
    try {
      observed.push(readObservations(resolve(io.cwd, file)));
    } catch (error) {
      warn(`${file} left out (${(error as Error).message})`);
    }
  }
  // In the order they were seen: a failure and the rerun that passed are one flake only in that order.
  observed.sort((a, b) => a.at.localeCompare(b.at));

  const store = storeOf(flags, config, io);
  let loaded: Loaded;
  try {
    loaded = await store.load();
  } catch (error) {
    warn(`the state could not be read, so nothing was recorded (${(error as Error).message})`);
    return 0;
  }
  const { run: info, unknown } = runInfo(io.env, io.cwd, flags);
  const missing = unknown.filter((name) => name !== 'job'); // each file names its job
  if (flags.state === undefined && missing.length > 0) {
    warn(`nothing was recorded: ${unnamed(missing)}`);
    return 0;
  }
  const runs = observed.map((seen) => ({ job: seen.job, results: resultsOf(seen) }));
  await recordRuns(runs, info, store, loaded, config, io, nowOf(io));
  return 0;
}

async function status(flags: Flags, io: Io): Promise<number> {
  const config = loadConfig(flags.config, io.cwd);
  const state = prune((await storeOf(flags, config, io).load()).state, config, nowOf(io));
  const tests = statuses(state, config);
  if (flags.json) io.out(JSON.stringify(tests, null, 2));
  else for (const line of statusLines(tests, config)) io.out(line);
  return 0;
}

/** Runs the command line and returns the exit code. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  const split = argv.indexOf('--');
  const command = split < 0 ? [] : argv.slice(split + 1);
  try {
    const { values, positionals } = parseArgs({
      args: split < 0 ? [...argv] : argv.slice(0, split),
      options: OPTIONS,
      allowPositionals: true,
    });
    const [verb, ...rest] = positionals;
    if (values.version) {
      // The package's own, beside the built files in the package and in the repository alike.
      io.out((createRequire(import.meta.url)('../package.json') as { version: string }).version);
      return 0;
    }
    const asked = values.help || verb === 'help';
    if (asked || verb === undefined) {
      io.out(HELP);
      return asked ? 0 : 2;
    }
    if (verb === 'record') return await recordFiles(values, rest, io);
    if (rest.length > 0) throw new Error(`unexpected "${rest[0]}": put the test command after --`);
    if (verb === 'run') return await run(values, command, io);
    if (verb === 'status') return await status(values, io);
    throw new Error(`unknown command "${verb}"`);
  } catch (error) {
    io.out(`flaky-quarantine: ${(error as Error).message}`);
    return 2;
  }
}
