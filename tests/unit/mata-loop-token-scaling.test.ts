/**
 * Loop expansion looks for Mata setters in each `mata:` statement of a loop
 * body. It used to filter the whole token stream per statement, so n loops
 * with a Mata line cost O(n^2). It now starts at the statement by binary
 * search and stops at its end.
 */
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import type { Position, Range } from 'vscode-languageserver-textdocument';
import { SemanticAnalyzer } from '../../src/analyzer';
import { tokens_within } from '../../src/analyzer/c-local-arg-positions';
import { StataLexer } from '../../src/lexer';
import { StataParser } from '../../src/parser';
import type { Token } from '../../src/types';

function compare(a: Position, b: Position): number {
    return a.line !== b.line ? a.line - b.line : a.character - b.character;
}

/** The old rule: filter the whole stream. */
function filtered_tokens(tokens: Token[], range: Range): Token[] {
    return tokens.filter((my_token) =>
        compare(my_token.range.start, range.start) >= 0 &&
        compare(my_token.range.end, range.end) <= 0
    );
}

const arbitrary_source = fc.array(
    fc.constantFrom(
        'mata: st_local("a", "1")',
        'mata:',
        'mata {',
        'end',
        '}',
        'st_local("b", "2")',
        'foreach v in a b {',
        'program define p',
        'python:',
        '/* opens',
        'closes */ gen x = 1',
        '/* a */ /* b */',
        '* star /* opens',
        'gen x = 1 ///',
        '#delimit ;',
        '#delimit cr',
        'local a = 1 ; local b = 2 ;',
        'display `"unclosed',
        'display "`a\' $b"',
        ''
    ),
    { maxLength: 20 }
).map((the_lines) => the_lines.join('\n'));

describe('tokens of one Mata statement', () => {
    it('matches a filter over the whole token stream', () => {
        const arbitrary_position = fc.record({
            line: fc.integer({ min: 0, max: 21 }),
            character: fc.integer({ min: 0, max: 28 }),
        });
        fc.assert(fc.property(
            arbitrary_source, arbitrary_position, arbitrary_position,
            (my_source, start, end) => {
                const tokens = new StataLexer().tokenize(my_source).tokens;
                const the_ranges = [
                    { start, end },
                    ...tokens.map((my_token) => my_token.range),
                    ...new StataParser().parse(tokens).ast.nodes
                        .map((my_node) => my_node.range),
                ];
                for (const my_range of the_ranges) {
                    expect(tokens_within(tokens, my_range)).toEqual(
                        filtered_tokens(tokens, my_range)
                    );
                }
            }
        ), { numRuns: 500 });
    });

    it('finds nothing in an empty stream', () => {
        const position = { line: 0, character: 0 };
        expect(tokens_within([], { start: position, end: position }))
            .toEqual([]);
    });

    it('visits each token a bounded number of times', () => {
        function visits_per_token(count: number): number {
            const the_lines: string[] = [];
            for (let i = 0; i < count; i++) {
                the_lines.push(
                    'foreach v in a b {',
                    `    mata: st_local("m${i}", "3")`,
                    `    local t_\`v' = "\`m${i}'"`,
                    '}'
                );
            }
            const tokens = new StataLexer()
                .tokenize(the_lines.join('\n') + '\n').tokens;
            const ast = new StataParser().parse(tokens).ast;
            let visits = 0;
            // Count element reads, and the reads `filter` makes.
            const counted = new Proxy(tokens, {
                get(target, key) {
                    if (typeof key === 'string' && /^\d+$/.test(key)) visits++;
                    return Reflect.get(target, key);
                },
            });
            new SemanticAnalyzer().analyze(
                ast, 'file:///mata-loops.do', undefined, undefined, counted
            );
            return visits / tokens.length;
        }
        const small = visits_per_token(100);
        const large = visits_per_token(200);
        // Per-token visits stay flat but for the binary search; a scan
        // per statement doubles them.
        expect(large).toBeLessThan(small * 1.25);
    });
});
