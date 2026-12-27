/**
 * The analyzer expands a loop's constructed macro names before it walks the
 * loop body. It used to copy every macro before the walk and expand against
 * the copy afterwards, and still does when the body defines a program.
 * Random programs that write macros in every way the analyzer knows, inside
 * and around nested loops, must give the same result either way.
 */
import { describe, it, expect } from 'bun:test';
import * as fc from 'fast-check';
import { AnalysisResult, SemanticAnalyzer } from '../../src/analyzer';
import { StataLexer } from '../../src/lexer';
import { StataParser } from '../../src/parser';

/** An analyzer that copies the macros before every loop, as it used to. */
function create_snapshot_analyzer(): SemanticAnalyzer {
    const analyzer = new SemanticAnalyzer();
    const internals = analyzer as unknown as { defines_program: () => boolean };
    if (typeof internals.defines_program !== 'function') {
        throw new Error('SemanticAnalyzer.defines_program no longer selects the snapshot');
    }
    internals.defines_program = () => true;
    return analyzer;
}

function analyze_with(analyzer: SemanticAnalyzer, source: string): AnalysisResult {
    const { tokens } = new StataLexer().tokenize(source);
    const { ast } = new StataParser().parse(tokens);
    return analyzer.analyze(
        ast,
        'file:///test.do',
        undefined,
        { undefined_variable_enabled: true },
        tokens
    );
}

/** Every field of the result as text, with maps in insertion order. */
function full_state(result: AnalysisResult): string {
    return JSON.stringify(result, (_key, value) => {
        if (value instanceof Map) return { map: [...value] };
        if (value instanceof Set) return { set: [...value] };
        return value;
    }, 1);
}

// A few names used for everything, so iterators, helpers, iteration values
// and constructed names collide often.
const name = fc.constantFrom('h', 'k', 'i', 'j', 'a', 'b', 'x_a', 'x_h');
const iterator = fc.constantFrom('i', 'j', 'h', 'a');
const macro_ref = fc.oneof(
    { weight: 4, arbitrary: iterator.map((n) => `\`${n}'`) },
    { weight: 2, arbitrary: name.map((n) => `\`${n}'`) },
    { weight: 1, arbitrary: name.map((n) => `\${${n}}`) }
);
const value = fc.oneof(
    { weight: 4, arbitrary: name },
    { weight: 2, arbitrary: fc.constantFrom('a b', '"h k"', '= "a b"', '= 1 + 1', '') },
    { weight: 2, arbitrary: macro_ref },
    { weight: 1, arbitrary: fc.constantFrom(': word 1 of a b', ': list h | k') }
);
const constructed_name = fc.oneof(
    { weight: 3, arbitrary: macro_ref.map((r) => `x_${r}`) },
    { weight: 1, arbitrary: macro_ref },
    { weight: 2, arbitrary: fc.tuple(macro_ref, macro_ref).map(([r, s]) => `x_${r}_${s}`) }
);
const keyword = fc.constantFrom('local', 'local', 'global');

// One line per kind of macro write, plus the reads.
const plain_statement = fc.oneof(
    { weight: 8, arbitrary: fc.tuple(keyword, constructed_name, value).map(([w, n, v]) => `${w} ${n} ${v}`) },
    { weight: 5, arbitrary: fc.tuple(keyword, name, value).map(([w, n, v]) => `${w} ${n} ${v}`) },
    { weight: 1, arbitrary: fc.tuple(keyword, name).map(([w, n]) => `${w} ++${n}`) },
    { weight: 1, arbitrary: fc.tuple(keyword, constructed_name).map(([w, n]) => `${w} ++${n}`) },
    { weight: 1, arbitrary: fc.tuple(fc.constantFrom('tempvar', 'tempname', 'tempfile'), name, name).map(([c, n, m]) => `${c} ${n} ${m}`) },
    { weight: 1, arbitrary: name.map((n) => `marksample ${n}`) },
    { weight: 1, arbitrary: name.map((n) => `args ${n}`) },
    { weight: 1, arbitrary: name.map((n) => `unab ${n} : *`) },
    { weight: 1, arbitrary: fc.tuple(name, name).map(([n, m]) => `gettoken ${n} ${m} : k`) },
    { weight: 1, arbitrary: name.map((n) => `file read fh ${n}`) },
    { weight: 1, arbitrary: name.map((n) => `tokenize \`${n}'`) },
    { weight: 1, arbitrary: name.map((n) => `syntax varlist [if] [, ${n.toUpperCase()}(string) K]`) },
    { weight: 1, arbitrary: name.map((n) => `levelsof v, local(${n})`) },
    { weight: 1, arbitrary: iterator.map((n) => `levelsof v, local(\`${n}')`) },
    { weight: 1, arbitrary: name.map((n) => `mata: st_local("${n}", "1")`) },
    { weight: 1, arbitrary: name.map((n) => `mata: st_global("${n}", "1")`) },
    { weight: 1, arbitrary: fc.constant('mata: st_local(n, "1")') },
    { weight: 1, arbitrary: name.map((n) => `macro drop ${n}`) },
    { weight: 1, arbitrary: fc.constant('macro drop _all') },
    // Calls to the programs below: `c_local`, `c_local` of an argument, and
    // `local()`/`global()` options.
    { weight: 2, arbitrary: fc.constantFrom('sets_h', 'sets_k') },
    { weight: 1, arbitrary: name.map((n) => `sets_arg ${n}`) },
    { weight: 1, arbitrary: name.map((n) => `sets_option, local(${n})`) },
    { weight: 1, arbitrary: name.map((n) => `sets_option, global(${n})`) },
    { weight: 1, arbitrary: fc.constantFrom('sets_h', 'sets_arg').map((p) => `program drop ${p}`) },
    { weight: 1, arbitrary: fc.tuple(fc.constantFrom('local', 'global'), name).map(([t, n]) => `// sight: ${t} ${n}`) },
    { weight: 4, arbitrary: fc.oneof(name, constructed_name).map((n) => `display "\`${n}'" "\${${n}}"`) },
    { weight: 2, arbitrary: fc.constantFrom('x_a_h', 'x_b', 'x_k').map((n) => `display "\`${n}'" "\${${n}}"`) }
);

const loop_header = fc.oneof(
    { weight: 5, arbitrary: fc.tuple(iterator, fc.constantFrom('a b', 'h k', 'a', '"a b" k')).map(([i, l]) => `foreach ${i} in ${l} {`) },
    { weight: 2, arbitrary: fc.tuple(iterator, name).map(([i, n]) => `foreach ${i} of local ${n} {`) },
    { weight: 1, arbitrary: fc.tuple(iterator, name).map(([i, n]) => `foreach ${i} of global ${n} {`) },
    { weight: 1, arbitrary: fc.tuple(iterator, name).map(([i, n]) => `foreach ${i} in \`${n}' b {`) },
    { weight: 2, arbitrary: fc.tuple(iterator, fc.constantFrom('1/2', '2/1')).map(([i, r]) => `forvalues ${i} = ${r} {`) },
    { weight: 1, arbitrary: iterator.map((i) => `foreach ${i} of varlist v* {`) }
);
const other_header = fc.constantFrom(
    'if v {', 'while v {', 'quietly {', 'capture {', 'frame f {'
);

const indent = (the_lines: string[]) => the_lines.map((l) => `    ${l}`);
const PROGRAMS: Record<string, string[]> = {
    sets_h: ['c_local h 1'],
    sets_k: ['foreach i in a b {', "    local x_`i' 1", '}', 'c_local k 1'],
    sets_arg: ['args name', "c_local `name' 1"],
    sets_option: ['syntax, [LOCAL(name) GLOBAL(name)]', "c_local `local' 1", "global `global' 1"],
};
const program = (p: string) => [`program define ${p}`, ...indent(PROGRAMS[p]), 'end'];

const { block } = fc.letrec<{ block: string[]; statement: string[] }>((tie) => ({
    statement: fc.oneof(
        { maxDepth: 4, depthSize: 'small' },
        { weight: 10, arbitrary: plain_statement.map((l) => [l]) },
        { weight: 5, arbitrary: fc.tuple(loop_header, tie('block')).map(([h, b]) => [h, ...indent(b), '}']) },
        { weight: 1, arbitrary: fc.tuple(other_header, tie('block')).map(([h, b]) => [h, ...indent(b), '}']) },
        { weight: 1, arbitrary: tie('block').map((b) => ['program define own', ...indent(b), 'end']) },
        { weight: 1, arbitrary: fc.constantFrom(...Object.keys(PROGRAMS)).map(program) },
        { weight: 1, arbitrary: name.map((n) => ['mata:', `st_local("${n}", "1")`, 'end']) }
    ),
    block: fc.array(tie('statement'), { minLength: 1, maxLength: 6 }).map((s) => s.flat()),
}));

const source = fc.tuple(fc.subarray(Object.keys(PROGRAMS)), block, block, block)
    .map(([the_programs, ...the_blocks]) =>
        [...the_programs.flatMap(program), ...the_blocks.flat()].join('\n') + '\n');

describe('loop macro expansion before the body walk', () => {
    it('gives the same analysis as copying every macro before each loop', () => {
        const snapshot_analyzer = create_snapshot_analyzer();
        const analyzer = new SemanticAnalyzer();
        let with_expansion = 0;
        fc.assert(
            fc.property(source, (text) => {
                const actual = analyze_with(analyzer, text);
                const expected = analyze_with(snapshot_analyzer, text);
                expect(full_state(actual)).toBe(full_state(expected));
                if (full_state(actual).includes('"is_expanded": true')) {
                    with_expansion++;
                }
            }),
            { numRuns: 1000 }
        );
        // The programs must exercise expansion, not only skip it.
        expect(with_expansion).toBeGreaterThan(100);
    }, 60_000);
});
