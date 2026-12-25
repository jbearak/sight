/**
 * For each diagnostic, the provider asked whether it is in a Mata or Python
 * block, whether another file defines the variable, and whether a called
 * program set the macro. Each question scanned a whole list (every block,
 * every variable, every earlier line), so n diagnostics cost O(n^2).
 *
 * The scaling checks count visits to those lists, not time.
 */
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import type { Position } from 'vscode-languageserver';
import { create_empty_symbol_table } from '../../src/analyzer';
import { ContextRange, LanguageContext } from '../../src/context-tracker/types';
import type { DocumentState } from '../../src/document-store';
import {
    CLocalCalls,
    EmbeddedRanges,
    ExternalVariables,
} from '../../src/providers/diagnostic-lookups';
import { DiagnosticsProvider } from '../../src/providers/diagnostics';
import { ScopeResolver } from '../../src/scope-resolver';
import { DEFAULT_SETTINGS } from '../../src/server-handlers';
import {
    StataDiagnosticCode,
    type ProgramSymbol,
    type SymbolTable,
    type VariableSymbol,
} from '../../src/types';
import { get_line_count, get_line_text } from '../../src/utils/line-utils';
import { create_real_document_state } from '../test-context-helper';

const ORIGIN = { line: 0, character: 0 };

// ── The old rules ───────────────────────────────────────────

function in_some_embedded_range(
    position: Position,
    context_ranges: ContextRange[]
): boolean {
    return context_ranges.some(({ context, range: { start, end } }) =>
        context !== LanguageContext.STATA &&
        (position.line > start.line ||
            (position.line === start.line &&
                position.character >= start.character)) &&
        (position.line < end.line ||
            (position.line === end.line &&
                position.character <= end.character))
    );
}

function some_external_name_starts_with(
    variables: Map<string, VariableSymbol>,
    name: string,
    uri: string
): boolean {
    return [...variables].some(([my_name, my_symbol]) =>
        my_name.startsWith(name) &&
        !!my_symbol.sourceUri && my_symbol.sourceUri !== uri
    );
}

function line_calls(line: string, program_name: string): boolean {
    return line === program_name ||
        (line.startsWith(program_name) &&
            [' ', '\t', ','].includes(line[program_name.length]));
}

function some_earlier_line_calls_a_setter(
    programs: Map<string, ProgramSymbol>,
    content: string,
    macro_name: string,
    before_line: number
): boolean {
    const the_prefixes = [
        'quietly ', 'qui ', 'capture ', 'cap ', 'noisily ', 'noi ',
        'nobreak ', 'break ',
    ];
    for (const [my_name, my_program] of programs) {
        if (!my_program.c_locals?.includes(macro_name)) continue;
        for (let i = 0; i < before_line && i < get_line_count({ content }); i++) {
            const text = get_line_text({ content }, i).trim();
            if (text === '' || text.startsWith('*') || text.startsWith('//')) {
                continue;
            }
            if (line_calls(text, my_name)) return true;
            for (const my_prefix of the_prefixes) {
                if (text.startsWith(my_prefix) &&
                    line_calls(text.slice(my_prefix.length).trim(), my_name)) {
                    return true;
                }
            }
        }
    }
    return false;
}

// ── Builders ────────────────────────────────────────────────

function variable(name: string, uri: string): VariableSymbol {
    return {
        name,
        location: { uri, range: { start: ORIGIN, end: ORIGIN } },
        sourceUri: uri,
        source: 'gen',
    };
}

function setter_program(name: string, c_locals?: string[]): ProgramSymbol {
    return {
        name,
        location: { uri: 'file:///other.do', range: { start: ORIGIN, end: ORIGIN } },
        sourceUri: 'file:///other.do',
        c_locals,
    };
}

function context_range(
    context: LanguageContext, start: Position, end: Position
): ContextRange {
    return {
        context,
        range: { start, end },
        start_delimiter: { command: '', range: { start, end: start } },
        is_single_line: false,
    };
}

/** Diagnostics of `document`, given what other files define. */
async function diagnose(
    document: DocumentState,
    symbols: SymbolTable,
    undefinedVariable: 'warning' | 'off'
) {
    const resolver = new ScopeResolver();
    resolver.resolve = async () => ({
        chain: [],
        symbols,
        out_of_scope_symbols: [],
        diagnostics: [],
        has_directives: false,
        has_auto_parents: false,
        is_standalone: false,
        scan_complete_at_resolve_time: true,
    });
    const config = structuredClone(DEFAULT_SETTINGS);
    config.diagnostics.severity.undefinedMacro = 'warning';
    config.diagnostics.severity.undefinedVariable = undefinedVariable;
    return new DiagnosticsProvider({ sendDiagnostics() {} })
        .get_diagnostics(document, config, undefined, resolver);
}

/** A document with one undefined variable per line. */
function undefined_variable_document(count: number): DocumentState {
    const document = create_real_document_state('summarize x\n'.repeat(count));
    document.diagnostics = Array.from({ length: count }, (_, line) => ({
        range: {
            start: { line, character: 10 }, end: { line, character: 11 },
        },
        message: 'undefined',
        code: StataDiagnosticCode.UNDEFINED_VARIABLE,
        data: { symbol_name: `nope${line}`, reference_kind: 'variable' },
    }));
    return document;
}

/** Counts lookups and entries visited. */
class CountedVariables extends Map<string, VariableSymbol> {
    lookups = 0;
    entries_visited = 0;
    override get(name: string) {
        this.lookups++;
        return super.get(name);
    }
    override *[Symbol.iterator]() {
        for (const my_entry of super[Symbol.iterator]()) {
            this.entries_visited++;
            yield my_entry;
        }
    }
}

function other_file_variables(count: number): CountedVariables {
    const the_variables = new CountedVariables();
    for (let i = 0; i < count; i++) {
        the_variables.set(`v${i}`, variable(`v${i}`, 'file:///other.do'));
    }
    return the_variables;
}

// ── Tests ───────────────────────────────────────────────────

describe('EmbeddedRanges', () => {
    it('matches a test of every range, whatever the ranges', () => {
        const arbitrary_position = fc.record({
            line: fc.integer({ min: 0, max: 6 }),
            character: fc.integer({ min: 0, max: 3 }),
        });
        const arbitrary_ranges = fc.array(fc.tuple(
            fc.constantFrom(
                LanguageContext.STATA, LanguageContext.MATA, LanguageContext.PYTHON
            ),
            arbitrary_position, arbitrary_position
        ).map(([context, start, end]) => context_range(context, start, end)),
        { maxLength: 8 });
        fc.assert(fc.property(arbitrary_ranges, (the_ranges) => {
            const embedded = new EmbeddedRanges(the_ranges);
            for (let line = 0; line < 8; line++) {
                for (let character = 0; character < 5; character++) {
                    const position = { line, character };
                    expect(embedded.contains(position)).toBe(
                        in_some_embedded_range(position, the_ranges)
                    );
                }
            }
        }), { numRuns: 500 });
    });
});

describe('ExternalVariables', () => {
    it('matches a prefix test of every variable', () => {
        const arbitrary_name = fc.string({
            unit: fc.constantFrom('a', 'b', 'B', '_', '1', '~', 'é'),
            maxLength: 4,
        });
        fc.assert(fc.property(
            fc.array(fc.tuple(
                arbitrary_name, fc.constantFrom('file:///a.do', 'file:///b.do', '')
            ), { maxLength: 12 }),
            fc.array(arbitrary_name, { maxLength: 12 }),
            (the_entries, the_queries) => {
                const the_variables = new Map(the_entries.map(
                    ([my_name, my_uri]) => [my_name, variable(my_name, my_uri)]
                ));
                const external = new ExternalVariables('file:///a.do');
                for (const my_name of the_queries) {
                    expect(external.has(the_variables, my_name)).toBe(
                        some_external_name_starts_with(
                            the_variables, my_name, 'file:///a.do')
                    );
                }
            }
        ), { numRuns: 1000 });
    });
});

describe('CLocalCalls', () => {
    it('matches a scan of the earlier lines for each program', () => {
        // Names from macros may hold spaces or commas; '' is degenerate.
        const the_names = ['p', 'pp', 'P', 'quietly', '`a b\'', '`a,b\'', ''];
        const arbitrary_line = fc.constantFrom(
            ...the_names, 'p, detail', 'p\tx', 'p x', 'ppp', 'pp_x', 'p(1)',
            'quietly p', 'qui   pp x', 'capture quietly p', 'cap P', '  p',
            'Quietly p', 'quietly ,x', ', x', '`a b\' x', 'noi `a,b\', y',
            '* p', '// p', '/* p */', 'p\r', 'display 1', ''
        );
        fc.assert(fc.property(
            fc.array(fc.tuple(
                fc.constantFrom(...the_names),
                fc.option(fc.array(fc.constantFrom('m', 'n'), { maxLength: 3 }),
                    { nil: undefined })
            ), { maxLength: 6 }),
            fc.array(arbitrary_line, { maxLength: 12 }),
            fc.array(fc.tuple(
                fc.constantFrom('m', 'n', 'other'),
                fc.integer({ min: 0, max: 15 })
            ), { maxLength: 12 }),
            (the_programs, the_lines, the_queries) => {
                const programs = new Map(the_programs.map(
                    ([my_name, my_locals]) =>
                        [my_name, setter_program(my_name, my_locals)]
                ));
                const content = the_lines.join('\n');
                const calls = new CLocalCalls(programs, { content });
                // Out of order: an answer must not depend on earlier ones.
                for (const [my_macro, my_line] of the_queries) {
                    expect(calls.sets_before(my_macro, my_line)).toBe(
                        some_earlier_line_calls_a_setter(
                            programs, content, my_macro, my_line)
                    );
                }
            }
        ), { numRuns: 2000 });
    });
});

describe('diagnostics provider lookups', () => {
    it('visits each embedded range a bounded number of times', async () => {
        async function reads_per_range(count: number): Promise<number> {
            const document = undefined_variable_document(count);
            let reads = 0;
            const the_ranges = Array.from({ length: count }, (_, i) => {
                const position = { line: count + i, character: 0 };
                const my_range = context_range(
                    LanguageContext.MATA, position, position);
                const range = my_range.range;
                return Object.defineProperty(my_range, 'range', {
                    get() { reads++; return range; },
                });
            });
            document.context_tracker.get_all_context_ranges = () => the_ranges;
            const the_diagnostics = await diagnose(
                document, create_empty_symbol_table(), 'warning');
            expect(the_diagnostics.length).toBe(count);
            return reads / count;
        }
        const small = await reads_per_range(100);
        // A scan per diagnostic doubles this.
        expect(await reads_per_range(200)).toBeLessThan(small * 1.25);
    });

    it('visits each variable of other files a bounded number of times', async () => {
        async function visits_per_variable(count: number): Promise<number> {
            const symbols = create_empty_symbol_table();
            const the_variables = other_file_variables(count);
            symbols.variables = the_variables;
            const the_diagnostics = await diagnose(
                undefined_variable_document(count), symbols, 'warning');
            expect(the_diagnostics.length).toBe(count);
            return the_variables.entries_visited / count;
        }
        const small = await visits_per_variable(100);
        expect(await visits_per_variable(200)).toBeLessThan(small * 1.25);
    });

    it('looks up no variable when undefinedVariable is off', async () => {
        const symbols = create_empty_symbol_table();
        const the_variables = other_file_variables(10);
        symbols.variables = the_variables;
        const the_diagnostics = await diagnose(
            undefined_variable_document(10), symbols, 'off');
        expect(the_diagnostics).toEqual([]);
        expect(the_variables.lookups + the_variables.entries_visited).toBe(0);
    });

    it('reads each line a bounded number of times for c_local calls', async () => {
        async function reads_per_line(count: number): Promise<number> {
            const document = create_real_document_state(
                'display "`out\'"\n'.repeat(count) + 'setter\n');
            const line_offsets = document.line_offsets;
            let reads = 0;
            Object.defineProperty(document, 'line_offsets', {
                get() { reads++; return line_offsets; },
            });
            const symbols = create_empty_symbol_table();
            symbols.programs.set('setter', setter_program('setter', ['out']));
            const the_diagnostics = await diagnose(document, symbols, 'off');
            expect(the_diagnostics.length).toBe(count);
            return reads / count;
        }
        const small = await reads_per_line(100);
        expect(await reads_per_line(200)).toBeLessThan(small * 1.25);
    });

    it('reports nothing for an empty file', async () => {
        expect(await diagnose(
            create_real_document_state(''), create_empty_symbol_table(), 'warning'
        )).toEqual([]);
    });
});
