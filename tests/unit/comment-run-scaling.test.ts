/**
 * Comments before a statement wait in a list until the statement is parsed.
 * Each comment line used to copy that list, so a run of n comment lines cost
 * O(n^2): a second for 32,000 lines.
 */
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { StataLexer } from '../../src/lexer';
import { StataParser } from '../../src/parser';
import type { StataNode, Token, TriviaNode } from '../../src/types';

function parse(source: string) {
    const tokens = new StataLexer().tokenize(source).tokens;
    return { tokens, ast: new StataParser().parse(tokens).ast };
}

/** Elements read by spreading or iterating any array while `run` runs. */
function count_elements_iterated(run: () => void): number {
    let elements = 0;
    const original = Array.prototype[Symbol.iterator];
    Array.prototype[Symbol.iterator] = function* (this: unknown[]) {
        for (let i = 0; i < this.length; i++) {
            elements++;
            yield this[i];
        }
    } as typeof original;
    try {
        run();
    } finally {
        Array.prototype[Symbol.iterator] = original;
    }
    return elements;
}

function comment_values(tokens: Token[]): string[] {
    return tokens
        .filter((my_token) =>
            my_token.type === 'COMMENT_LINE' || my_token.type === 'COMMENT_BLOCK')
        .map((my_token) => my_token.value);
}

/** Every comment the top-level nodes and the AST hold, in order. */
function held_comments(nodes: StataNode[], tail: TriviaNode[] = []): string[] {
    return [
        ...nodes.flatMap((my_node) => [
            ...('leadingTrivia' in my_node ? my_node.leadingTrivia ?? [] : []),
            ...('trailingTrivia' in my_node ? my_node.trailingTrivia ?? [] : []),
        ]),
        ...tail,
    ].map((my_trivia) => (my_trivia as { content: string }).content);
}

describe('runs of comment lines', () => {
    it('keeps every comment once, in source order', () => {
        const arbitrary_line = fc.constantFrom(
            '// slash', '* star', '/* block */', '/* a */ /* b */',
            '/* two\nlines */', '', '   ', 'display 1', 'gen x = 1 // tail'
        );
        fc.assert(fc.property(
            fc.array(arbitrary_line, { maxLength: 25 }),
            (the_lines) => {
                const { tokens, ast } = parse(the_lines.join('\n'));
                expect(held_comments(ast.nodes, ast.trailingTrivia))
                    .toEqual(comment_values(tokens));
            }
        ), { numRuns: 500 });
    });

    it('gives each statement its own list', () => {
        const { ast } = parse('// one\ndisplay 1\n// two\ndisplay 2\n// three\n');
        expect(held_comments([ast.nodes[0]])).toEqual(['// one']);
        expect(held_comments([ast.nodes[1]])).toEqual(['// two', '// three']);
    });

    it('holds nothing for an empty file', () => {
        const { ast } = parse('');
        expect(ast.nodes).toEqual([]);
        expect(ast.trailingTrivia).toBeUndefined();
    });

    it('copies each comment a bounded number of times', () => {
        function elements_per_line(count: number): number {
            const tokens = new StataLexer()
                .tokenize('// note\n'.repeat(count) + 'display 1\n').tokens;
            return count_elements_iterated(() => {
                new StataParser().parse(tokens);
            }) / count;
        }
        const small = elements_per_line(200);
        const large = elements_per_line(400);
        // A copy of the pending list per line doubles this.
        expect(large).toBeLessThan(small * 1.25);
    });
});
