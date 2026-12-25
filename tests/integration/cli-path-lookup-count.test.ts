/**
 * `sight check` and `sight graph` look a path up on disk once per
 * event-loop callback, not once for every call that names it. Counts
 * real filesystem calls, so it fails if either stops passing the shared
 * memo (`create_turn_memo_resolve_fs`) to a path resolver.
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { run_check_with_cwd } from '../../src/cli/check';
import { run_graph_with_cwd } from '../../src/cli/graph';

const STAGE_COUNT = 12;
let root: string | undefined;

/** A master file that runs every stage; every stage includes setup.do. */
function make_linked_project(): string {
    // `.native`, as the CLI spells its root: on Windows the plain form
    // can keep a short name (`RUNNER~1`), and no call would match it.
    root = fs.realpathSync.native(
        fs.mkdtempSync(path.join(os.tmpdir(), 'cli-path-lookups-')));
    fs.mkdirSync(path.join(root, 'stages'));
    const the_stages = Array.from(
        { length: STAGE_COUNT }, (_, i) => `stages/s${i}.do`);
    fs.writeFileSync(path.join(root, 'setup.do'), 'global ROOT 1\n');
    for (const my_stage of the_stages) {
        fs.writeFileSync(path.join(root, my_stage),
            'include "setup.do"\ndisplay "$ROOT"\ncd "stages"\ndo "gone"\n');
    }
    fs.writeFileSync(path.join(root, 'master.do'), ['include "setup.do"',
        ...the_stages.map((my_stage) => `do "${my_stage}"`), ''].join('\n'));
    return root;
}

/** Calls to a sync `fs` function for paths in the project, during `run`. */
async function count_calls(
    project: string,
    names: ReadonlyArray<'readdirSync' | 'existsSync' | 'statSync'>,
    run: () => Promise<number>
): Promise<number> {
    const the_spies = names.map((my_name) => spyOn(fs, my_name));
    try {
        // 2 is an operator error: the run never started.
        expect(await run()).toBeLessThan(2);
        return the_spies.flatMap((my_spy) => my_spy.mock.calls as unknown[][])
            .filter(([my_path]) => String(my_path).startsWith(project)).length;
    } finally {
        the_spies.forEach((my_spy) => my_spy.mockRestore());
    }
}

afterEach(() => {
    if (root) {
        fs.rmSync(root, { recursive: true, force: true });
        root = undefined;
    }
});

describe('disk lookups of one-shot commands', () => {
    const quiet = { stdout: () => { }, stderr: () => { } };

    it('sight check', async () => {
        const project = make_linked_project();
        const count = await count_calls(
            project, ['readdirSync', 'existsSync', 'statSync'],
            () => run_check_with_cwd(
                ['--no-config', project], project, quiet));
        // About 3,300; about 40,400 without the memo.
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThan(10_000);
    });

    it('sight graph', async () => {
        const project = make_linked_project();
        const count = await count_calls(
            project, ['readdirSync'],
            () => run_graph_with_cwd(['--json', '--no-config', project], project, quiet));
        // About 45; about 490 without the memo.
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThan(150);
    });
});
