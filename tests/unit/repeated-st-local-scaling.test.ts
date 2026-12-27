/**
 * Setting one macro n times from Mata (`st_local("res", ...)` in each step
 * of a long file) re-sorted its definitions after every setter: O(n^2). The
 * definitions are now sorted once, after the last setter.
 */
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { SemanticAnalyzer } from '../../src/analyzer';
import { StataLexer } from '../../src/lexer';
import { StataParser } from '../../src/parser';

function analyze(source: string) {
    const tokens = new StataLexer().tokenize(source).tokens;
    const ast = new StataParser().parse(tokens).ast;
    return new SemanticAnalyzer().analyze(
        ast, 'file:///st-local.do', undefined, undefined, tokens
    );
}

/** Elements handed to `sort` while `run` runs. */
function count_elements_sorted(run: () => void): number {
    let elements = 0;
    const original = Array.prototype.sort;
    Array.prototype.sort = function (compare) {
        elements += this.length;
        return original.call(this, compare);
    };
    try {
        run();
    } finally {
        Array.prototype.sort = original;
    }
    return elements;
}

describe('a macro set repeatedly from Mata', () => {
    it('lists every definition in source order, first one as primary', () => {
        fc.assert(fc.property(
            fc.array(fc.constantFrom(
                'local a 1',
                'global a 1',
                'mata: st_local("a", "1")',
                'mata: st_local("a", "1"); st_local("a", "2")',
                'mata: st_global("a", "1")',
                'mata: st_local("b", "1")',
                'display 1',
                ''
            ), { maxLength: 20 }),
            (the_lines) => {
                const { symbols } = analyze(the_lines.join('\n'));
                for (const [my_symbols, my_pattern] of [
                    [symbols.localMacros, /local (?=a)|st_local\((?="a")/g],
                    [symbols.globalMacros, /global (?=a)|st_global\((?="a")/g],
                ] as const) {
                    const the_expected = the_lines.flatMap((my_text, line) =>
                        [...my_text.matchAll(my_pattern)].map((my_match) => ({
                            line,
                            // `local a` is placed at its statement
                            character: my_match[0].endsWith('(')
                                ? my_match.index + my_match[0].length
                                : 0,
                        }))
                    );
                    const my_symbol = my_symbols.get('a');
                    const the_starts = my_symbol === undefined ? [] : [
                        my_symbol.location.range.start,
                        ...(my_symbol.additional_definitions ?? [])
                            .map((my_other) => my_other.location.range.start),
                    ];
                    expect(the_starts).toEqual(the_expected);
                }
            }
        ), { numRuns: 1000 });
    });

    it('finds no macro in an empty file', () => {
        expect(analyze('').symbols.localMacros.size).toBe(0);
    });

    it('sorts each definition a bounded number of times', () => {
        function sorted_per_setter(count: number): number {
            const source = 'mata: st_local("res", "1")\n'.repeat(count);
            return count_elements_sorted(() => {
                const { symbols } = analyze(source);
                expect(symbols.localMacros.get('res')
                    ?.additional_definitions?.length).toBe(count - 1);
            }) / count;
        }
        const small = sorted_per_setter(200);
        const large = sorted_per_setter(400);
        // A sort after every setter doubles this.
        expect(large).toBeLessThan(small * 1.25);
    });
});
