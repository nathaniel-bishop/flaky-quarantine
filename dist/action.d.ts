import type { Io } from './cli.js';
/** The run action: `flaky-quarantine run`, and in artifact mode where its observations go and under what name. */
export declare function runAction(io: Io): Promise<number>;
/** The record action: `flaky-quarantine record` on every observation file the run's jobs uploaded. */
export declare function recordAction(io: Io): Promise<number>;
/** An action's step, from the environment and folder it runs in. */
export declare function act(action: 'run' | 'record'): Promise<void>;
