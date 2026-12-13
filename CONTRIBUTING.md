# Contributing

## Build and test

Node 22 or later.

```sh
npm install
npm run typecheck
npm test
npm run build      # writes dist/
```

`dist/` is committed: the GitHub Actions run it as it is, with nothing to download. With a change to `src/`, run
`npm run build` and commit what it writes. CI fails where the two differ.

CI runs the same on Linux, Windows and macOS with Node 22 and 24. A change that touches paths, the shell or git must
pass on all three. Its `action` and `record` jobs use the two actions as a workflow does, on all three: what the
actions do is `src/action.ts`, and their steps are run by Node, with no shell.

## Scope

flaky-quarantine changes exit codes, so people have to be able to read it and trust it, and one person has to be able to
keep it. That decides what is accepted.

Welcome:

- bug fixes, with a test that fails without the fix;
- reports from a runner that are read wrongly, with the report as a fixture (below);
- support for another CI's environment, if it is a few lines in `src/ci.ts`.

Not accepted, however well done:

- runtime dependencies. There are none, and that is part of why it can be trusted in CI;
- a server, a dashboard, a database or any hosted part;
- failure rates, trends or analytics. Passes are not recorded, by design: that is what keeps the state small;
- retrying or running tests. That is the test runner's job;
- integrations with chat, ticket systems or AI services, other than the GitHub issues it already opens;
- options for behaviour one project wants. Each option is a promise to keep, and a way for the exit code to surprise.

If you are unsure, open an issue before you write the code.

## Adding a runner fixture

A fixture is a real report, never a hand-written one: it shows what a runner actually writes.

1. Run the runner on a small sample project. Give it a passing, a failing, a throwing and a skipped test, a test that
   fails once and then passes on a retry, nested suites, a parameterized test, and a test with the same name in a
   second file or class. Or copy a report from the reporter project's own repository or docs, and keep the URL.
2. Save it as `test/fixtures/reports/<runner>.xml`, in that one flat folder. Add a suffix for a variant config:
   `<runner>-default.xml` for the reporter's defaults, `<runner>-<feature>.xml` such as `pytest-rerunfailures.xml`.
3. Only the edits listed at the top of `test/fixtures/reports/README.md` are allowed, such as trimming stack frames
   or redacting hostnames. Never change elements, names or attributes.
4. Add a row to the table in that README: the file, the tool versions, and the exact command and reporter config
   (or the source URL).
5. Add one `it()` to `test/runners.test.ts` asserting the exact list of `[id, outcome]` that `parseJUnit` returns.
   These lists are the specification of test identity for each runner.
6. Run `npx vitest run test/junit.test.ts test/runners.test.ts`.

## Releasing

For the maintainer. The tag must name the version in `package.json`.

1. Update `CHANGELOG.md` and the version in `package.json`.
2. Tag `vX.Y.Z` and push the tag. `.github/workflows/release.yml` publishes to npm with provenance.
3. When that workflow has finished, move the major tag the workflows use:
   `git tag -f v0 vX.Y.Z && git push -f origin v0`.

0.1.0 was published by hand, because npm accepts a trusted publisher only for a package that already exists.

### Before the second release

On npmjs.com, in the package's settings, add a trusted publisher: this repository, the workflow file `release.yml`,
allowed to run `npm publish`. Do it when the release is ready: npm drops a trusted publisher that has not published
within 2 days. `repository.url` in `package.json` must match the GitHub repository exactly, and the repository must
be public for provenance.
