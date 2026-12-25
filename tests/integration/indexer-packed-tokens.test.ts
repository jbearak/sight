/**
 * The workspace index keeps tokens packed (src/utils/packed-tokens.ts)
 * and find-references skips files whose text lacks the name. These
 * tests check that the index holds no token objects, that only files
 * with the name are unpacked, and that answers match a scan over the
 * lexer's own tokens, including while files change underneath it.
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { URI } from 'vscode-uri';
import type { Location } from 'vscode-languageserver';
import { DependencyGraph } from '../../src/dependency-graph';
import { DocumentStore } from '../../src/document-store';
import { WorkspaceIndexer, type IndexedFileData } from '../../src/indexer';
import { StataLexer } from '../../src/lexer';
import { ReferencesProvider } from '../../src/providers/references';
import { PackedTokens } from '../../src/utils/packed-tokens';

/** Token objects reachable from `root` through plain data. */
function count_token_objects(root: unknown): number {
    const the_seen = new Set<unknown>();
    const the_pending: unknown[] = [root];
    let count = 0;
    while (the_pending.length > 0) {
        const my_value = the_pending.pop();
        if (typeof my_value !== 'object' || my_value === null) continue;
        if (ArrayBuffer.isView(my_value) || the_seen.has(my_value)) continue;
        the_seen.add(my_value);
        if ('type' in my_value && 'value' in my_value && 'range' in my_value) {
            count++;
        }
        if (my_value instanceof Map) {
            the_pending.push(...my_value.keys(), ...my_value.values());
        } else if (my_value instanceof Set) {
            the_pending.push(...my_value);
        } else {
            the_pending.push(...Object.values(my_value));
        }
    }
    return count;
}

describe('Workspace index with packed tokens', () => {
    let temp_dir: string;
    let indexer: WorkspaceIndexer;
    let store: DocumentStore;
    let provider: ReferencesProvider;

    const path_of = (name: string): string => join(temp_dir, name);
    const uri_of = (name: string): string => URI.file(path_of(name)).toString();
    const write = (name: string, content: string): void =>
        writeFileSync(path_of(name), content);

    beforeEach(() => {
        temp_dir = mkdtempSync(join(tmpdir(), 'packed-tokens-'));
        indexer = new WorkspaceIndexer();
        indexer.set_dependency_graph(new DependencyGraph());
        store = new DocumentStore();
        provider = new ReferencesProvider();
    });

    afterEach(() => {
        indexer.cancel();
        rmSync(temp_dir, { recursive: true, force: true });
    });

    /** References to `name`, at its first use in `text`, unsaved in main.do. */
    async function references(
        name: string,
        text: string,
        from: WorkspaceIndexer = indexer,
    ): Promise<Location[]> {
        const uri = uri_of('main.do');
        await store.open(uri, text, 1);
        const document = store.get(uri);
        if (!document) throw new Error('main.do is not open');
        const the_lines = text.split('\n');
        const line = the_lines.findIndex((my_line) => my_line.includes(name));
        const character = the_lines[line].indexOf(name);
        return provider.get_references(
            document, { line, character }, { includeDeclaration: true }, from);
    }

    /**
     * The indexer with every file's tokens straight from the lexer and
     * no source, as the index held them before they were packed.
     */
    function with_lexer_tokens(): WorkspaceIndexer {
        const the_files = new Map<string, IndexedFileData>();
        for (const [my_uri, my_file] of indexer.get_indexed_files()) {
            // The index has never kept tokens for .mata files.
            if (my_uri.endsWith('.mata')) {
                the_files.set(my_uri, { uri: my_uri, tokens: [] });
                continue;
            }
            const content = readFileSync(fileURLToPath(my_uri), 'utf8');
            the_files.set(my_uri, {
                uri: my_uri,
                tokens: new StataLexer().tokenize(content).tokens,
                context_ranges: my_file.context_ranges,
            });
        }
        return new Proxy(indexer, {
            get(target, key) {
                if (key === 'get_indexed_files') return () => the_files;
                const value = Reflect.get(target, key, target);
                return typeof value === 'function' ? value.bind(target) : value;
            },
        });
    }

    it('keeps no token objects', async () => {
        for (let i = 0; i < 5; i++) {
            write(`f${i}.do`, `gen x${i} = age * 2\nlocal m "\`x' $y"\n`);
        }
        await indexer.initialize([temp_dir]);

        expect(indexer.get_indexed_files().size).toBe(5);
        expect(count_token_objects(indexer)).toBe(0);
        // The tokens are still there for whoever asks.
        const file = indexer.get_indexed_files().get(uri_of('f3.do'));
        expect(file?.tokens).toStrictEqual(
            new StataLexer().tokenize(file?.source ?? '').tokens);
    });

    it('unpacks only the files that contain the name', async () => {
        for (let i = 0; i < 12; i++) {
            write(`f${i}.do`, i % 4 === 0 ? 'gen b = income\n' : 'gen b = age\n');
        }
        await indexer.initialize([temp_dir]);
        const unpack = spyOn(PackedTokens.prototype, 'unpack');
        try {
            const the_locations = await references('income', 'gen income = 1\n');
            expect(the_locations.map(({ uri }) => uri)).toEqual([
                uri_of('main.do'),
                uri_of('f0.do'), uri_of('f4.do'), uri_of('f8.do'),
            ]);
            expect(unpack).toHaveBeenCalledTimes(3);
        } finally {
            unpack.mockRestore();
        }
    });

    it('finds what a scan over the lexer tokens finds', async () => {
        write('macros.do', [
            'include "main.do"',
            "di `m' `\"`m'\"' \"`m' $g ${g}\" ${g} $g ``m'' `x`m'' ${x`m'}",
            '#delimit ;',
            "di \"a\r\n`m'\" ///",
            " $g;",
            '#delimit cr',
            '/* m g */ // m $g',
        ].join('\r\n'));
        write('names.do', [
            'include "main.do"',
            'regress y i.v ib3.v c.v#i.v2 V v_ _v v2 L.v if v == .v & r(v)',
            'summarize v-v2 v* /* v */ // v',
            'p v',
            'P',
            'di s + S + mat[1,1]',
            'mata:',
            'v = 1 + s',
            'p()',
            'end',
            'append using v.dta',
            "local caf\u00e9 v\u0301 v\u{1F600}v",
            'input v s',
            '1 2',
            'end',
            'di "v" + v + "unclosed v',
        ].join('\n'));
        write('none.do', 'include "main.do"\ndi 1\n');
        write('lib.mata', 'function p(v) return(v)\n');
        const text = [
            'gen v = 1',
            'local m 1',
            'global g 1',
            'scalar s = 1',
            'matrix mat = (1)',
            'program define p ',
            'end',
        ].join('\n');
        write('main.do', text);
        await indexer.initialize([temp_dir]);

        const lexer_indexer = with_lexer_tokens();
        // Each puts the cursor on one of the names declared above.
        for (const my_name of ['v =', 'm 1', 'g 1', 's =', 'mat =', 'p ']) {
            const the_expected = await references(my_name, text, lexer_indexer);
            const the_locations = await references(my_name, text);
            expect(the_locations).toStrictEqual(the_expected);
            expect(the_locations.some(({ uri }) => uri !== uri_of('main.do')))
                .toBe(true);
        }
    });

    it('answers from the indexed text until a changed file is reindexed', async () => {
        write('a.do', 'gen b = income\n');
        write('b.do', '\n\ngen b = income\n');
        await indexer.initialize([temp_dir]);

        // Neither the edit nor the deletion has reached the index yet.
        write('a.do', '* moved\n\n\ngen b = income\n');
        rmSync(path_of('b.do'));
        const text = 'gen income = 1\n';
        const lines = (the_locations: Location[]): string[] => the_locations
            .map(({ uri, range }) => `${uri}:${range.start.line}`);
        expect(lines(await references('income', text))).toEqual([
            `${uri_of('main.do')}:0`, `${uri_of('a.do')}:0`,
            `${uri_of('b.do')}:2`,
        ]);

        // Files already handed out keep the tokens they had.
        const before_update = indexer.get_indexed_files().get(uri_of('a.do'));
        await indexer.index_file(path_of('a.do'));
        await indexer.index_file(path_of('b.do'));
        expect(before_update?.tokens[0].value).toBe('gen');
        expect(lines(await references('income', text))).toEqual([
            `${uri_of('main.do')}:0`, `${uri_of('a.do')}:3`,
        ]);
        expect(count_token_objects(indexer)).toBe(0);
    });
});
