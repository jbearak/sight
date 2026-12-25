/**
 * `block_comment_lines` runs several times per edit. It used to test every
 * line against every comment, so a file with n comments cost O(n^2): 5.8 s
 * for 16,000 comments. It now walks only the lines each comment touches.
 *
 * The scaling check counts reads of the comment positions, not time.
 */
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import type { Range } from 'vscode-languageserver-textdocument';
import { StataLexer } from '../../src/lexer';
import type { Token } from '../../src/types';
import {
    block_comment_lines,
    block_comment_ranges,
    position_in_block_comment,
} from '../../src/utils/block-comment-utils';

/** The old rule: every line tested against every comment. */
function every_line_against_every_comment(
    content: string,
    tokens: Token[]
): number[] {
    const the_ranges = block_comment_ranges(content, tokens);
    const the_lines: number[] = [];
    content.split('\n').forEach((my_text, my_line) => {
        const my_col = my_text.search(/\S/);
        if (my_col >= 0 &&
            position_in_block_comment(my_line, my_col, the_ranges)) {
            the_lines.push(my_line);
        }
    });
    return the_lines;
}

function comment_token(range: Range): Token {
    return { type: 'COMMENT_BLOCK', value: '', range };
}

/** Source lines that open, close, nest, and share block comments. */
const arbitrary_source = fc.array(
    fc.constantFrom(
        '/* one line */',
        '/* opens',
        'closes */',
        '   */ gen x = 1',
        '/* a */ /* b */',
        '/* a */ gen x = 1 /* b */ /* opens',
        '/* outer /* inner */ still outer',
        'gen x = 1 /* tail */',
        '* star /* opens in a star comment',
        '// slash',
        '// sight: ignore',
        'gen x = 1',
        'display "/* not a comment */"',
        '    indented */',
        '',
        '   ',
        '\r'
    ),
    { maxLength: 25 }
).map((the_lines) => the_lines.join('\n'));

describe('block_comment_lines', () => {
    it('matches the every-line-against-every-comment rule on lexed source', () => {
        fc.assert(fc.property(arbitrary_source, (my_source) => {
            const tokens = new StataLexer().tokenize(my_source).tokens;
            expect([...block_comment_lines(my_source, tokens)]).toEqual(
                every_line_against_every_comment(my_source, tokens)
            );
        }), { numRuns: 1000 });
    });

    it('matches it for ranges that overlap, nest, or run past the end', () => {
        const arbitrary_position = fc.record({
            line: fc.integer({ min: 0, max: 8 }),
            character: fc.integer({ min: 0, max: 5 }),
        });
        const arbitrary_tokens = fc.array(
            fc.record({ start: arbitrary_position, end: arbitrary_position })
                .map(comment_token),
            { maxLength: 8 }
        );
        const arbitrary_text = fc.array(
            fc.constantFrom('', '  ', 'a', '  b', '    c', '\t'),
            { maxLength: 8 }
        ).map((the_lines) => the_lines.join('\n'));
        fc.assert(fc.property(
            arbitrary_text, arbitrary_tokens,
            (my_text, my_tokens) => {
                const the_lines = [...block_comment_lines(my_text, my_tokens)];
                expect(the_lines.sort((a, b) => a - b)).toEqual(
                    every_line_against_every_comment(my_text, my_tokens)
                );
            }
        ), { numRuns: 1000 });
    });

    it('finds nothing in an empty file', () => {
        expect(block_comment_lines('').size).toBe(0);
        expect(block_comment_lines('', []).size).toBe(0);
    });

    it('reads each comment a bounded number of times', () => {
        function reads_per_comment(count: number): number {
            let reads = 0;
            const the_tokens: Token[] = [];
            const the_text: string[] = [];
            for (let i = 0; i < count; i++) {
                the_text.push('/* a', '   b */', `gen x${i} = 1`);
                const start = { line: i * 3, character: 0 };
                const end = { line: i * 3 + 1, character: 7 };
                the_tokens.push(comment_token({
                    get start() { reads++; return start; },
                    get end() { reads++; return end; },
                }));
            }
            const the_lines = block_comment_lines(
                the_text.join('\n'), the_tokens
            );
            expect(the_lines.size).toBe(count * 2);
            return reads / count;
        }
        const small = reads_per_comment(200);
        const large = reads_per_comment(400);
        // A test of every line against every comment doubles this.
        expect(large).toBeLessThan(small * 1.1);
    });
});
