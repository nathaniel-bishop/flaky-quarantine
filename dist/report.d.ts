import type { Config } from './config.js';
import { type State, type Status, type Verdict } from './rules.js';
/** One reason, as text for the log and as markdown for the job summary. */
type Note = [text: string, markdown: string];
/**
 * Why a failed test is ignored, or why one proven flaky still fails the run: nothing the tool decides goes unsaid, so
 * a team can see what it does (and, with auto-quarantine off, what it would do). `state` is pruned.
 */
export declare function notes(id: string, ignored: boolean, state: State, config: Config): Note[];
/** The lines a run's log ends with. `state` is pruned. */
export declare function runLines(verdict: Verdict, state: State, config: Config): string[];
/** Text that stays in its cell of a markdown table. */
export declare const cell: (text: string) => string;
/** The run as a section of a job summary; empty where nothing failed or flaked. `state` is pruned. */
export declare function runMarkdown(verdict: Verdict, state: State, config: Config): string;
export interface TestStatus {
    id: string;
    status: Status;
    quarantined: boolean;
    flakes: number;
    failures: number;
    /** When it last failed or flaked. */
    last: string;
    url?: string;
}
/** Every test the state holds, the quarantined first, then the latest trouble first. `state` is pruned. */
export declare function statuses(state: State, config: Config): TestStatus[];
export declare function statusLines(tests: readonly TestStatus[], config: Config): string[];
export {};
