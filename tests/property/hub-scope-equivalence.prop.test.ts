/**
 * Skipping a repeat registration, and folding symbol tables in place, must
 * not change a result. The first property runs the same random edits,
 * reads and resolutions, including failed reads and cancellations, against
 * two resolvers: one as shipped, one that registers on every cache hit as
 * earlier versions did. The second checks the in-place fold against
 * merge_symbol_tables.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import type { CancellationToken } from 'vscode-languageserver';
import {
    create_empty_symbol_table,
    merge_symbol_tables,
    merge_symbol_tables_into,
} from '../../src/analyzer';
import { DependencyGraph } from '../../src/dependency-graph';
import { ForwardScopeResolver } from '../../src/forward-scope-resolver';
import { ScopeResolver } from '../../src/scope-resolver';
import type {
    ForwardCall,
    ForwardCallType,
    MacroSymbol,
    ScopeResolverConfig,
    SymbolTable,
} from '../../src/types';
import { Logger } from '../../src/utils/logger';
import { create_test_scope_resolver_logger } from '../test-logger';

const FILE_COUNT = 5;
const uri_of = (index: number): string =>
    `file:///sight-hub-prop/f${index}.do`;
const path_of = (index: number): string => `/sight-hub-prop/f${index}.do`;

/** Maps and Sets in insertion order, so a changed order is a difference. */
const ordered_json = (value: unknown): string =>
    JSON.stringify(value, (_key, my_value: unknown) =>
        my_value instanceof Map || my_value instanceof Set
            ? [...my_value]
            : my_value);

/** Never remembers a version, so every cache hit registers again. */
class ForgetfulMap extends Map<string, number> {
    override get(): undefined {
        return undefined;
    }
}

type Mode = NonNullable<ScopeResolverConfig['backward_dependencies']>;
interface FileSpec {
    header: 'none' | 'done-by' | 'standalone';
    header_parent: number;
    calls: { type: ForwardCallType; target: number }[];
}
type Step =
    | { kind: 'edit'; file: number; spec: FileSpec; invalidate: boolean }
    | { kind: 'remove'; file: number }
    | { kind: 'close'; file: number }
    | { kind: 'read'; file: number; wd: number; mode: Mode; cached: boolean }
    | { kind: 'commit'; file: number; mode: Mode }
    | { kind: 'outage'; file: number; failing: boolean }
    | { kind: 'resolve'; file: number; mode: Mode; cancel_after?: number }
    | { kind: 'rescan' };

function file_text(index: number, spec: FileSpec): string {
    const the_lines: string[] = [];
    if (spec.header === 'done-by') {
        the_lines.push(`// @lsp-done-by: "f${spec.header_parent}.do"`);
    } else if (spec.header === 'standalone') {
        the_lines.push('// sight: standalone');
    }
    the_lines.push(`global shared ${index}`, `local l${index} 1`);
    for (const my_call of spec.calls) {
        the_lines.push(`${my_call.type} "f${my_call.target}.do"`);
    }
    the_lines.push(`global g${index} 1`);
    return `${the_lines.join('\n')}\n`;
}

function forward_calls(content: string): ForwardCall[] {
    return content.split('\n').flatMap((text, line): ForwardCall[] => {
        const match = /^(do|include) "([^"]+)"$/.exec(text);
        if (!match) return [];
        return [{
            type: match[1] as ForwardCallType,
            raw_path: match[2]!,
            is_static: true,
            call_site_line: line,
            range: {
                start: { line, character: 0 },
                end: { line, character: text.length },
            },
            source: 'command',
        }];
    });
}

const arbitrary_file = fc.nat({ max: FILE_COUNT - 1 });
const arbitrary_mode = fc.constantFrom<Mode>('auto', 'auto', 'auto', 'explicit');
const arbitrary_spec: fc.Arbitrary<FileSpec> = fc.record({
    header: fc.constantFrom<FileSpec['header']>(
        'none', 'none', 'none', 'done-by', 'standalone'
    ),
    header_parent: arbitrary_file,
    calls: fc.array(
        fc.record({
            type: fc.constantFrom<ForwardCallType>('do', 'include'),
            target: arbitrary_file,
        }),
        { maxLength: 3 }
    ),
});
const arbitrary_step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({
        kind: fc.constant('edit' as const), file: arbitrary_file,
        spec: arbitrary_spec, invalidate: fc.boolean(),
    }),
    fc.record({ kind: fc.constant('remove' as const), file: arbitrary_file }),
    fc.record({ kind: fc.constant('close' as const), file: arbitrary_file }),
    fc.record({
        kind: fc.constant('read' as const), file: arbitrary_file,
        wd: fc.nat({ max: 1 }), mode: arbitrary_mode, cached: fc.boolean(),
    }),
    fc.record({
        kind: fc.constant('commit' as const), file: arbitrary_file,
        mode: arbitrary_mode,
    }),
    fc.record({
        kind: fc.constant('outage' as const), file: arbitrary_file,
        failing: fc.boolean(),
    }),
    fc.record({
        kind: fc.constant('resolve' as const), file: arbitrary_file,
        mode: arbitrary_mode,
        // Cancel at the nth check the resolution makes, or never.
        cancel_after: fc.option(fc.nat({ max: 30 }), { nil: undefined }),
    }),
    fc.record({ kind: fc.constant('rescan' as const) })
);

function make_resolver(
    files: Map<string, string>,
    failing_uris: Set<string>,
    graph: DependencyGraph,
    registers_on_every_hit: boolean
): ScopeResolver {
    const resolver = new ScopeResolver(create_test_scope_resolver_logger(), {
        read_file: async (uri) => {
            if (failing_uris.has(uri)) throw new Error('EIO');
            const content = files.get(uri);
            if (content === undefined) throw new Error('ENOENT');
            return content;
        },
        exists: async (uri) => files.has(uri),
    });
    if (registers_on_every_hit) {
        Object.assign(resolver, {
            auto_registered_versions: new ForgetfulMap(),
        });
    }
    const forward = new ForwardScopeResolver(resolver);
    resolver.set_forward_scope_resolver(forward);
    resolver.set_dependency_graph(graph);
    forward.set_dependency_graph(graph);
    forward.set_workspace_roots(['/sight-hub-prop']);
    return resolver;
}

function token_cancelled_after(checks: number): CancellationToken {
    let checks_left = checks;
    return {
        get isCancellationRequested(): boolean {
            return checks_left-- <= 0;
        },
        onCancellationRequested: () => ({ dispose: () => undefined }),
    };
}

/** Transitive children in plain Set order, as earlier versions walked it. */
function children_in_set_order(
    resolver: ScopeResolver, parent_uri: string
): string[] {
    const visited = new Set([parent_uri]);
    const queue = [parent_uri];
    for (const my_uri of queue) {
        for (const my_child of resolver.get_backward_directive_children(my_uri)) {
            if (visited.has(my_child)) continue;
            visited.add(my_child);
            queue.push(my_child);
        }
    }
    return queue.slice(1);
}

async function apply_step(
    resolver: ScopeResolver, files: Map<string, string>, step: Step
): Promise<string> {
    switch (step.kind) {
        case 'edit':
            if (step.invalidate) {
                resolver.invalidate_file_cache(uri_of(step.file));
            }
            return '';
        case 'remove':
            resolver.invalidate_file_cache(uri_of(step.file));
            return '';
        case 'close':
            resolver.invalidate_file_cache(uri_of(step.file), {
                preserve_forward_call_relationships: true,
                preserve_backward_directive_dependencies: true,
            });
            await resolver.resync_backward_directive_dependencies_from_disk(
                uri_of(step.file), { backward_dependencies: 'auto' }
            );
            return '';
        case 'read':
            return ordered_json(await resolver.get_parsed_file(
                uri_of(step.file), path_of(step.file), {
                    working_directory: step.wd === 0 ? undefined : '/wd',
                    backward_dependencies: step.mode,
                    skip_disk_if_cached: step.cached,
                }
            ));
        case 'commit':
            resolver.apply_backward_directive_registration(
                uri_of(step.file), [],
                { backward_dependencies: step.mode }, false
            );
            return '';
        case 'outage':
            resolver.invalidate_file_cache(uri_of(step.file));
            return '';
        case 'resolve':
            return ordered_json(await resolver.resolve(
                uri_of(step.file), files.get(uri_of(step.file)) ?? '',
                { backward_dependencies: step.mode },
                step.cancel_after === undefined
                    ? undefined
                    : token_cancelled_after(step.cancel_after)
            ));
        case 'rescan':
            resolver.clear_cache();
            resolver.reset_reverse_deps();
            return '';
    }
}

describe('hub scope equivalence', () => {
    // Every rescan logs its completion.
    beforeAll(() => Logger.initialize({ verbosity: 'error' }));
    afterAll(() => Logger.initialize({ verbosity: 'info' }));

    test('skipping repeat registrations matches registering every time', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.array(arbitrary_spec, {
                    minLength: FILE_COUNT, maxLength: FILE_COUNT,
                }),
                fc.array(arbitrary_step, { minLength: 5, maxLength: 40 }),
                async (the_specs, the_steps) => {
                    const files = new Map<string, string>();
                    const failing_uris = new Set<string>();
                    const graph = new DependencyGraph();
                    const write = (index: number, spec: FileSpec): void => {
                        const content = file_text(index, spec);
                        files.set(uri_of(index), content);
                        graph.update_caller(
                            uri_of(index), forward_calls(content)
                        );
                    };
                    const rescan = (): void => {
                        for (const [my_uri, my_content] of files) {
                            graph.update_caller(
                                my_uri, forward_calls(my_content)
                            );
                        }
                        graph.mark_scan_complete();
                    };
                    the_specs.forEach((my_spec, i) => write(i, my_spec));
                    rescan();

                    const shipped = make_resolver(
                        files, failing_uris, graph, false
                    );
                    const reference = make_resolver(
                        files, failing_uris, graph, true
                    );
                    for (const my_step of the_steps) {
                        if (my_step.kind === 'edit') {
                            write(my_step.file, my_step.spec);
                        } else if (my_step.kind === 'remove') {
                            files.delete(uri_of(my_step.file));
                            graph.remove_caller(uri_of(my_step.file));
                        } else if (my_step.kind === 'outage') {
                            if (my_step.failing) {
                                failing_uris.add(uri_of(my_step.file));
                            } else {
                                failing_uris.delete(uri_of(my_step.file));
                            }
                        } else if (my_step.kind === 'rescan') {
                            graph.reset();
                        }
                        expect(await apply_step(shipped, files, my_step))
                            .toBe(await apply_step(reference, files, my_step));
                        if (my_step.kind === 'rescan') rescan();
                        for (let i = 0; i < FILE_COUNT; i++) {
                            expect([...shipped
                                .get_transitive_backward_directive_children(
                                    uri_of(i)
                                )]
                            ).toEqual(
                                children_in_set_order(reference, uri_of(i))
                            );
                        }
                    }
                }
            ),
            { numRuns: 150 }
        );
    }, 60000);

    test('the in-place fold matches merge_symbol_tables', () => {
        const symbol = (name: string, line: number): MacroSymbol => ({
            name,
            type: 'global',
            location: {
                uri: uri_of(line),
                range: {
                    start: { line, character: 0 },
                    end: { line, character: 1 },
                },
            },
        } as MacroSymbol);
        const the_kinds = [
            'programs', 'localMacros', 'globalMacros',
            'variables', 'scalars', 'matrices',
        ] as const;
        const arbitrary_table = fc.array(
            fc.record({
                kind: fc.constantFrom(...the_kinds),
                name: fc.constantFrom('a', 'b', 'c', 'd'),
                line: fc.nat({ max: 9 }),
            }),
            { maxLength: 8 }
        ).map((the_entries): SymbolTable => {
            const table = create_empty_symbol_table();
            for (const { kind, name, line } of the_entries) {
                (table[kind] as Map<string, unknown>)
                    .set(name, symbol(name, line));
            }
            return table;
        });

        fc.assert(fc.property(
            fc.array(arbitrary_table, { maxLength: 6 }),
            (the_tables) => {
                const before = ordered_json(the_tables);
                const folded = create_empty_symbol_table();
                let copied = create_empty_symbol_table();
                for (const my_table of the_tables) {
                    merge_symbol_tables_into(folded, my_table);
                    copied = merge_symbol_tables(copied, my_table);
                }
                expect(ordered_json(folded)).toBe(ordered_json(copied));
                expect(ordered_json(the_tables)).toBe(before);
            }
        ));
    });
});
