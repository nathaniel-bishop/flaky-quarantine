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
}
export declare const DEFAULTS: Config;
export declare const CONFIG_FILE = "flaky-quarantine.json";
/** The config at `path`, or the repository's `flaky-quarantine.json` where there is one. An unknown key is an error. */
export declare function loadConfig(path: string | undefined, cwd: string): Config;
/** Whether `value` matches one of `patterns`: literal text, with `*` for any run of characters. */
export declare function matches(patterns: readonly string[], value: string): boolean;
