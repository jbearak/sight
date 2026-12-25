/**
 * Every macro reference asks which program it sits in, and an undefined
 * local asks which programs define it. Both used to visit every program
 * each time, so n programs with n references cost O(n^2).
 *
 * The scaling checks count visits to the programs, not time.
 */
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import type { Range } from 'vscode-languageserver-textdocument';
import { SemanticAnalyzer } from '../../src/analyzer';
import { StataLexer } from '../../src/lexer';
import { StataParser } from '../../src/parser';
import { StataDiagnosticCode, type ScopeInfo } from '../../src/types';
import {
    compare_positions,
    find_enclosing_scope,
    position_within_range,
    program_body_start_line,
    type Position,
} from '../../src/utils/scope-position';

/** The old rule: visit every scope, keep the latest-starting match. */
function visit_every_scope(
    scopes: ScopeInfo[],
    position: Position,
    body_only: boolean
): ScopeInfo {
    let innermost: ScopeInfo | undefined;
    for (const my_scope of scopes) {
        if (my_scope.type !== 'program') continue;
        if (!position_within_range(position, my_scope.range)) continue;
        if (body_only &&
            (position.line < program_body_start_line(my_scope) ||
                position.line >= my_scope.range.end.line)) {
            continue;
        }
        if (innermost === undefined ||
            compare_positions(my_scope.range.start, innermost.range.start) > 0) {
            innermost = my_scope;
        }
    }
    return innermost ?? scopes[0];
}

function make_scope(
    range: Range,
    id: number,
    body_start_line?: number
): ScopeInfo {
    return {
        type: id === 0 ? 'dofile' : 'program',
        range,
        localMacros: new Map(),
        id,
        body_start_line,
    };
}

function analyze(source: string) {
    const tokens = new StataLexer().tokenize(source).tokens;
    const ast = new StataParser().parse(tokens).ast;
    return new SemanticAnalyzer().analyze(
        ast, 'file:///programs.do', undefined, undefined, tokens
    );
}

/** Programs, nested programs, and references in and out of them. */
const arbitrary_source = fc.array(
    fc.constantFrom(
        'program define p',
        'program define q',
        'program define r ///',
        '    , rclass',
        'program define q`a\'',
        'end',
        'end `a\'',
        '    local a 1',
        '    local b 2',
        'local a 3',
        '    display "`a\' `b\' $g"',
        'display "`b\'"',
        'mata: st_local("b", "1")',
        'foreach v in a b {',
        '}',
        '#delimit ;',
        '#delimit cr',
        ''
    ),
    { maxLength: 25 }
).map((the_lines) => the_lines.join('\n'));

describe('find_enclosing_scope', () => {
    const arbitrary_position = fc.record({
        line: fc.integer({ min: 0, max: 8 }),
        character: fc.integer({ min: 0, max: 3 }),
    });

    it('matches a visit to every scope, whatever the ranges', () => {
        // Ranges may nest, cross, touch, repeat, or be inverted.
        const arbitrary_scopes = fc.array(
            fc.record({
                start: arbitrary_position,
                end: arbitrary_position,
                body_start_line: fc.option(
                    fc.integer({ min: 0, max: 9 }), { nil: undefined }
                ),
            }),
            { minLength: 1, maxLength: 10 }
        ).map((the_ranges) => the_ranges.map(
            ({ start, end, body_start_line }, i) =>
                make_scope({ start, end }, i, body_start_line)
        ));
        fc.assert(fc.property(
            arbitrary_scopes, fc.array(arbitrary_position, { maxLength: 20 }),
            (my_scopes, the_positions) => {
                for (const my_position of the_positions) {
                    for (const body_only of [false, true]) {
                        expect(find_enclosing_scope(
                            my_scopes, my_position, { body_only }
                        ).id).toBe(visit_every_scope(
                            my_scopes, my_position, body_only
                        ).id);
                    }
                }
            }
        ), { numRuns: 2000 });
    });

    it('matches it at every position of parsed programs', () => {
        fc.assert(fc.property(arbitrary_source, (my_source) => {
            const { scopes } = analyze(my_source);
            my_source.split('\n').forEach((my_text, line) => {
                for (let c = 0; c <= my_text.length; c++) {
                    const position = { line, character: c };
                    for (const body_only of [false, true]) {
                        expect(find_enclosing_scope(
                            scopes, position, { body_only }
                        )).toBe(visit_every_scope(scopes, position, body_only));
                    }
                }
            });
        }), { numRuns: 300 });
    });

    it('sees a scope appended after an earlier lookup', () => {
        const range = (from: number, to: number): Range => ({
            start: { line: from, character: 0 },
            end: { line: to, character: 3 },
        });
        const scopes = [
            make_scope(range(0, 20), 0),
            make_scope(range(1, 9), 1),
        ];
        const position = { line: 4, character: 0 };
        expect(find_enclosing_scope(scopes, position).id).toBe(1);
        scopes.push(make_scope(range(3, 5), 2));
        expect(find_enclosing_scope(scopes, position).id).toBe(2);
    });

    it('returns the do-file scope of an empty file', () => {
        const { scopes } = analyze('');
        expect(find_enclosing_scope(scopes, { line: 0, character: 0 }))
            .toBe(scopes[0]);
    });

    it('visits a bounded number of scopes per lookup', () => {
        function reads_per_lookup(count: number): number {
            let reads = 0;
            const scopes = [make_scope({
                start: { line: 0, character: 0 },
                end: { line: count * 4, character: 0 },
            }, 0)];
            for (let i = 0; i < count; i++) {
                const range = {
                    start: { line: i * 4, character: 0 },
                    end: { line: i * 4 + 2, character: 3 },
                };
                scopes.push(Object.defineProperty(
                    make_scope(range, i + 1), 'range',
                    { get() { reads++; return range; } }
                ));
            }
            for (let i = 0; i < count; i++) {
                expect(find_enclosing_scope(
                    scopes, { line: i * 4 + 1, character: 0 }
                ).id).toBe(i + 1);
            }
            return reads / count;
        }
        const small = reads_per_lookup(200);
        const large = reads_per_lookup(400);
        // A visit to every program doubles this.
        expect(large).toBeLessThan(small * 1.25);
    });
});

describe('scope-isolated local diagnostics', () => {
    it('name the same programs as a visit to every scope', () => {
        fc.assert(fc.property(arbitrary_source, (my_source) => {
            const { scopes, diagnostics } = analyze(my_source);
            for (const my_diagnostic of diagnostics) {
                if (my_diagnostic.code !== StataDiagnosticCode.UNDEFINED_MACRO ||
                    my_diagnostic.reference_kind !== 'local') {
                    continue;
                }
                const start = my_diagnostic.range.start;
                const body = visit_every_scope(scopes, start, true);
                const around = visit_every_scope(scopes, start, false);
                const name = my_diagnostic.symbol_name!;
                const the_names = new Set<string>();
                const is_visible = [scopes[0], body].some(
                    (my_scope) => my_scope.localMacros.has(name)
                );
                for (const my_scope of is_visible ? [] : scopes) {
                    if (my_scope.type === 'program' &&
                        my_scope.program_name !== body.program_name &&
                        my_scope.program_name !== around.program_name &&
                        my_scope.localMacros.has(name)) {
                        the_names.add(my_scope.program_name!);
                    }
                }
                expect(my_diagnostic.scope_isolation?.defined_in_programs ?? [])
                    .toEqual([...the_names]);
            }
        }), { numRuns: 1000 });
    });

    it('visits each program a bounded number of times', () => {
        /** Reads of the program nodes, and local lookups, per program. */
        function visits_per_program(count: number) {
            const the_lines: string[] = [];
            for (let i = 0; i < count; i++) {
                the_lines.push(
                    `program define p${i}`,
                    `    local in${i} 3`,
                    'end',
                    `display "\`in${i}'"`
                );
            }
            const tokens = new StataLexer()
                .tokenize(the_lines.join('\n') + '\n').tokens;
            const ast = new StataParser().parse(tokens).ast;
            let node_reads = 0;
            for (const my_node of ast.nodes) {
                if (my_node.type !== 'program') continue;
                const range = my_node.range;
                Object.defineProperty(my_node, 'range', {
                    get() { node_reads++; return range; },
                });
            }
            let map_lookups = 0;
            const original_has = Map.prototype.has;
            Map.prototype.has = function (key) {
                map_lookups++;
                return original_has.call(this, key);
            };
            try {
                const { diagnostics } = new SemanticAnalyzer().analyze(
                    ast, 'file:///programs.do', undefined, undefined, tokens
                );
                expect(diagnostics.length).toBe(count);
            } finally {
                Map.prototype.has = original_has;
            }
            return {
                nodes: node_reads / count,
                lookups: map_lookups / count,
            };
        }
        const small = visits_per_program(100);
        const large = visits_per_program(200);
        // A visit to every program doubles these.
        expect(large.nodes).toBeLessThan(small.nodes * 1.25);
        expect(large.lookups).toBeLessThan(small.lookups * 1.25);
    });
});
