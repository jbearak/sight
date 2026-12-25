/**
 * The workspace index keeps each file's tokens packed as offsets into
 * its source (src/utils/packed-tokens.ts). That is only right while
 * every token value is exactly the source text its range covers, so
 * these properties run the real lexer over sources made to reach every
 * way it builds a value.
 */

import { describe, it, expect } from 'bun:test';
import * as fc from 'fast-check';
import { StataLexer } from '../../src/lexer';
import { ReferencesProvider } from '../../src/providers/references';
import type { ReferenceSearchContext } from '../../src/providers/references';
import { analyze_source } from '../../src/source-analysis';
import type { Token, TokenType } from '../../src/types';
import { PackedTokens, TOKEN_TYPES } from '../../src/utils/packed-tokens';
import {
    arbitrary_document_with_continuations,
    arbitrary_document_with_delimit_switches,
    arbitrary_stata_document,
} from './generators';

const NUM_RUNS = 500;

/** Pieces that steer the lexer into its less common paths. */
const FRAGMENTS = [
    // Line ends, blanks and joins
    '\n', '\n', '\n', '\r\n', '\r', ' ', ' ', '\t', '\0', '\ufeff',
    ' ///\n', ' /// note\r\n', '///', '////', '//', ' // note', '/*', '*/',
    '/* a\nb */', '/* a /* b */ c */', '* star ', '* star /* a\nb */ c',
    // Delimiters
    '#delimit ;\n', '#delimit cr\n', '#d ; // c\n', '#d ; * c \n', ';', ';\n',
    // Strings, closed or not
    '"', '"a b"', '"a""b"', '`"', '"\'', '`"a "b" c"\'', '`"`x\'"\'',
    // Macros, closed or not
    '`', "'", "`x'", "`x`i''", "`=1+1'", '$', '$x', '${x}', '${x`i\'}',
    '${', '${x{y}}', '"$x `x\' z"',
    // Embedded code
    'mata:\n', 'mata: x = 5\n', 'mata\n', 'mata {\n', 'end\n', 'end foo\n',
    'python:\n', 'python: x = 1\n', 'python {\n', '}\n', 'mata :', 'python;',
    // `input` data
    'input x y\n', '1 2\n', 'end /* a */ b\n', 'input str5 city\n', '"Paris"\n',
    // Programs, names, numbers and operators
    'program define p\n', 'program ', 'gen x = y', 'i.x', 'ib3.x', '.a', '.A',
    '.ab', '1.5e-3', '1e', '==', '!=', '~=', '++', '{', '}', '(', ')', '[', ']',
    ',', ':', '#', 'x', 'y', 'café', 'π', 'e\u0301', '\u{1F600}', '\ud800',
    '\u2028', '\u00a0',
];

const fragment_source = fc
    .array(fc.constantFrom(...FRAGMENTS), { maxLength: 40 })
    .map((my_parts) => my_parts.join(''));

const any_source = fc.oneof(
    { weight: 6, arbitrary: fragment_source },
    { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 80 }) },
    { weight: 1, arbitrary: arbitrary_stata_document() },
    {
        weight: 1,
        arbitrary: arbitrary_document_with_delimit_switches()
            .map(({ document }) => document),
    },
    { weight: 1, arbitrary: arbitrary_document_with_continuations() },
);

function lex(source: string): Token[] {
    return new StataLexer().tokenize(source).tokens;
}

describe('Packed tokens', () => {
    it('unpack to exactly the tokens the lexer made', () => {
        const the_seen_types = new Set<TokenType>();
        fc.assert(
            fc.property(any_source, (source) => {
                // The indexer packs after the parser and the analyzer
                // have used the tokens, so neither may change them.
                const packed = new PackedTokens(
                    source, analyze_source(source, 'file:///a.do').tokens);
                const the_tokens = lex(source);
                for (const my_token of the_tokens) {
                    the_seen_types.add(my_token.type);
                }
                expect(packed.unpack()).toStrictEqual(the_tokens);
            }),
            {
                numRuns: NUM_RUNS,
                examples: [
                    [''],
                    ['\n'],
                    ['di "open'],
                    ['#delimit ;\ndi "a\nb";\nlocal x `"open'],
                    ['mata:\r\nx = 1\r\nend\r\npython:\nx = 1\nend\n'],
                    ['mata: x = 1\npython: x = 1\n#delimit ;\nmata;\na\nend;'],
                    ['input x\n1\n2\nend\nprogram define p\nend\n'],
                    ["if (`x' < $y[1]) {\n}\nby g: a, b /* c */ ///\n // d"],
                ],
            },
        );
        // The examples alone reach every kind of token.
        expect([...the_seen_types].sort()).toEqual([...TOKEN_TYPES].sort());
    });

    it('keep the type and flags of every kind of token', () => {
        const source = 'x'.repeat(TOKEN_TYPES.length * 4);
        const the_tokens = TOKEN_TYPES.flatMap((my_type, i) =>
            [
                {},
                { quoteStyle: 'simple' as const },
                { quoteStyle: 'compound' as const },
                { starts_program_definition: true as const },
            ].map((my_flags, j): Token => ({
                type: my_type,
                value: 'x',
                range: {
                    start: { line: 0, character: i * 4 + j },
                    end: { line: 0, character: i * 4 + j + 1 },
                },
                ...my_flags,
            })));
        const packed = new PackedTokens(source, the_tokens);
        expect(packed.unpack()).toStrictEqual(the_tokens);
    });

    it('never match a name their source does not contain', () => {
        const provider = new ReferencesProvider();
        const the_symbol_types: ReferenceSearchContext['symbol_type'][] = [
            'local_macro', 'global_macro', 'program', 'variable', 'scalar',
            'matrix',
        ];
        let match_count = 0;
        fc.assert(
            fc.property(any_source, (source) => {
                const the_tokens = lex(source);
                // Every spelling a scan could take a name from.
                const the_names = new Set(the_tokens.flatMap(({ value }) => [
                    value, value.slice(1), value.slice(1, -1),
                    value.slice(2, -1),
                ]));
                for (const my_name of the_names) {
                    for (const my_type of the_symbol_types) {
                        const the_matches = provider.scan_tokens_for_references(
                            the_tokens, 'file:///a.do', {
                                symbol_name: my_name,
                                symbol_type: my_type,
                                include_declaration: true,
                            });
                        match_count += the_matches.length;
                        if (the_matches.length > 0) {
                            // Not toContain, which misses half of a
                            // surrogate pair; the lexer splits those.
                            expect(source.includes(my_name)).toBe(true);
                        }
                    }
                }
            }),
            { numRuns: NUM_RUNS },
        );
        expect(match_count).toBeGreaterThan(0);
    });
});
