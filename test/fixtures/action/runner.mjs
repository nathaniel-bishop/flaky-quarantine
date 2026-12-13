// A test command for the run action (test/action.test.ts, and the `action` job of .github/workflows/ci.yml):
//   node runner.mjs <exit code> [<failing tests, of a and b, with commas>]
// It writes reports/junit.xml, and what it saw of the token the action reads the state with to reports/token.txt.
import { mkdirSync, writeFileSync } from 'node:fs';

const [code = '0', failing = ''] = process.argv.slice(2);
const cases = ['a', 'b'].map(
  (name) =>
    `<testcase classname="t.test.ts" name="${name}">${failing.split(',').includes(name) ? '<failure message="no"/>' : ''}</testcase>`,
);
mkdirSync('reports', { recursive: true });
writeFileSync('reports/junit.xml', `<testsuites><testsuite name="t.test.ts">${cases.join('')}</testsuite></testsuites>`);
writeFileSync('reports/token.txt', process.env.FLAKY_QUARANTINE_TOKEN === undefined ? 'no token' : 'token');
// The token is the tool's alone: a test command that can see it fails, whatever it was asked to do.
process.exit(process.env.FLAKY_QUARANTINE_TOKEN === undefined ? Number(code) : 99);
