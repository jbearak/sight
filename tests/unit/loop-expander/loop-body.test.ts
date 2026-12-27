import { describe, it, expect } from 'bun:test';
import { SemanticAnalyzer } from '../../../src/analyzer';
import { StataLexer } from '../../../src/lexer';
import { StataParser } from '../../../src/parser';

const URI = 'file:///t.do';

function parse(source: string) {
    const { tokens } = new StataLexer().tokenize(source);
    return { tokens, ast: new StataParser().parse(tokens).ast };
}

function analyze(source: string) {
    const { tokens, ast } = parse(source);
    return new SemanticAnalyzer().analyze(ast, URI, undefined, undefined, tokens);
}

/** Names of the locals the loop expander defined, in order. */
function expanded_locals(source: string): string[] {
    return [...analyze(source).symbols.localMacros.values()]
        .filter((my_macro) => my_macro.is_expanded)
        .map((my_macro) => my_macro.name);
}

// Programs that set their caller's `h`: by name, by argument, by option.
const SETTERS = `program define sets_h
    c_local h 1
end
program define sets_arg
    args name
    c_local \`name' 1
end
program define sets_option
    syntax, [LOCAL(name)]
    c_local \`local' 1
end
`;

// Every kind of statement the analyzer records as writing the local `h`.
const WRITES_H: Record<string, string> = {
    'a literal local': 'local h bar',
    'an expression local': 'local h = 1 + 1',
    'an increment': 'local ++h',
    'a constructed local': "foreach z in h {\n        local `z' 1\n    }",
    tempvar: 'tempvar h',
    tempname: 'tempname h',
    tempfile: 'tempfile h',
    marksample: 'marksample h',
    args: 'args h',
    unab: 'unab h : *',
    'gettoken, first name': 'gettoken h rest : list',
    'gettoken, second name': 'gettoken first h : list',
    'file read': 'file read fh h',
    'a local() option': 'levelsof v, local(h)',
    'inline Mata': 'mata: st_local("h", "1")',
    'a Mata block': 'mata:\n    st_local("h", "1")\n    end',
    'c_local in a called program': 'sets_h',
    'c_local of a call argument': 'sets_arg h',
    "a user program's local() option": 'sets_option, local(h)',
};

describe('a loop body that writes a macro its constructed names use', () => {
    for (const [my_kind, my_write] of Object.entries(WRITES_H)) {
        it(`uses the pre-loop value before ${my_kind}, and none after it`, () => {
            const source = (the_body: string[]) =>
                `${SETTERS}local h foo\nforeach i in a b {\n`
                + the_body.map((my_line) => `    ${my_line}\n`).join('')
                + '}\n';
            const before = expanded_locals(source(["local x_`i'_`h' 1", my_write]));
            expect(before).toContain('x_a_foo');
            expect(before).toContain('x_b_foo');

            const after = expanded_locals(source([my_write, "local x_`i'_`h' 1"]));
            expect(after.filter((my_name) => my_name.startsWith('x_'))).toEqual([]);
        });
    }

    for (const [my_place, my_open, my_close] of [
        ['directly', '', ''],
        ['inside a block', 'quietly {', '}'],
        ['inside a nested loop', 'foreach z in q {', '}'],
    ]) {
        it(`counts a program that the body itself defines ${my_place}`, () => {
            expect(expanded_locals([
                'local h foo',
                'foreach i in a b {',
                my_open,
                '    program define sets_h',
                '        c_local h 1',
                '    end',
                my_close,
                '    sets_h',
                "    local x_`i'_`h' 1",
                '}',
                '',
            ].join('\n'))).toEqual([]);
        });
    }

    it('uses the pre-loop value when the body defines a program', () => {
        expect(expanded_locals([
            'local h foo',
            'foreach i in a b {',
            '    program define other',
            '    end',
            "    local x_`i'_`h' 1",
            '    local h bar',
            '}',
            '',
        ].join('\n'))).toEqual(['x_a_foo', 'x_b_foo']);
    });

    it('defines nothing after a name that uses the rewritten macro', () => {
        // `` y_`h' `` could be any name, `i` included.
        expect(expanded_locals([
            'local h foo',
            'foreach i in a b {',
            "    local w_`i' 1",
            '    levelsof v, local(h)',
            "    local y_`h' 1",
            "    local z_`i' 1",
            '}',
            '',
        ].join('\n'))).toEqual(['w_a', 'w_b']);
    });

    it('uses a helper set earlier in the same dynamic outer loop', () => {
        expect(expanded_locals([
            'foreach v of varlist q* {',
            '    local h foo',
            '    foreach i in a b {',
            "        local x_`i'_`h' 1",
            '    }',
            '}',
            '',
        ].join('\n'))).toEqual(['x_a_foo', 'x_b_foo']);
    });
});

/**
 * How many macro entries `run` reads by iterating over a `Map`, which is
 * what copying a macro map takes. Lookups by name are not counted.
 */
function count_iterated_macros(run: () => void): number {
    let entries = 0;
    const is_macro = (value: unknown): boolean =>
        typeof value === 'object' && value !== null
        && 'containingScope' in value && 'sourceUri' in value;
    const prototype = Map.prototype;
    const original = {
        entries: prototype.entries,
        values: prototype.values,
        forEach: prototype.forEach,
        iterator: prototype[Symbol.iterator],
    };
    prototype.entries = prototype[Symbol.iterator] = function* (this: Map<unknown, unknown>) {
        for (const my_entry of { [Symbol.iterator]: () => original.entries.call(this) }) {
            if (is_macro(my_entry[1])) entries++;
            yield my_entry;
        }
    } as typeof prototype.entries;
    prototype.values = function* (this: Map<unknown, unknown>) {
        for (const my_value of { [Symbol.iterator]: () => original.values.call(this) }) {
            if (is_macro(my_value)) entries++;
            yield my_value;
        }
    } as typeof prototype.values;
    prototype.forEach = function (this: Map<unknown, unknown>, callback, this_argument) {
        original.forEach.call(this, (my_value, my_key, my_map) => {
            if (is_macro(my_value)) entries++;
            callback.call(this_argument, my_value, my_key, my_map);
        });
    };
    try {
        run();
    } finally {
        prototype.entries = original.entries;
        prototype.values = original.values;
        prototype.forEach = original.forEach;
        prototype[Symbol.iterator] = original.iterator;
    }
    return entries;
}

describe('macros copied while analyzing loops', () => {
    it('does not grow with the number of loops times the number of macros', () => {
        for (const my_loop_count of [25, 50, 100]) {
            const source = Array.from({ length: my_loop_count }, (_, i) => [
                `local ctl${i} age sex`,
                `global out${i} tab${i}`,
                'foreach v in low mid high {',
                `    local b_\`v'_${i} 1`,
                '}',
                '',
            ].join('\n')).join('');
            const { tokens, ast } = parse(source);
            const analyzer = new SemanticAnalyzer();
            let macro_count = 0;
            const entries = count_iterated_macros(() => {
                const { symbols } =
                    analyzer.analyze(ast, URI, undefined, undefined, tokens);
                macro_count = symbols.localMacros.size + symbols.globalMacros.size;
            });
            // 5 macros per loop, plus the iterator.
            expect(macro_count).toBe(5 * my_loop_count + 1);
            expect(entries).toBeLessThanOrEqual(macro_count);
        }
    });

    it('would see a copy of the maps', () => {
        const the_macros = analyze('local a 1\nlocal b 1\n').symbols.localMacros;
        expect(count_iterated_macros(() => { new Map(the_macros); })).toBe(2);
        expect(count_iterated_macros(() => { [...the_macros]; })).toBe(2);
        expect(count_iterated_macros(() => { the_macros.forEach(() => {}); })).toBe(2);
        expect(count_iterated_macros(() => { the_macros.get('a'); })).toBe(0);
    });
});
