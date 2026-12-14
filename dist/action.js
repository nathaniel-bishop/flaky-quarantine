// What the two GitHub Actions run (action.yml, record/action.yml): their inputs, as the command line's arguments. Here
// and not in a shell script, so that the actions need no shell: on a Windows runner `bash` is Git Bash, or WSL, and
// the test command would run inside it.
import { appendFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
/** An input of the action: the step's `INPUT_<NAME>`. */
const input = (io, name) => (io.env[`INPUT_${name}`] ?? '').trim();
function output(io, name, value) {
    if (io.env.GITHUB_OUTPUT)
        appendFileSync(io.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}
/** `--config` and `--state`, where the inputs name them: the same for both actions. */
function files(io) {
    const [config, state] = [input(io, 'CONFIG'), input(io, 'STATE')];
    return [...(config ? ['--config', config] : []), ...(state ? ['--state', state] : [])];
}
function refused(io, why) {
    io.out(`::error::flaky-quarantine: ${why}`);
    return 2;
}
/** The run action: `flaky-quarantine run`, and in artifact mode where its observations go and under what name. */
export async function runAction(io) {
    const { main } = await import('./cli.js');
    const args = ['run'];
    for (const glob of input(io, 'REPORT').split('\n'))
        if (glob.trim())
            args.push('--report', glob.trim());
    const variant = input(io, 'VARIANT');
    if (variant)
        args.push('--variant', variant);
    args.push(...files(io));
    const mode = input(io, 'MODE') || 'artifact';
    if (mode === 'artifact') {
        // One artifact per job, matrix leg and attempt. Two legs that would share a name would also be taken for one job
        // by flaky-quarantine, so the upload failing on a duplicate is the right outcome: set `variant`.
        const { GITHUB_RUN_ATTEMPT, GITHUB_JOB, RUNNER_OS, RUNNER_ARCH, RUNNER_TEMP = '.' } = io.env;
        const base = ['flaky-quarantine', GITHUB_RUN_ATTEMPT, GITHUB_JOB, RUNNER_OS, RUNNER_ARCH, variant]
            .filter((part) => part)
            .join('-')
            .replace(/[^A-Za-z0-9._-]/g, '-');
        const dir = join(RUNNER_TEMP, 'flaky-quarantine-observations');
        // A second use of the action in one job (unit tests, then end-to-end tests) takes a name of its own.
        let name = base;
        for (let n = 2; existsSync(join(dir, `${name}.json`)); n++)
            name = `${base}-${n}`;
        args.push('--observations', join(dir, `${name}.json`));
        output(io, 'artifact-name', name);
        output(io, 'observations', join(dir, `${name}.json`));
    }
    else if (mode !== 'direct') {
        return refused(io, `mode must be "artifact" or "direct", not "${mode}"`);
    }
    // The outcome of a test step that already ran, as the exit code the tool decides from.
    const outcome = input(io, 'TEST_OUTCOME');
    if (outcome === 'success' || outcome === 'failure')
        args.push('--exit-code', outcome === 'success' ? '0' : '1');
    else if (outcome) {
        return refused(io, `test-outcome must be "success" or "failure", not "${outcome}": did the test step run?`);
    }
    const command = input(io, 'COMMAND');
    if (command)
        args.push('--', command);
    const code = await main(args, io);
    output(io, 'exit-code', code);
    return code;
}
/** The record action: `flaky-quarantine record` on every observation file the run's jobs uploaded. */
export async function recordAction(io) {
    const { main } = await import('./cli.js');
    // A pull request from a fork gets a read-only token: there is nothing this job could write, so it does nothing.
    const head = input(io, 'HEAD_REPOSITORY');
    if (head && head !== io.env.GITHUB_REPOSITORY) {
        io.out('::notice::flaky-quarantine: a pull request from a fork cannot write the state; nothing recorded.');
        return 0;
    }
    const dir = input(io, 'OBSERVATIONS');
    const observed = !existsSync(dir)
        ? []
        : readdirSync(dir, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
            // Forward slashes, so that a Windows path is not read as glob escapes. Artifact names hold no glob characters.
            .map((entry) => join(entry.parentPath, entry.name).replace(/\\/g, '/'))
            .sort();
    if (observed.length === 0) {
        io.out('flaky-quarantine: no observations in this run; nothing to record.');
        return 0;
    }
    return main(['record', ...files(io), ...observed], io);
}
/** An action's step, from the environment and folder it runs in. */
export async function act(action) {
    // Said plainly, before anything is loaded that an older Node cannot load.
    if (Number(process.versions.node.split('.')[0]) < 22) {
        console.error(`::error::flaky-quarantine needs Node 22 or newer: this runner's is Node ${process.versions.node}`);
        process.exitCode = 2;
        return;
    }
    const io = { cwd: process.cwd(), env: process.env, out: (line) => console.log(line) };
    process.exitCode = await (action === 'run' ? runAction(io) : recordAction(io));
}
