import { type State } from './rules.js';
export interface Loaded {
    state: State;
    /** What the state was read from: `save` writes only on top of this. */
    base?: string;
}
export interface Store {
    /** Throws where the state cannot be reached. */
    load(): Loaded | Promise<Loaded>;
    /** Saves on top of `base`. False where the state has moved on since it was loaded: load again and retry. */
    save(state: State, base: string | undefined, message: string): boolean;
}
/** A store that is read at once, as git and a file are. */
export interface SyncStore extends Store {
    load(): Loaded;
}
export declare const STATE_FILE = "state.json";
/** The state in a local file: for a store of your own (a cache, a bucket), and for trying things out. */
export declare function fileStore(path: string): SyncStore;
/**
 * The state as GitHub's API serves it to a token: for a job that only reads. Its checkout may keep no credentials for
 * git to fetch with (`persist-credentials: false`), and reading this way starts no git at all. `env` names the
 * repository, as GitHub Actions does.
 */
export declare function gitHubReader(env: NodeJS.ProcessEnv, token: string, branch: string, fetchImpl?: typeof fetch): Pick<Store, 'load'>;
/** The state on `branch` of `remote`, from the repository at `cwd`. */
export declare function gitStore(cwd: string, remote: string, branch: string): SyncStore;
