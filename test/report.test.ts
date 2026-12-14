import { expect, it } from 'vitest';
import { DEFAULTS } from '../src/config.js';
import { runLines, runMarkdown } from '../src/report.js';
import type { Event, State, Verdict } from '../src/rules.js';

const event = (at: string, kind: Event['kind'], url?: string): Event => ({
  at,
  kind,
  sha: 's',
  branch: 'main',
  job: 'j',
  ...(url ? { url } : {}),
});
const state: State = {
  version: 1,
  tests: {
    auto: {
      events: [event('2026-12-01T00:00:00Z', 'flaky'), event('2026-12-05T00:00:00Z', 'flaky', 'https://ci.example/run/2')],
    },
    once: { events: [event('2026-12-03T00:00:00Z', 'flaky')] },
    broken: {
      events: [
        event('2026-12-01T00:00:00Z', 'flaky'),
        event('2026-12-02T00:00:00Z', 'failed'),
        event('2026-12-03T00:00:00Z', 'failed'),
        event('2026-12-04T00:00:00Z', 'failed'),
      ],
    },
  },
};

it('says why each failure is ignored: the evidence, or the config', () => {
  const verdict: Verdict = { failed: ['broken', 'plain'], ignored: ['auto', 'once', 'listed'], flaky: ['retried'] };
  const config = { ...DEFAULTS, always: ['listed'] };
  expect(runLines(verdict, state, config)).toEqual([
    'flaky-quarantine: 2 failed, 3 quarantined and ignored, 1 passed only on a retry',
    '  FAILED       broken  (broken: failing every time on the stable branches)',
    '  FAILED       plain',
    '  QUARANTINED  auto  (2 flakes, 2026-12-01 to 2026-12-05, latest https://ci.example/run/2)',
    '  QUARANTINED  once  (1 flake on 2026-12-03)',
    '  QUARANTINED  listed  (config "always")',
    '  FLAKY        retried',
  ]);
  expect(runMarkdown(verdict, state, config).split('\n')).toEqual([
    '### flaky-quarantine',
    '',
    '| result | test | why |',
    '| --- | --- | --- |',
    '| failed | broken | broken: failing every time on the stable branches |',
    '| failed | plain |  |',
    '| failed, quarantined: ignored | auto | 2 flakes, 2026-12-01 to 2026-12-05, [latest](https://ci.example/run/2) |',
    '| failed, quarantined: ignored | once | 1 flake on 2026-12-03 |',
    '| failed, quarantined: ignored | listed | config `always` |',
    '| passed only on a retry | retried |  |',
    '',
  ]);
});

it('lists a test proven flaky that still fails, with auto-quarantine off or the test in "never"', () => {
  const verdict: Verdict = { failed: ['once'], ignored: [], flaky: [] };
  expect(runLines(verdict, state, { ...DEFAULTS, autoQuarantine: false })[1]).toBe(
    '  FAILED       once  (proven flaky, not ignored: autoQuarantine is off)',
  );
  expect(runLines(verdict, state, { ...DEFAULTS, never: ['once'] })[1]).toBe('  FAILED       once  (proven flaky, not ignored: listed in "never")');
});
