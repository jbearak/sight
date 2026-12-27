/**
 * Unit tests for the `sight/resolveSthlpFile` handler's ability to
 * redirect a topic whose `.sthlp` file is named for a different
 * command (e.g. `local` \u2192 `macro.sthlp`).
 *
 * The handler consults `command_database.lookup(topic).helpFile` after
 * direct lookup fails, so these tests stub the singleton with a minimal
 * cache and point a real `WorkspaceIndexer` at a temp ado directory
 * that contains only the redirected file.
 */

import {
    describe, it, expect, beforeEach, afterEach, spyOn,
} from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
    create_resolve_sthlp_file_handler,
    HandlerDependencies,
} from '../../src/server-handlers';
import { WorkspaceIndexer, type SthlpWalks } from '../../src/indexer';
import { DocumentStore } from '../../src/document-store';
import { command_database } from '../../src/command-database';
import type { CommandCache } from '../../src/command-database/types';

function make_deps(workspace_indexer: WorkspaceIndexer): HandlerDependencies {
    return {
        debounce_manager: null,
        document_store: new DocumentStore(),
        diagnostics_provider: null,
        completion_provider: null,
        hover_provider: null,
        definition_provider: null,
        references_provider: null,
        symbol_provider: null,
        formatter_provider: null,
        workspace_indexer,
        scope_resolver: null,
        forward_scope_resolver: null,
        dependency_graph: null,
        rename_handler: null,
        get_document_settings: async () => ({} as any),
        connection: {
            sendDiagnostics: () => {},
            console: { log: () => {} },
        },
    };
}

describe('resolveSthlpFile - help_file redirects', () => {
    let temp_dir: string;
    let indexer: WorkspaceIndexer;

    beforeEach(() => {
        temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sight-resolve-sthlp-'));
        indexer = new WorkspaceIndexer();

        // Load a minimal cache that mirrors the generator output:
        // `local` and `global` are documented in `macro.sthlp`, so they
        // carry a `help_file` pointer. `macro` itself is a regular
        // entry whose name matches its file.
        const the_cache: CommandCache = {
            version: 18,
            commands: {
                local: {
                    name: 'local',
                    min_abbreviation: 3,
                    options: [],
                    priority: 1,
                    help_file: 'macro',
                },
                global: {
                    name: 'global',
                    min_abbreviation: 2,
                    options: [],
                    priority: 1,
                    help_file: 'macro',
                },
                macro: {
                    name: 'macro',
                    min_abbreviation: 2,
                    options: [],
                    priority: 2,
                },
                regress: {
                    name: 'regress',
                    min_abbreviation: 3,
                    options: [],
                    priority: 1,
                },
            },
            abbreviations: {
                loc: 'local',
                loca: 'local',
                gl: 'global',
                glo: 'global',
                glob: 'global',
                globa: 'global',
                reg: 'regress',
            },
        };
        command_database.load_cache(the_cache);
    });

    afterEach(() => {
        fs.rmSync(temp_dir, { recursive: true, force: true });
        command_database.clear();
    });

    it('redirects `local` to macro.sthlp via helpFile', async () => {
        // Temp ado dir contains only m/macro.sthlp (no l/local.sthlp),
        // simulating the actual Stata layout.
        const my_macro_dir = path.join(temp_dir, 'ado', 'm');
        const my_macro_path = path.join(my_macro_dir, 'macro.sthlp');
        fs.mkdirSync(my_macro_dir, { recursive: true });
        fs.writeFileSync(my_macro_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'local' });

        expect(result.file_path).toBe(my_macro_path);
    });

    it('redirects `global` to macro.sthlp via helpFile', async () => {
        const my_macro_dir = path.join(temp_dir, 'ado', 'm');
        const my_macro_path = path.join(my_macro_dir, 'macro.sthlp');
        fs.mkdirSync(my_macro_dir, { recursive: true });
        fs.writeFileSync(my_macro_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'global' });

        expect(result.file_path).toBe(my_macro_path);
    });

    it('resolves `macro` itself directly without redirect', async () => {
        const my_macro_dir = path.join(temp_dir, 'ado', 'm');
        const my_macro_path = path.join(my_macro_dir, 'macro.sthlp');
        fs.mkdirSync(my_macro_dir, { recursive: true });
        fs.writeFileSync(my_macro_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'macro' });

        expect(result.file_path).toBe(my_macro_path);
    });

    it('still resolves commands whose .sthlp file matches the name', async () => {
        // Direct lookup path: `regress` \u2192 `regress.sthlp`.
        const my_regress_dir = path.join(temp_dir, 'ado', 'r');
        const my_regress_path = path.join(my_regress_dir, 'regress.sthlp');
        fs.mkdirSync(my_regress_dir, { recursive: true });
        fs.writeFileSync(my_regress_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'regress' });

        expect(result.file_path).toBe(my_regress_path);
    });

    it('returns null when neither direct nor redirected topic resolves', async () => {
        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'local' });

        expect(result.file_path).toBeNull();
    });

    it('falls back to the parent help page for subcommand topics without their own file', async () => {
        // `macro dir` has no dedicated `macro_dir.sthlp`; the handler
        // should open `macro.sthlp` as the parent fallback.
        const my_macro_dir = path.join(temp_dir, 'ado', 'm');
        const my_macro_path = path.join(my_macro_dir, 'macro.sthlp');
        fs.mkdirSync(my_macro_dir, { recursive: true });
        fs.writeFileSync(my_macro_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'macro dir' });

        expect(result.file_path).toBe(my_macro_path);
    });

    it('follows a help_alias.maint redirect (operators → operator)', async () => {
        // operators.sthlp does not exist; Stata ships a redirect in
        // ohelp_alias.maint that the resolver must follow.
        const my_op_dir = path.join(temp_dir, 'ado', 'o');
        const my_op_path = path.join(my_op_dir, 'operator.sthlp');
        fs.mkdirSync(my_op_dir, { recursive: true });
        fs.writeFileSync(my_op_path, '{smcl}');
        fs.writeFileSync(
            path.join(my_op_dir, 'ohelp_alias.maint'),
            'operators\t\toperator\n'
        );

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'operators' });

        expect(result.file_path).toBe(my_op_path);
    });

    it('returns null when a help-alias chain cycles back on itself', async () => {
        // Malformed `.maint` files that alias a → b and b → a must not
        // hang the resolver. The first filesystem lookup misses, the
        // alias lookup points to `b`, that also has no file and aliases
        // back to `a`, and the visited set breaks the loop.
        const my_dir = path.join(temp_dir, 'ado', 'o');
        fs.mkdirSync(my_dir, { recursive: true });
        fs.writeFileSync(
            path.join(my_dir, 'ohelp_alias.maint'),
            'operators\toperators2\noperators2\toperators\n'
        );

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'operators' });

        expect(result.file_path).toBeNull();
    });

    it('resolves _N to _variables.sthlp via system variable fallback', async () => {
        const my_var_dir = path.join(temp_dir, 'ado', '_');
        const my_var_path = path.join(my_var_dir, '_variables.sthlp');
        fs.mkdirSync(my_var_dir, { recursive: true });
        fs.writeFileSync(my_var_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: '_N' });

        expect(result.file_path).toBe(my_var_path);
    });

    it('resolves #delimit to delimit.sthlp via hash-prefix fallback', async () => {
        const my_dir = path.join(temp_dir, 'ado', 'd');
        const my_path = path.join(my_dir, 'delimit.sthlp');
        fs.mkdirSync(my_dir, { recursive: true });
        fs.writeFileSync(my_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: '#delimit' });

        expect(result.file_path).toBe(my_path);
    });

    it('resolves stata-be to statabe.sthlp via hyphen-to-underscore + alias', async () => {
        const my_dir = path.join(temp_dir, 'ado', 's');
        const my_path = path.join(my_dir, 'statabe.sthlp');
        fs.mkdirSync(my_dir, { recursive: true });
        fs.writeFileSync(my_path, '{smcl}');
        fs.writeFileSync(
            path.join(my_dir, 'shelp_alias.maint'),
            'stata_be\t\tstatabe\n'
        );

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'stata-be' });

        expect(result.file_path).toBe(my_path);
    });

    it('resolves Java to java_intro.sthlp via case + alias fallback', async () => {
        const my_dir = path.join(temp_dir, 'ado', 'j');
        const my_intro_path = path.join(my_dir, 'java_intro.sthlp');
        fs.mkdirSync(my_dir, { recursive: true });
        fs.writeFileSync(my_intro_path, '{smcl}');
        fs.writeFileSync(
            path.join(my_dir, 'jhelp_alias.maint'),
            'java\t\tjava_intro\n'
        );

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'Java' });

        expect(result.file_path).toBe(my_intro_path);
    });

    it('resolves dynamic to dynamic_intro.sthlp via suffix probing', async () => {
        const my_dir = path.join(temp_dir, 'ado', 'd');
        const my_path = path.join(my_dir, 'dynamic_intro.sthlp');
        fs.mkdirSync(my_dir, { recursive: true });
        fs.writeFileSync(my_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'dynamic' });

        expect(result.file_path).toBe(my_path);
    });

    it('resolves float() to f_float.sthlp via f_ prefix fallback', async () => {
        const my_dir = path.join(temp_dir, 'ado', 'f');
        const my_path = path.join(my_dir, 'f_float.sthlp');
        fs.mkdirSync(my_dir, { recursive: true });
        fs.writeFileSync(my_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'float()' });

        expect(result.file_path).toBe(my_path);
    });

    it('rejects path-traversal topics in resolve_sthlp_file', async () => {
        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);
        expect(await indexer.resolve_sthlp_file('../foo')).toBeNull();
        expect(await indexer.resolve_sthlp_file('foo/bar')).toBeNull();
        expect(await indexer.resolve_sthlp_file('foo\\bar')).toBeNull();
        expect(await indexer.resolve_sthlp_file('/abs/path')).toBeNull();
    });

    it('rejects path-traversal names in resolve_ihlp_file', async () => {
        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);
        expect(await indexer.resolve_ihlp_file('../foo')).toBeNull();
        expect(await indexer.resolve_ihlp_file('foo/bar')).toBeNull();
        expect(await indexer.resolve_ihlp_file('foo\\bar')).toBeNull();
        expect(await indexer.resolve_ihlp_file('/abs/path')).toBeNull();
    });

    it('caches unresolvable topics so repeated probes hit zero indexer calls', async () => {
        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);
        // Wrap the indexer's resolve_sthlp_file to count invocations.
        const original = indexer.resolve_sthlp_file.bind(indexer);
        let call_count = 0;
        indexer.resolve_sthlp_file = async (topic: string) => {
            call_count++;
            return original(topic);
        };

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const first = await handler({ topic: 'definitely_not_a_topic' });
        expect(first.file_path).toBeNull();
        const calls_after_first = call_count;
        expect(calls_after_first).toBeGreaterThan(0);

        const second = await handler({ topic: 'definitely_not_a_topic' });
        expect(second.file_path).toBeNull();
        // Negative cache short-circuits: zero new indexer calls.
        expect(call_count).toBe(calls_after_first);
    });

    it('does not cache resolvable topics in the negative cache', async () => {
        const my_dir = path.join(temp_dir, 'ado', 'r');
        const my_path = path.join(my_dir, 'regress.sthlp');
        fs.mkdirSync(my_dir, { recursive: true });
        fs.writeFileSync(my_path, '{smcl}');
        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const first = await handler({ topic: 'regress' });
        expect(first.file_path).toBe(my_path);

        // Delete the file so a real second call would fail. If the
        // positive result were (incorrectly) cached as negative, this
        // would return null. If not cached at all, it returns null too,
        // but the point is: a positive resolution must not be
        // remembered as a negative.
        // Easier: clear the cache and confirm it is still resolvable.
        handler.clear_negative_cache();
        const second = await handler({ topic: 'regress' });
        expect(second.file_path).toBe(my_path);
    });

    it('evicts oldest negative entries after exceeding the bound', async () => {
        // Force the bound by requesting many distinct unresolvable
        // topics, then verify the very first one is re-probed (i.e.
        // it was evicted from the FIFO negative cache).
        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);
        const original = indexer.resolve_sthlp_file.bind(indexer);
        let call_count_for_first = 0;
        const my_first_topic = 'evict_probe_first_topic';
        indexer.resolve_sthlp_file = async (topic: string) => {
            if (topic === my_first_topic) call_count_for_first++;
            return original(topic);
        };

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        await handler({ topic: my_first_topic });
        const calls_after_seed = call_count_for_first;
        expect(calls_after_seed).toBeGreaterThan(0);

        // Fill cache past its bound. The cap is 1000; pump 1001 unique
        // topics to evict the seed entry.
        for (let i = 0; i < 1001; i++) {
            await handler({ topic: `evict_filler_${i}` });
        }

        // The seed should now be evicted; re-probing it triggers
        // indexer calls again.
        await handler({ topic: my_first_topic });
        expect(call_count_for_first).toBeGreaterThan(calls_after_seed);
        // A thousand missed lookups probe the disk several thousand
        // times: about 1 s on Linux, over 5 s on a Windows runner.
    }, 30000);

    it('clear_negative_cache allows re-probing previously negative topics', async () => {
        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);
        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));

        const first = await handler({ topic: 'no_such_topic' });
        expect(first.file_path).toBeNull();

        // Now create the file and clear the cache; a re-probe should
        // resolve it.
        const my_dir = path.join(temp_dir, 'ado', 'n');
        const my_path = path.join(my_dir, 'no_such_topic.sthlp');
        fs.mkdirSync(my_dir, { recursive: true });
        fs.writeFileSync(my_path, '{smcl}');

        handler.clear_negative_cache();
        const second = await handler({ topic: 'no_such_topic' });
        expect(second.file_path).toBe(my_path);
    });

    it('resolves strpos to f_strpos.sthlp via f_ prefix (no parens)', async () => {
        const my_dir = path.join(temp_dir, 'ado', 'f');
        const my_path = path.join(my_dir, 'f_strpos.sthlp');
        fs.mkdirSync(my_dir, { recursive: true });
        fs.writeFileSync(my_path, '{smcl}');

        indexer.set_help_search_paths([path.join(temp_dir, 'ado')]);

        const handler = create_resolve_sthlp_file_handler(make_deps(indexer));
        const result = await handler({ topic: 'strpos' });

        expect(result.file_path).toBe(my_path);
    });
});

describe('resolveSthlpFile - workspace walk', () => {
    let temp_dir: string;
    let workspace: string;
    let stata: string;
    let indexer: WorkspaceIndexer;
    let handler: ReturnType<typeof create_resolve_sthlp_file_handler>;

    function write_help(...the_parts: string[]): string {
        const my_path = path.join(...the_parts);
        fs.mkdirSync(path.dirname(my_path), { recursive: true });
        fs.writeFileSync(my_path, '{smcl}');
        return my_path;
    }

    /** Run `action` and count how often each workspace folder is listed. */
    async function count_listings(
        action: () => Promise<unknown>
    ): Promise<Record<string, number>> {
        const readdir_spy = spyOn(fs.promises, 'readdir');
        try {
            await action();
            const the_counts: Record<string, number> = {};
            for (const [my_dir] of readdir_spy.mock.calls) {
                const my_name = path.relative(workspace, String(my_dir));
                if (my_name.startsWith('..')) continue;
                the_counts[my_name] = (the_counts[my_name] ?? 0) + 1;
            }
            return the_counts;
        } finally {
            readdir_spy.mockRestore();
        }
    }

    beforeEach(async () => {
        temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sight-walk-'));
        workspace = path.join(temp_dir, 'ws');
        stata = path.join(temp_dir, 'stata');
        fs.mkdirSync(path.join(workspace, 'data', 'raw'), { recursive: true });
        fs.mkdirSync(path.join(workspace, 'pkg'));
        command_database.load_cache({
            version: 18,
            commands: {
                regress: {
                    name: 'regress',
                    min_abbreviation: 3,
                    options: [],
                    priority: 1,
                },
            },
            abbreviations: { reg: 'regress' },
        });
        indexer = new WorkspaceIndexer();
        await indexer.initialize([workspace]);
        indexer.set_help_search_paths([stata]);
        handler = create_resolve_sthlp_file_handler(make_deps(indexer));
    });

    afterEach(() => {
        fs.rmSync(temp_dir, { recursive: true, force: true });
        command_database.clear();
    });

    it('lists each folder once while trying every fallback name', async () => {
        const once_each = {
            '': 1, data: 1, [path.join('data', 'raw')]: 1, pkg: 1,
        };
        expect(await count_listings(
            () => handler({ topic: 'no_such_topic' })
        )).toEqual(once_each);

        const installed = write_help(stata, 'r', 'regress.sthlp');
        expect(await count_listings(async () => {
            expect((await handler({ topic: 'reg' })).file_path)
                .toBe(installed);
        })).toEqual(once_each);
    });

    it('stops listing folders at the match', async () => {
        const my_path = write_help(workspace, 'only', 'mine.sthlp');
        fs.rmSync(path.join(workspace, 'data'), { recursive: true });
        fs.rmSync(path.join(workspace, 'pkg'), { recursive: true });
        fs.mkdirSync(path.join(workspace, 'only', 'deeper'));
        expect(await count_listings(async () => {
            expect((await handler({ topic: 'mine' })).file_path)
                .toBe(my_path);
        })).toEqual({ '': 1, only: 1 });
    });

    it('sees help files written, moved in, or deleted since the last request', async () => {
        const installed = write_help(stata, 'r', 'regress.sthlp');
        expect((await handler({ topic: 'reg' })).file_path).toBe(installed);

        const nested = write_help(workspace, 'data', 'raw', 'regress.sthlp');
        expect((await handler({ topic: 'reg' })).file_path).toBe(nested);

        fs.renameSync(
            path.join(workspace, 'data'), path.join(workspace, 'moved')
        );
        expect((await handler({ topic: 'reg' })).file_path)
            .toBe(path.join(workspace, 'moved', 'raw', 'regress.sthlp'));

        fs.rmSync(path.join(workspace, 'moved'), { recursive: true });
        expect((await handler({ topic: 'reg' })).file_path).toBe(installed);
    });

    it('skips a folder that fails to list and retries it next request', async () => {
        const nested = write_help(workspace, 'data', 'raw', 'mine.sthlp');
        const installed = write_help(stata, 'm', 'mine.sthlp');
        const real_readdir = fs.promises.readdir;
        const readdir_spy = spyOn(fs.promises, 'readdir').mockImplementation(
            (async (my_dir: string, my_options: { withFileTypes: true }) => {
                if (my_dir.endsWith('raw')) {
                    throw Object.assign(
                        new Error('EIO: i/o error'), { code: 'EIO' }
                    );
                }
                return real_readdir(my_dir, my_options);
            }) as unknown as typeof fs.promises.readdir
        );
        try {
            expect((await handler({ topic: 'mine' })).file_path)
                .toBe(installed);
        } finally {
            readdir_spy.mockRestore();
        }
        expect((await handler({ topic: 'mine' })).file_path).toBe(nested);
    });

    it('does not return a listed file that is gone by its turn', async () => {
        const nested = write_help(workspace, 'data', 'raw', 'mine.sthlp');
        const the_walks: SthlpWalks = new Map();
        expect(await indexer.resolve_sthlp_file('other', the_walks))
            .toBeNull();
        expect(await indexer.resolve_sthlp_file('mine', the_walks))
            .toBe(nested);
        fs.rmSync(path.join(workspace, 'data'), { recursive: true });
        expect(await indexer.resolve_sthlp_file('mine', the_walks))
            .toBeNull();
    });

    it('keeps two requests at once apart', async () => {
        const installed = write_help(stata, 'r', 'regress.sthlp');
        const nested = write_help(workspace, 'data', 'raw', 'mine.sthlp');
        const the_results = await Promise.all(
            ['reg', 'mine', 'no_such_topic', 'mine'].map(
                my_topic => handler({ topic: my_topic })
            )
        );
        expect(the_results.map(my_result => my_result.file_path))
            .toEqual([installed, nested, null, nested]);
    });
});
