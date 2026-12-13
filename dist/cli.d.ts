import { type GitHub, type Issues } from './github.js';
import { type State } from './rules.js';
import { type Loaded, type Store } from './store.js';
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
export declare const TOKEN = "FLAKY_QUARANTINE_TOKEN";
type Warn = (text: string) => void;
/**
 * Applies `change` to the latest state and saves it: compare-and-swap, so where another job saved first the state is
 * loaded again and the change made again. Issues are kept on the way ({@link issueKeeper} says in what order). Never
 * throws: bookkeeping is never the reason a run fails, so what goes wrong is a warning.
 */
export declare function save(store: Store, loaded: Loaded, change: (state: State) => State, message: string, issues: Issues, warn: Warn): Promise<void>;
/** Runs the command line and returns the exit code. */
export declare function main(argv: readonly string[], io: Io): Promise<number>;
export {};
