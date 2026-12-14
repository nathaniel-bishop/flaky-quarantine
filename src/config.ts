// The optional `flaky-quarantine.json` at the repository's root. Every key has a default.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface Config {
  /** Globs of the report files a run writes. */
  reports: string[];
  /** The branch that holds the state, and the remote it is on. */
  stateBranch: string;
  remote: string;
  /** Branches whose code is meant to pass: one flake there is proof enough. `*` matches anything. */
  stableBranches: string[];
  /** How long a flake counts: a test with none for this many days is healthy again. */
  days: number;
  /** Whether a test found flaky is quarantined. Off: tests are found and listed, and only `always` is quarantined. */
  autoQuarantine: boolean;
  /** A run with more failed or flaky tests than this is not taken as evidence: the machine, not the tests. */
  maxFailures: number;
  /** Test ids quarantined whatever is known of them, and ids never quarantined. `*` matches anything. */
  always: string[];
  never: string[];
  /**
   * Whether two test cases of one id in one suite of a JUnit report are two tries of one test, not two tests. For
   * runners that write each try as a test case of its own and cannot have two tests of one name in a suite:
   * gotestsum's `--rerun-fails`. Off, the worse of the two stands.
   */
  duplicatesAreRetries: boolean;
  /** Whether each quarantined test gets a GitHub issue, closed when it is released. Closing it releases the test. */
  issues: boolean;
}

export const DEFAULTS: Config = {
  reports: ['**/junit*.xml'],
  stateBranch: 'flaky-tests',
  remote: 'origin',
  stableBranches: ['main', 'master', 'gh-readonly-queue/*'],
  days: 14,
  autoQuarantine: true,
  maxFailures: 20,
  always: [],
  never: [],
  duplicatesAreRetries: false,
  issues: false,
};

export const CONFIG_FILE = 'flaky-quarantine.json';

/** The repository's `flaky-quarantine.json`: in `cwd` or the nearest folder above it, no further up than the repository's root. */
function findConfig(cwd: string): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, CONFIG_FILE))) return join(dir, CONFIG_FILE);
    if (existsSync(join(dir, '.git')) || dirname(dir) === dir) return undefined;
  }
}

/** The config at `path`, or the repository's `flaky-quarantine.json` where there is one. An unknown key is an error. */
export function loadConfig(path: string | undefined, cwd: string): Config {
  const file = path === undefined ? findConfig(cwd) : resolve(cwd, path);
  if (file === undefined) return DEFAULTS;
  if (!existsSync(file)) throw new Error(`no config at ${file}`);
  let given: unknown;
  try {
    given = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`);
  }
  if (typeof given !== 'object' || given === null || Array.isArray(given)) throw new Error(`${file}: must be a JSON object`);
  const config: Record<string, unknown> = { ...DEFAULTS };
  for (const [key, value] of Object.entries(given)) {
    if (key === '$schema') continue; // an editor's, not ours
    const standard = Object.hasOwn(DEFAULTS, key) ? (DEFAULTS as unknown as Record<string, unknown>)[key] : undefined;
    if (standard === undefined) throw new Error(`${file}: unknown key "${key}"`);
    const fits = Array.isArray(standard)
      ? Array.isArray(value) && value.every((item) => typeof item === 'string')
      : typeof value === typeof standard;
    if (!fits) throw new Error(`${file}: "${key}" must be ${Array.isArray(standard) ? 'a list of strings' : `a ${typeof standard}`}`);
    if (typeof value === 'number' && !(Number.isFinite(value) && value >= 0)) throw new Error(`${file}: "${key}" must be 0 or more`);
    config[key] = value;
  }
  return config as unknown as Config;
}

/** Whether `value` matches one of `patterns`: literal text, with `*` for any run of characters. */
export function matches(patterns: readonly string[], value: string): boolean {
  return patterns.some((pattern) => {
    if (!pattern.includes('*')) return pattern === value;
    const source = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp(`^${source}$`, 's').test(value);
  });
}
