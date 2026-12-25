// A hub project (master.do runs every stage, every stage includes setup.do)
// used to cost cubic work: every cache hit on a file registered all of its
// graph parents again, and every forward call copied all symbols gathered so
// far. These tests count that work instead of timing it, and pin the cases
// where a skipped registration would go stale.
import * as path from 'path';
import { beforeEach, describe, expect, it } from 'bun:test';
import { URI } from 'vscode-uri';
import { DependencyGraph } from '../../src/dependency-graph';
import { ForwardScopeResolver } from '../../src/forward-scope-resolver';
import { ScopeResolver } from '../../src/scope-resolver';
import type { ForwardCall, ForwardCallType } from '../../src/types';
import { create_test_scope_resolver_logger } from '../test-logger';

// On Windows this adds the drive, which registered parent URIs carry too.
const ROOT_PATH = path.resolve('/sight-hub-scope');
const ROOT_URI = URI.file(ROOT_PATH).toString();
const uri_of = (name: string): string => `${ROOT_URI}/${name}`;
const path_of = (name: string): string => path.join(ROOT_PATH, name);

function call(
    type: ForwardCallType, raw_path: string, line: number
): ForwardCall {
    return {
        type,
        raw_path,
        is_static: true,
        call_site_line: line,
        range: {
            start: { line, character: 0 },
            end: { line, character: raw_path.length + 5 },
        },
        source: 'command',
    };
}

/** An in-memory project wired like the server and `sight check`. */
class Project {
    readonly files = new Map<string, string>();
    readonly graph = new DependencyGraph();
    readonly scope_resolver: ScopeResolver;
    readonly forward_resolver: ForwardScopeResolver;

    constructor() {
        const read = (uri: string): string => {
            const content = this.files.get(uri);
            if (content === undefined) throw new Error(`ENOENT: ${uri}`);
            return content;
        };
        this.scope_resolver = new ScopeResolver(
            create_test_scope_resolver_logger(),
            {
                read_file: async (uri) => read(uri),
                exists: async (uri) => this.files.has(uri),
            }
        );
        this.forward_resolver = new ForwardScopeResolver(this.scope_resolver);
        this.scope_resolver.set_forward_scope_resolver(this.forward_resolver);
        this.scope_resolver.set_dependency_graph(this.graph);
        this.forward_resolver.set_dependency_graph(this.graph);
        // Files under a root are served from the cache without a read, as
        // in a real workspace.
        this.forward_resolver.set_workspace_roots([ROOT_PATH]);
    }

    write(name: string, content: string): void {
        this.files.set(uri_of(name), content);
        const the_calls: ForwardCall[] = [];
        content.split('\n').forEach((text, line) => {
            const match = /^(do|include) "([^"]+)"$/.exec(text);
            if (match) {
                the_calls.push(
                    call(match[1] as ForwardCallType, match[2]!, line)
                );
            }
        });
        this.graph.update_caller(uri_of(name), the_calls);
    }

    resolve(name: string) {
        return this.scope_resolver.resolve(
            uri_of(name), this.files.get(uri_of(name))!, {}
        );
    }

    children_of(name: string): string[] {
        return [...this.scope_resolver
            .get_transitive_backward_directive_children(uri_of(name))]
            .map((uri) => uri.slice(ROOT_URI.length + 1));
    }
}

function hub_project(stage_count: number): Project {
    const project = new Project();
    project.write('setup.do', 'global SHARED 1\nlocal common 1\n');
    let master = 'include "setup.do"\n';
    for (let i = 0; i < stage_count; i++) {
        project.write(
            `s${i}.do`,
            `include "setup.do"\nglobal G${i} 1\nlocal l${i} 1\n`
        );
        master += `do "s${i}.do"\n`;
    }
    project.write('master.do', master);
    project.graph.mark_scan_complete();
    return project;
}

/** How many entries `work` writes into any Map. */
async function count_map_writes(work: () => Promise<unknown>): Promise<number> {
    const original_set = Map.prototype.set;
    let writes = 0;
    Map.prototype.set = function (this: Map<unknown, unknown>, key, value) {
        writes++;
        return original_set.call(this, key, value);
    } as typeof original_set;
    try {
        await work();
    } finally {
        Map.prototype.set = original_set;
    }
    return writes;
}

describe('hub project scope work', () => {
    it('looks up graph parents once per file, not once per cache hit', async () => {
        const count_parent_lookups = async (stage_count: number) => {
            const project = hub_project(stage_count);
            const get_parents = project.graph.get_parents.bind(project.graph);
            let lookups = 0;
            project.graph.get_parents = (uri) => {
                lookups++;
                return get_parents(uri);
            };
            for (let i = 0; i < stage_count; i++) {
                await project.resolve(`s${i}.do`);
            }
            return lookups;
        };

        const small = await count_parent_lookups(10);
        const large = await count_parent_lookups(20);
        // Twice the stages is twice the lookups. One lookup per hit would
        // be four times: every stage visits every other stage.
        expect(large / small).toBeLessThan(2.5);
    });

    it('does not copy the gathered symbols at every forward call', async () => {
        const count_writes = async (callee_count: number) => {
            const project = new Project();
            let caller = '';
            for (let i = 0; i < callee_count; i++) {
                project.write(
                    `c${i}.do`,
                    Array.from({ length: 10 }, (_, j) => `global G${i}_${j} 1\n`)
                        .join('')
                );
                caller += `do "c${i}.do"\n`;
            }
            project.write('caller.do', caller);
            project.write('child.do', 'display "child"\n');
            project.write('caller.do', `${caller}do "child.do"\n`);
            project.graph.mark_scan_complete();
            // Fill the parsed-file cache so only resolution is counted.
            await project.resolve('child.do');
            project.scope_resolver.invalidate_scope_cache(uri_of('child.do'));
            return count_map_writes(() => project.resolve('child.do'));
        };

        const small = await count_writes(20);
        const large = await count_writes(40);
        expect(large / small).toBeLessThan(2.5);
    });
});

describe('skipped registration never goes stale', () => {
    let project: Project;

    /** Read `name` as an auto-mode cache hit, as a resolution would. */
    const hit = (name: string): Promise<unknown> =>
        project.scope_resolver.get_parsed_file(uri_of(name), path_of(name), {
            skip_disk_if_cached: true,
            backward_dependencies: 'auto',
        });

    beforeEach(async () => {
        project = new Project();
        project.write('child.do', 'display "child"\n');
        project.write('p1.do', 'do "child.do"\n');
        await hit('child.do');
        await hit('child.do');
        expect(project.children_of('p1.do')).toEqual(['child.do']);
    });

    it('registers a parent the graph gained, and drops one it lost', async () => {
        project.write('p2.do', 'do "child.do"\n');
        await hit('child.do');
        expect(project.children_of('p2.do')).toEqual(['child.do']);

        project.graph.remove_caller(uri_of('p1.do'));
        await hit('child.do');
        expect(project.children_of('p1.do')).toEqual([]);
        expect(project.children_of('p2.do')).toEqual(['child.do']);
    });

    it('registers again after another write to the same child', async () => {
        const resolver = project.scope_resolver;
        resolver.clear_backward_directive_dependencies(uri_of('child.do'));
        await hit('child.do');
        expect(project.children_of('p1.do')).toEqual(['child.do']);

        resolver.sync_backward_directive_dependencies(uri_of('child.do'), []);
        expect(project.children_of('p1.do')).toEqual([]);
        await hit('child.do');
        expect(project.children_of('p1.do')).toEqual(['child.do']);

        resolver.register_backward_directive_dependency(
            uri_of('child.do'), uri_of('other.do')
        );
        await hit('child.do');
        expect(project.children_of('other.do')).toEqual([]);
        expect(project.children_of('p1.do')).toEqual(['child.do']);
    });

    it('does not apply one cached version of a file to another', async () => {
        // Two parses of one file can be cached at once, one per inherited
        // working directory, and an edit can leave the older one behind.
        const read_in_wd = (mode: 'auto' | 'explicit'): Promise<unknown> =>
            project.scope_resolver.get_parsed_file(
                uri_of('child.do'), path_of('child.do'), {
                    skip_disk_if_cached: true,
                    working_directory: '/wd',
                    backward_dependencies: mode,
                }
            );
        project.files.set(uri_of('child.do'), '// sight: standalone\n');
        await read_in_wd('explicit');
        await hit('child.do');
        expect(project.children_of('p1.do')).toEqual(['child.do']);

        await read_in_wd('auto');
        expect(project.children_of('p1.do')).toEqual([]);
    });

    it('registers again when a rescan returns to an old graph version', async () => {
        const version = project.graph.get_version();
        // The server drops both together before it rescans a workspace.
        project.graph.reset();
        project.scope_resolver.reset_reverse_deps();
        project.write('p2.do', 'do "child.do"\n');
        while (project.graph.get_version() < version) {
            project.write('other.do', `${'\n'.repeat(
                project.graph.get_version()
            )}do "elsewhere.do"\n`);
        }
        expect(project.graph.get_version()).toBe(version);

        await hit('child.do');
        expect(project.children_of('p1.do')).toEqual([]);
        expect(project.children_of('p2.do')).toEqual(['child.do']);
    });

    it('registers again when the graph itself is replaced', async () => {
        const other_graph = new DependencyGraph();
        other_graph.update_caller(
            uri_of('p2.do'), [call('do', 'child.do', 0)]
        );
        expect(other_graph.get_version()).toBe(project.graph.get_version());
        project.scope_resolver.set_dependency_graph(other_graph);

        await hit('child.do');
        expect(project.children_of('p1.do')).toEqual([]);
        expect(project.children_of('p2.do')).toEqual(['child.do']);
    });

    it('resolves parent paths again when the workspace roots change', async () => {
        const get_parents = project.graph.get_parents.bind(project.graph);
        let lookups = 0;
        project.graph.get_parents = (uri) => {
            lookups++;
            return get_parents(uri);
        };
        await hit('child.do');
        expect(lookups).toBe(0);
        project.scope_resolver.set_workspace_roots([ROOT_PATH]);
        await hit('child.do');
        expect(lookups).toBe(1);
    });

    it('keeps children in the order they were last read', async () => {
        project = new Project();
        for (const my_name of ['a', 'b', 'c']) {
            project.write(`${my_name}.do`, `display "${my_name}"\n`);
        }
        project.write('hub.do', 'do "a.do"\ndo "b.do"\ndo "c.do"\n');
        for (const my_name of ['a', 'b', 'c', 'a', 'b', 'c']) {
            await hit(`${my_name}.do`);
        }
        expect(project.children_of('hub.do')).toEqual(['a.do', 'b.do', 'c.do']);

        await hit('a.do');
        expect(project.children_of('hub.do')).toEqual(['b.do', 'c.do', 'a.do']);
    });
});
