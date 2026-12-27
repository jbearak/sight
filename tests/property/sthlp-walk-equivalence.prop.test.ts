/**
 * Property: names looked up with one shared walk resolve to the same
 * files as one full walk per name, which is what the resolver did
 * before requests shared a walk. `separate_walk` is that old search.
 */

import { describe, it, expect } from 'bun:test';
import * as fc from 'fast-check';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorkspaceIndexer, type SthlpWalks } from '../../src/indexer';

const EXCLUDED_DIRS = new Set([
    '.git', 'node_modules', '.svn', '.hg', '__pycache__',
]);
const MAX_DEPTH = 8;

function separate_walk(root: string, basename: string): string | null {
    const the_dirs = [{ path: root, depth: 0 }];
    while (the_dirs.length > 0) {
        const my_dir = the_dirs.pop()!;
        if (my_dir.depth >= MAX_DEPTH) continue;
        const the_entries = fs.readdirSync(
            my_dir.path, { withFileTypes: true }
        );
        for (const my_entry of the_entries) {
            const my_path = path.join(my_dir.path, my_entry.name);
            if (my_entry.isDirectory()) {
                if (!EXCLUDED_DIRS.has(my_entry.name)) {
                    the_dirs.push({ path: my_path, depth: my_dir.depth + 1 });
                }
            } else if (my_entry.name === basename) {
                if (my_entry.isFile()) return my_path;
                if (my_entry.isSymbolicLink() && fs.existsSync(my_path)
                    && fs.statSync(my_path).isFile()) return my_path;
            }
        }
    }
    return null;
}

/**
 * Whether the resolver takes a file directly in a search directory. Asks
 * `access`, as it does: in Bun on Windows that accepts a dangling link,
 * and `existsSync` does not.
 */
async function is_taken_directly(file_path: string): Promise<boolean> {
    try {
        await fs.promises.access(file_path);
        return true;
    } catch {
        return false;
    }
}

async function separate_lookup(
    the_search_dirs: string[],
    the_roots: string[],
    topic: string
): Promise<string | null> {
    const my_basename = `${topic}.sthlp`;
    for (const my_dir of the_search_dirs) {
        const the_direct = [
            path.join(my_dir, topic.charAt(0).toLowerCase(), my_basename),
            path.join(my_dir, my_basename),
        ];
        for (const my_path of the_direct) {
            if (await is_taken_directly(my_path)) return my_path;
        }
        if (!the_roots.includes(my_dir)) continue;
        const my_match = separate_walk(my_dir, my_basename);
        if (my_match) return my_match;
    }
    return null;
}

const TOPICS = ['reg', 'Reg', 'mine', 'mine_intro', 'absent'];

const arbitrary_entry = fc.record({
    // Two roots, one inside the other, plus an ado path.
    base: fc.constantFrom('ws', 'ws/inner', 'ado'),
    dirs: fc.array(
        fc.constantFrom('a', 'b', 'm', 'r', '.hidden', 'node_modules'),
        { maxLength: 9 }
    ),
    topic: fc.constantFrom('reg', 'Reg', 'mine', 'mine_intro'),
    kind: fc.constantFrom(
        'file', 'file', 'file', 'link', 'dangling', 'folder', 'loop'
    ),
});

describe('shared .sthlp walk', () => {
    it('finds the same file as a separate walk per name', async () => {
        await fc.assert(fc.asyncProperty(
            fc.array(arbitrary_entry, { maxLength: 12 }),
            fc.array(
                fc.constantFrom(...TOPICS), { minLength: 1, maxLength: 8 }
            ),
            async (the_entries, the_topics) => {
                const temp_dir = fs.mkdtempSync(
                    path.join(os.tmpdir(), 'sight-walk-eq-')
                );
                try {
                    const the_roots = ['ws', 'ws/inner'].map(
                        my_name => path.join(temp_dir, my_name)
                    );
                    const ado = path.join(temp_dir, 'ado');
                    for (const my_dir of [...the_roots, ado]) {
                        fs.mkdirSync(my_dir, { recursive: true });
                    }
                    const target = path.join(temp_dir, 'target.sthlp');
                    fs.writeFileSync(target, '{smcl}');
                    for (const my_entry of the_entries) {
                        const my_dir = path.join(
                            temp_dir, my_entry.base, ...my_entry.dirs
                        );
                        fs.mkdirSync(my_dir, { recursive: true });
                        const my_path = path.join(
                            my_dir, `${my_entry.topic}.sthlp`
                        );
                        try {
                            if (my_entry.kind === 'file') {
                                fs.writeFileSync(my_path, '{smcl}');
                            } else if (my_entry.kind === 'link') {
                                fs.symlinkSync(target, my_path);
                            } else if (my_entry.kind === 'dangling') {
                                fs.symlinkSync(`${target}.gone`, my_path);
                            } else if (my_entry.kind === 'folder') {
                                fs.mkdirSync(my_path);
                            } else {
                                fs.symlinkSync(
                                    the_roots[0], path.join(my_dir, 'loop')
                                );
                            }
                        } catch {
                            // Name already taken, or no symlinks here.
                        }
                    }

                    const indexer = new WorkspaceIndexer();
                    await indexer.initialize(the_roots);
                    indexer.set_help_search_paths([ado]);
                    const the_walks: SthlpWalks = new Map();
                    for (const my_topic of the_topics) {
                        expect(await indexer.resolve_sthlp_file(
                            my_topic, the_walks
                        )).toBe(await separate_lookup(
                            [...the_roots, ado], the_roots, my_topic
                        ));
                    }
                } finally {
                    fs.rmSync(temp_dir, { recursive: true, force: true });
                }
            }
        ), { numRuns: 60 });
    }, 60000);
});
