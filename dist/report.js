import { autoQuarantined, classify, quarantined } from './rules.js';
const ROWS = [
    ['failed', 'FAILED', 'failed'],
    ['ignored', 'QUARANTINED', 'failed, quarantined: ignored'],
    ['flaky', 'FLAKY', 'passed only on a retry'],
];
/**
 * Why a failed test is ignored, or why one proven flaky still fails the run: nothing the tool decides goes unsaid, so
 * a team can see what it does (and, with auto-quarantine off, what it would do). `state` is pruned.
 */
export function notes(id, ignored, state, config) {
    const test = state.tests[id];
    if (ignored && !autoQuarantined(id, state, config))
        return [['config "always"', 'config `always`']];
    if (test === undefined)
        return [];
    if (!ignored) {
        const status = classify(test.events, config);
        const why = status === 'broken'
            ? 'broken: failing every time on the stable branches'
            : status === 'flaky'
                ? `proven flaky, not ignored: ${config.autoQuarantine ? 'listed in "never"' : 'autoQuarantine is off'}`
                : undefined;
        return why === undefined ? [] : [[why, why]];
    }
    const flakes = test.events.filter((event) => event.kind === 'flaky');
    const first = flakes[0].at.slice(0, 10);
    const latest = flakes.at(-1);
    const when = flakes.length === 1 ? `1 flake on ${first}` : `${flakes.length} flakes, ${first} to ${latest.at.slice(0, 10)}`;
    const out = [[when, when]];
    if (latest.url)
        out.push([`latest ${latest.url}`, `[latest](${latest.url})`]);
    return out;
}
const notesOf = (key, id, state, config) => key === 'flaky' ? [] : notes(id, key === 'ignored', state, config);
/** The lines a run's log ends with. `state` is pruned. */
export function runLines(verdict, state, config) {
    const lines = [
        `flaky-quarantine: ${verdict.failed.length} failed, ${verdict.ignored.length} quarantined and ignored, ` +
            `${verdict.flaky.length} passed only on a retry`,
    ];
    for (const [key, label] of ROWS) {
        for (const id of verdict[key]) {
            const why = notesOf(key, id, state, config).map(([text]) => text);
            lines.push(`  ${label.padEnd(12)} ${id}${why.length > 0 ? `  (${why.join(', ')})` : ''}`);
        }
    }
    return lines;
}
/** Text that stays in its cell of a markdown table. */
export const cell = (text) => text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
/** The run as a section of a job summary; empty where nothing failed or flaked. `state` is pruned. */
export function runMarkdown(verdict, state, config) {
    const rows = ROWS.flatMap(([key, , meaning]) => verdict[key].map((id) => {
        const why = notesOf(key, id, state, config).map(([, markdown]) => markdown);
        return `| ${meaning} | ${cell(id)} | ${cell(why.join(', '))} |`;
    }));
    if (rows.length === 0)
        return '';
    return ['### flaky-quarantine', '', '| result | test | why |', '| --- | --- | --- |', ...rows, ''].join('\n');
}
/** Every test the state holds, the quarantined first, then the latest trouble first. `state` is pruned. */
export function statuses(state, config) {
    const out = Object.entries(state.tests).map(([id, { events }]) => {
        const trouble = events.filter((event) => event.kind !== 'passed');
        const latest = trouble.at(-1);
        return {
            id,
            status: classify(events, config),
            quarantined: quarantined(id, state, config),
            flakes: trouble.filter((event) => event.kind === 'flaky').length,
            failures: trouble.filter((event) => event.kind === 'failed').length,
            last: latest?.at ?? '',
            ...(latest?.url ? { url: latest.url } : {}),
        };
    });
    return out.sort((a, b) => Number(b.quarantined) - Number(a.quarantined) || b.last.localeCompare(a.last));
}
export function statusLines(tests, config) {
    if (tests.length === 0)
        return [`No test has failed or flaked in the last ${config.days} days.`];
    const lines = ['status    quarantined  flakes  failures  last        test'];
    for (const test of tests) {
        lines.push([
            test.status.padEnd(8),
            (test.quarantined ? 'yes' : 'no').padEnd(11),
            String(test.flakes).padEnd(6),
            String(test.failures).padEnd(8),
            test.last.slice(0, 10),
            test.id,
        ].join('  '));
    }
    return lines;
}
