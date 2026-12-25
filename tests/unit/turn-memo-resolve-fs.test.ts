/**
 * `create_turn_memo_resolve_fs` (used by the language server, `sight
 * check` and `sight graph`) asks the disk about a path once per
 * event-loop callback, and forgets the answer before the next one runs.
 */

import { describe, it, expect, afterEach, beforeAll } from 'bun:test';
import fc from 'fast-check';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    create_turn_memo_resolve_fs,
    resolve_forward_call_rich,
    resolve_path_rich,
    type RichResolveFs,
} from '../../src/utils/file-path-utils';

const LIST = { withFileTypes: true } as const;

/** Let the running callback end, as a wait for a message or a read does. */
const next_turn = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));

/** `base`, counting the calls that reach it. */
function counting(base: RichResolveFs): {
    counted: RichResolveFs;
    the_calls: string[];
} {
    const the_calls: string[] = [];
    return {
        the_calls,
        counted: {
            readdirSync: (p, opts) => {
                the_calls.push(`list ${p}`);
                return base.readdirSync(p, opts);
            },
            existsSync: (p) => {
                the_calls.push(`exists ${p}`);
                return base.existsSync(p);
            },
            statSync: (p) => {
                the_calls.push(`stat ${p}`);
                return base.statSync(p);
            },
        },
    };
}

const NODE_FS: RichResolveFs = {
    readdirSync: (p, opts) => fs.readdirSync(p, opts),
    existsSync: (p) => fs.existsSync(p),
    statSync: (p) => fs.statSync(p),
};

let tmp_dir: string | undefined;

function make_workspace(the_files: string[]): string {
    tmp_dir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'turn-memo-')));
    for (const my_file of the_files) {
        const my_path = path.join(tmp_dir, my_file);
        fs.mkdirSync(path.dirname(my_path), { recursive: true });
        fs.writeFileSync(my_path, '');
    }
    return tmp_dir;
}

beforeAll(async () => {
    // Bun runs the first `nextTick` of a process early (it sets the
    // queue up then), which would drop the first memo sooner.
    await new Promise<void>((resolve) => process.nextTick(resolve));
});

afterEach(() => {
    if (tmp_dir) {
        fs.rmSync(tmp_dir, { recursive: true, force: true });
        tmp_dir = undefined;
    }
});

describe('create_turn_memo_resolve_fs: how long an answer lives', () => {
    it('asks once per path and question, for hits, misses and errors', () => {
        const root = make_workspace(['a.do']);
        const file = path.join(root, 'a.do');
        const gone = path.join(root, 'gone');
        const { counted, the_calls } = counting(NODE_FS);
        const memo = create_turn_memo_resolve_fs(counted);
        for (let i = 0; i < 3; i++) {
            expect(memo.readdirSync(root, LIST).map((e) => e.name))
                .toEqual(['a.do']);
            expect(memo.existsSync(file)).toBe(true);
            expect(memo.existsSync(gone)).toBe(false);
            expect(memo.statSync(file).isFile()).toBe(true);
            expect(() => memo.statSync(gone)).toThrow(/ENOENT/);
            expect(() => memo.readdirSync(gone, LIST)).toThrow(/ENOENT/);
        }
        expect(the_calls).toEqual([
            `list ${root}`, `exists ${file}`, `exists ${gone}`,
            `stat ${file}`, `stat ${gone}`, `list ${gone}`,
        ]);
    });

    it('keeps answers across awaits that wait for nothing', async () => {
        const { counted, the_calls } = counting(NODE_FS);
        const root = make_workspace([]);
        const memo = create_turn_memo_resolve_fs(counted);
        await Promise.resolve();
        memo.existsSync(root);
        for (let i = 0; i < 50; i++) {
            await Promise.resolve();
            memo.existsSync(root);
        }
        expect(the_calls).toHaveLength(1);
    });

    // The next LSP message is already queued (vscode-jsonrpc uses
    // `setImmediate`) when the promise continuations of this one look
    // paths up. If it reports a created file, the old answers must be
    // gone by then: nothing would correct what it resolves from them.
    it('has forgotten them when the next queued message runs', async () => {
        const root = make_workspace([]);
        const created = path.join(root, 'new.do');
        const memo = create_turn_memo_resolve_fs();
        const resolve = (): string => resolve_path_rich(
            created, { workspace_roots: [root], fs: memo }).kind;
        const the_kinds = await new Promise<string[]>((done) => {
            setImmediate(() => {
                const the_seen: string[] = [];
                setImmediate(() => {
                    fs.writeFileSync(created, '');
                    the_seen.push(resolve());
                    done(the_seen);
                });
                void Promise.resolve().then(() => the_seen.push(resolve()));
            });
        });
        expect(the_kinds).toEqual(['missing', 'exact']);
    });

    it('has forgotten them after a timer or a disk read', async () => {
        const root = make_workspace(['a.do']);
        const { counted, the_calls } = counting(NODE_FS);
        const memo = create_turn_memo_resolve_fs(counted);
        memo.existsSync(root);
        await new Promise((resolve) => setTimeout(resolve, 0));
        memo.existsSync(root);
        await fs.promises.readFile(path.join(root, 'a.do'));
        memo.existsSync(root);
        expect(the_calls).toHaveLength(3);
    });
});

describe('create_turn_memo_resolve_fs: the disk changes between turns', () => {
    it('sees files created, deleted and renamed', async () => {
        const root = make_workspace(['jobs/a.do']);
        const memo = create_turn_memo_resolve_fs();
        const resolve = (name: string) => resolve_forward_call_rich(
            name, root, undefined, { workspace_roots: [root], fs: memo });
        const jobs = path.join(root, 'jobs');
        expect(resolve('jobs/a.do').kind).toBe('exact');
        expect(resolve('jobs/b').kind).toBe('missing');

        fs.writeFileSync(path.join(jobs, 'b.do'), '');
        await next_turn();
        expect(resolve('jobs/b').kind).toBe('exact');

        fs.renameSync(path.join(jobs, 'b.do'), path.join(jobs, 'c.do'));
        fs.rmSync(path.join(jobs, 'a.do'));
        await next_turn();
        expect(resolve('jobs/a.do').kind).toBe('missing');
        expect(resolve('jobs/b').kind).toBe('missing');
        expect(resolve('jobs/c').kind).toBe('exact');
    });

    it('sees a rename that changes only the case of a name', async () => {
        const root = make_workspace(['Helpers/Clean.do']);
        const memo = create_turn_memo_resolve_fs();
        const resolve = () => resolve_path_rich(
            path.join(root, 'helpers/clean.do'),
            { workspace_roots: [root], fs: memo });
        expect(resolve()).toMatchObject({
            kind: 'case_only', path: path.join(root, 'Helpers/Clean.do'),
        });
        // Through a third name: a direct rename to another casing is a
        // no-op on some case-insensitive filesystems.
        const rename = (from: string, to: string): void => {
            fs.renameSync(path.join(root, from), path.join(root, 'tmp'));
            fs.renameSync(path.join(root, 'tmp'), path.join(root, to));
        };
        rename('Helpers/Clean.do', 'Helpers/clean.do');
        await next_turn();
        expect(resolve()).toMatchObject({
            kind: 'case_only', path: path.join(root, 'Helpers/clean.do'),
        });
        rename('Helpers', 'helpers');
        await next_turn();
        expect(resolve().kind).toBe('exact');
    });

    it('sees a link pointed at another directory, or at none', async () => {
        const root = make_workspace(['one/x.do', 'two/y.do']);
        const link = path.join(root, 'current');
        const point_to = (target: string): void => {
            fs.rmSync(link, { force: true });
            // 'junction' needs no privilege on Windows; ignored elsewhere.
            fs.symlinkSync(path.join(root, target), link, 'junction');
        };
        const memo = create_turn_memo_resolve_fs();
        const resolve = (name: string): string => resolve_path_rich(
            path.join(link, name), { workspace_roots: [root], fs: memo }).kind;
        point_to('one');
        expect([resolve('x.do'), resolve('y.do')])
            .toEqual(['exact', 'missing']);
        point_to('two');
        await next_turn();
        expect([resolve('x.do'), resolve('y.do')])
            .toEqual(['missing', 'exact']);
        point_to('nowhere');
        await next_turn();
        expect(resolve('y.do')).toBe('missing');
    });

    it('reads a directory again after it failed or vanished', async () => {
        const root = make_workspace(['jobs/a.do']);
        const jobs = path.join(root, 'jobs');
        let is_failing = true;
        const { counted, the_calls } = counting({
            ...NODE_FS,
            readdirSync: (p, opts) => {
                if (is_failing && p === jobs) {
                    throw Object.assign(
                        new Error('EIO: i/o error'), { code: 'EIO' });
                }
                return fs.readdirSync(p, opts);
            },
        });
        const memo = create_turn_memo_resolve_fs(counted);
        const resolve = (): string => resolve_path_rich(
            path.join(jobs, 'a.do'),
            { workspace_roots: [root], fs: memo }).kind;
        const list_count = (): number =>
            the_calls.filter((my_call) => my_call.startsWith('list ')).length;
        expect([resolve(), resolve()]).toEqual(['missing', 'missing']);
        // The failed read is not repeated within the turn.
        expect(list_count()).toBe(2);

        is_failing = false;
        await next_turn();
        expect(resolve()).toBe('exact');

        fs.rmSync(jobs, { recursive: true });
        await next_turn();
        expect(resolve()).toBe('missing');
    });
});

// ─── Same outcome as asking the disk every time ──────────────────────────────

type FakeNode = 'file' | 'dir' | 'broken-dir' | { link: string };

/** A case-sensitive in-memory filesystem that tests can change. */
function fake_fs(the_nodes: Map<string, FakeNode>): RichResolveFs {
    const real_kind = (p: string, hops = 0): FakeNode | undefined => {
        // Follow links in every component, as the kernel does.
        let resolved = '';
        for (const my_part of p.split('/').filter(Boolean)) {
            resolved += `/${my_part}`;
            const node = the_nodes.get(resolved);
            if (node === undefined) return undefined;
            if (typeof node === 'object') {
                if (hops > 4) return undefined;
                const target = real_path(node.link, hops + 1);
                if (target === undefined) return undefined;
                resolved = target;
            }
        }
        return the_nodes.get(resolved);
    };
    const real_path = (p: string, hops: number): string | undefined => {
        const node = the_nodes.get(p);
        if (node === undefined) return undefined;
        if (typeof node !== 'object') return p;
        return hops > 4 ? undefined : real_path(node.link, hops + 1);
    };
    const enoent = (p: string): never => {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    };
    return {
        existsSync: (p) => real_kind(p) !== undefined,
        statSync: (p) => {
            const kind = real_kind(p) ?? enoent(p);
            return {
                isFile: () => kind === 'file',
                isDirectory: () => kind === 'dir' || kind === 'broken-dir',
            };
        },
        readdirSync: (p) => {
            const kind = real_kind(p) ?? enoent(p);
            if (kind !== 'dir') {
                throw Object.assign(new Error('EIO'), { code: 'EIO' });
            }
            const the_parts = p.split('/').filter(Boolean);
            let base = '';
            for (const my_part of the_parts) {
                base = real_path(`${base}/${my_part}`, 0) ?? enoent(p);
            }
            return [...the_nodes]
                .filter(([my_path]) =>
                    path.posix.dirname(my_path) === base)
                .map(([my_path, my_node]) => ({
                    name: path.posix.basename(my_path),
                    isFile: () => my_node === 'file',
                    isDirectory: () =>
                        my_node === 'dir' || my_node === 'broken-dir',
                    isSymbolicLink: () => typeof my_node === 'object',
                }));
        },
    };
}

describe('create_turn_memo_resolve_fs: same outcome as no memo', () => {
    const directory = fc.constantFrom('', '/a', '/A', '/a/b', '/A/b');
    const leaf = fc.constantFrom('x.do', 'X.do', 'x', 'b', 'B');
    const at = fc.tuple(directory, leaf)
        .map(([my_dir, my_leaf]) => `/ws${my_dir}/${my_leaf}`);
    const node: fc.Arbitrary<FakeNode> = fc.oneof(
        { weight: 4, arbitrary: fc.constant<FakeNode>('file') },
        { weight: 3, arbitrary: fc.constant<FakeNode>('dir') },
        { weight: 1, arbitrary: fc.constant<FakeNode>('broken-dir') },
        {
            weight: 2,
            arbitrary: directory.map((my_dir) => ({ link: `/ws${my_dir}` })),
        },
    );
    const change = fc.record({ path: at, to: fc.option(node) });
    const lookup = fc.record({
        raw_path: fc.constantFrom(
            'x', 'x.do', 'X.do', 'a/x', 'A/x.do', 'a/b/x.do', 'a/B/X',
            'b/x.do', '../x.do', 'a/../A/x', '/ws/a/x.do', '/out/x.do'),
        caller_dir: fc.constantFrom('/ws', '/ws/a', '/ws/A/b', '/out'),
        working_directory: fc.option(
            fc.constantFrom('/ws/a', '/ws/A', '/ws/gone'),
            { nil: undefined }),
        target_kind: fc.constantFrom('file' as const, 'directory' as const),
    });

    it('for any tree, lookups and changes between turns', async () => {
        await fc.assert(fc.asyncProperty(
            fc.array(change, { maxLength: 12 }),
            fc.array(fc.record({
                the_lookups: fc.array(lookup, { maxLength: 6 }),
                the_changes: fc.array(change, { maxLength: 4 }),
            }), { minLength: 1, maxLength: 5 }),
            async (the_first_changes, the_turns) => {
                const the_nodes = new Map<string, FakeNode>([
                    ['/ws', 'dir'], ['/ws/a', 'dir'], ['/ws/A', 'dir'],
                    ['/ws/a/b', 'dir'], ['/out', 'dir'],
                    ['/out/x.do', 'file'],
                ]);
                const apply = (
                    { path: my_path, to }: { path: string; to: FakeNode | null },
                ): void => {
                    if (to === null) the_nodes.delete(my_path);
                    else the_nodes.set(my_path, to);
                };
                the_first_changes.forEach(apply);
                const disk = fake_fs(the_nodes);
                const memo = create_turn_memo_resolve_fs(disk);
                for (const my_turn of the_turns) {
                    for (const my_lookup of my_turn.the_lookups) {
                        const outcomes = [memo, disk].map((my_fs) => [
                            resolve_forward_call_rich(
                                my_lookup.raw_path,
                                my_lookup.caller_dir,
                                my_lookup.working_directory,
                                {
                                    workspace_roots: ['/ws'],
                                    fs: my_fs,
                                    platform: 'linux',
                                },
                            ),
                            resolve_path_rich(
                                path.posix.resolve(
                                    my_lookup.caller_dir, my_lookup.raw_path),
                                {
                                    workspace_roots: ['/ws'],
                                    fs: my_fs,
                                    target_kind: my_lookup.target_kind,
                                    platform: 'linux',
                                },
                            ),
                        ]);
                        expect(outcomes[0]).toEqual(outcomes[1]!);
                    }
                    my_turn.the_changes.forEach(apply);
                    await next_turn();
                }
            },
        ), { numRuns: 300 });
    });
});
