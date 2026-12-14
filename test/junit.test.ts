import { expect, it } from 'vitest';
import { parseJUnit } from '../src/junit.js';

it('reads each test case, named by its classname and name', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="4" failures="1">
  <testsuite name="src/a.test.ts" tests="4">
    <testcase classname="src/a.test.ts" name="suite &gt; passes" time="0.001">
    </testcase>
    <testcase classname="src/a.test.ts" name="suite &gt; fails" time="0.002">
      <failure message="expected 1 to be 2" type="AssertionError">
AssertionError: expected 1 to be 2
      </failure>
    </testcase>
    <testcase classname="src/a.test.ts" name="errors"><error message="boom"/></testcase>
    <testcase classname="src/a.test.ts" name="is skipped"><skipped/></testcase>
    <testcase classname="src\\win.test.ts" name="self-closing"/>
  </testsuite>
</testsuites>`;
  expect(parseJUnit(xml)).toEqual([
    ['src/a.test.ts > suite > passes', 'passed'],
    ['src/a.test.ts > suite > fails', 'failed'],
    ['src/a.test.ts > errors', 'failed'],
    ['src/a.test.ts > is skipped', 'skipped'],
    ['src/win.test.ts > self-closing', 'passed'],
  ]);
});

it('reads a test that passed on a retry as flaky, and one that failed every retry as failed', () => {
  // What Playwright writes with `includeRetries`, in Surefire's elements.
  const xml = `<testsuites><testsuite name="e2e/app.spec.ts">
    <testcase name="loads" classname="e2e/app.spec.ts"><flakyFailure message="timeout" type="FAILURE"><stackTrace>x</stackTrace></flakyFailure></testcase>
    <testcase name="saves" classname="e2e/app.spec.ts"><flakyError message="crash"/></testcase>
    <testcase name="breaks" classname="e2e/app.spec.ts"><failure message="no"/><rerunFailure message="no"/></testcase>
  </testsuite></testsuites>`;
  expect(parseJUnit(xml)).toEqual([
    ['e2e/app.spec.ts > loads', 'flaky'],
    ['e2e/app.spec.ts > saves', 'flaky'],
    ['e2e/app.spec.ts > breaks', 'failed'],
  ]);
});

it('uses the suite name where a test case has no classname, the innermost suite first', () => {
  const xml = `<testsuite name="outer"><testsuite name="inner"><testcase name="a"/></testsuite><testcase name="b"/></testsuite>`;
  expect(parseJUnit(xml)).toEqual([
    ['inner > a', 'passed'],
    ['outer > b', 'passed'],
  ]);
});

it('does not read markup inside CDATA, comments or attribute values', () => {
  const xml = `<testsuite name="s">
    <!-- <testcase name="commented"><failure/></testcase> -->
    <testcase classname="c" name="logs a > b and 'quotes'" data-x='<failure/>'>
      <system-out><![CDATA[<testcase name="logged"><failure/></testcase>]]></system-out>
    </testcase>
  </testsuite>`;
  expect(parseJUnit(xml)).toEqual([["c > logs a > b and 'quotes'", 'passed']]);
});

it('decodes entities in names', () => {
  expect(parseJUnit(`<testcase classname="c" name="&quot;a&quot; &amp; &#39;b&#x27; &lt;c&gt; &unknown; &constructor;"/>`)).toEqual([
    [`c > "a" & 'b' <c> &unknown; &constructor;`, 'passed'],
  ]);
});

const DUPLICATES = `<testsuite name="s">
    <testcase classname="c" name="flaky"><failure/></testcase>
    <testcase classname="c" name="broken"/>
    <testcase classname="c" name="broken"><failure/></testcase>
    <testcase classname="c" name="flaky"/>
    <testcase classname="c" name="twice"><failure/></testcase>
    <testcase classname="c" name="twice"><error/></testcase>
  </testsuite>`;

it('reads test cases of one id as tests of their own, for the caller to keep the worse', () => {
  // Two tests of one name (a `test.each` whose titles come out alike) are never taken for one flaky test.
  expect(parseJUnit(DUPLICATES)).toEqual([
    ['c > flaky', 'failed'],
    ['c > broken', 'passed'],
    ['c > broken', 'failed'],
    ['c > flaky', 'passed'],
    ['c > twice', 'failed'],
    ['c > twice', 'failed'],
  ]);
});

it('with duplicatesAreRetries, reads them as attempts in order: a pass after a failure is flaky', () => {
  // How gotestsum --rerun-fails and Gradle's test-retry plugin write a retried test.
  expect(parseJUnit(DUPLICATES, true)).toEqual([
    ['c > flaky', 'flaky'],
    ['c > broken', 'failed'],
    ['c > twice', 'failed'],
  ]);
});

it('reads one id in two suites as two tests, even with duplicatesAreRetries', () => {
  const xml = `<testsuites>
    <testsuite name="chromium"><testcase classname="a.spec.ts" name="t"><failure/></testcase></testsuite>
    <testsuite name="firefox"><testcase classname="a.spec.ts" name="t"/></testsuite>
  </testsuites>`;
  expect(parseJUnit(xml, true)).toEqual([
    ['a.spec.ts > t', 'failed'],
    ['a.spec.ts > t', 'passed'],
  ]);
});
