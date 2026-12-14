// JUnit XML, read with a tokenizer small enough to own: the only things that matter are `testsuite` and `testcase`
// elements, their attributes, and the names of a test case's children.
import { testId, worse, type Outcome } from './results.js';

interface Tag {
  kind: 'open' | 'close' | 'empty';
  name: string;
  attrs: Record<string, string>;
}

/** Markup that holds no elements: its content is skipped whole, so a `<testcase` inside a CDATA log is not read. */
const OPAQUE = [
  ['<!--', '-->'],
  ['<![CDATA[', ']]>'],
  ['<?', '?>'],
  ['<!', '>'],
] as const;

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, ref: string) => {
    if (!ref.startsWith('#')) return Object.hasOwn(ENTITIES, ref) ? ENTITIES[ref]! : all;
    const code = /^#x/i.test(ref) ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** Where the tag that opens at `from` ends: its first `>` outside a quoted attribute value. */
function tagEnd(xml: string, from: number): number {
  let quote = '';
  for (let at = from; at < xml.length; at++) {
    const char = xml[at];
    if (quote !== '') {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '>') return at;
  }
  return -1;
}

function* tags(xml: string): Generator<Tag> {
  let at = 0;
  for (;;) {
    at = xml.indexOf('<', at);
    if (at < 0) return;
    const opaque = OPAQUE.find(([open]) => xml.startsWith(open, at));
    if (opaque) {
      const end = xml.indexOf(opaque[1], at + opaque[0].length);
      if (end < 0) return;
      at = end + opaque[1].length;
      continue;
    }
    const end = tagEnd(xml, at);
    if (end < 0) return;
    const body = xml.slice(at + 1, end);
    at = end + 1;
    if (body.startsWith('/')) {
      yield { kind: 'close', name: body.slice(1).trim(), attrs: {} };
      continue;
    }
    const empty = body.endsWith('/');
    const inner = empty ? body.slice(0, -1) : body;
    const name = /^\S+/.exec(inner)?.[0] ?? '';
    const attrs: Record<string, string> = {};
    for (const [, key, double, single] of inner.slice(name.length).matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (key !== undefined) attrs[key] = decode(double ?? single ?? '');
    }
    yield { kind: empty ? 'empty' : 'open', name, attrs };
  }
}

const FAILED = new Set(['failure', 'error']);
/** Surefire's elements for a test that failed and then passed on a rerun; Playwright writes them with `includeRetries`. */
const FLAKY = new Set(['flakyFailure', 'flakyError']);

/**
 * How a test ended over its attempts, `earlier` being what the attempts before `later` came to. A pass after a failure
 * is flaky; otherwise the worse stands, so a pass before a failure is a failure.
 */
function attempts(earlier: Outcome, later: Outcome): Outcome {
  const passed = later === 'passed' || later === 'flaky';
  return passed && (earlier === 'failed' || earlier === 'flaky') ? 'flaky' : worse(earlier, later);
}

/**
 * Each test case of a JUnit report and how it ended. A test is named by its `classname` (its suite's name where it has
 * none) and its `name`. `flaky` is a test that failed and then passed on a retry within the run.
 *
 * Two test cases of one id come back twice, for the caller to keep the worse: two tests that cannot be told apart
 * are not taken for one flaky test, which would hide the one that fails. With `duplicatesAreRetries`, test cases of
 * one id in one `testsuite` element are instead attempts of one test, in the order written, and come back as one
 * result: that is how gotestsum's `--rerun-fails` and Gradle's test-retry plugin (without `mergeReruns`) write a
 * retried test. No report says which of the two a duplicate is, so it is the project's to say (config
 * `duplicatesAreRetries`), and safe only where a suite cannot hold two tests of one name, as a Go package cannot.
 * The same id in two suites (two Playwright projects, two Mocha files) is two tests either way.
 */
export function parseJUnit(xml: string, duplicatesAreRetries = false): Array<[id: string, outcome: Outcome]> {
  const out: Array<[string, Outcome]> = [];
  const suites: Array<{ name: string; seen: Map<string, number> }> = [{ name: '', seen: new Map() }];
  let test: { id: string; failed: boolean; flaky: boolean; skipped: boolean } | undefined;
  const done = (): void => {
    if (test === undefined) return;
    const outcome = test.failed ? 'failed' : test.skipped ? 'skipped' : test.flaky ? 'flaky' : 'passed';
    const { seen } = suites.at(-1)!;
    const at = duplicatesAreRetries ? seen.get(test.id) : undefined;
    if (at === undefined) {
      seen.set(test.id, out.length);
      out.push([test.id, outcome]);
    } else out[at]![1] = attempts(out[at]![1], outcome);
    test = undefined;
  };
  for (const tag of tags(xml)) {
    if (tag.name === 'testsuite') {
      if (tag.kind === 'open') suites.push({ name: tag.attrs.name ?? '', seen: new Map() });
      else if (tag.kind === 'close' && suites.length > 1) suites.pop();
    } else if (tag.name === 'testcase') {
      if (tag.kind !== 'close') {
        const scope = tag.attrs.classname || suites.at(-1)!.name;
        test = { id: testId(scope, tag.attrs.name ?? ''), failed: false, flaky: false, skipped: false };
      }
      if (tag.kind !== 'open') done();
    } else if (test !== undefined && tag.kind !== 'close') {
      if (FAILED.has(tag.name)) test.failed = true;
      else if (FLAKY.has(tag.name)) test.flaky = true;
      else if (tag.name === 'skipped') test.skipped = true;
    }
  }
  return out;
}
