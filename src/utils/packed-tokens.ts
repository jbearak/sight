import type { Position } from 'vscode-languageserver';
import type { Token, TokenType } from '../types';
import { compute_line_offsets } from './line-utils';

/**
 * One number per token type. A `Record` over the union, so a new type
 * does not compile until it has a code here. Codes must stay under
 * TYPE_LIMIT to fit beside the flags in one byte.
 */
const TYPE_CODES: Readonly<Record<TokenType, number>> = {
    WORD: 0,
    NUMBER: 1,
    STRING: 2,
    MACRO_REF_LOCAL: 3,
    MACRO_REF_GLOBAL: 4,
    OPERATOR: 5,
    LBRACE: 6,
    RBRACE: 7,
    LPAREN: 8,
    RPAREN: 9,
    LBRACKET: 10,
    RBRACKET: 11,
    COMMA: 12,
    COLON: 13,
    COMMENT_LINE: 14,
    COMMENT_BLOCK: 15,
    CONTINUATION: 16,
    DELIMIT_DIRECTIVE: 17,
    STATEMENT_TERMINATOR: 18,
    WHITESPACE: 19,
    MATA_START: 20,
    MATA_INLINE: 21,
    PYTHON_START: 22,
    PYTHON_INLINE: 23,
    END_MATA: 24,
    END_PYTHON: 25,
    EMBEDDED_CONTENT: 26,
    INPUT_DATA: 27,
    EOF: 28,
};
const TYPE_LIMIT = 32;
const TYPE_MASK = TYPE_LIMIT - 1;
const SIMPLE_QUOTE_FLAG = 32;
const COMPOUND_QUOTE_FLAG = 64;
const PROGRAM_START_FLAG = 128;

/** Every token type, at the index of its code. */
export const TOKEN_TYPES: readonly TokenType[] =
    (Object.keys(TYPE_CODES) as TokenType[])
        .sort((a, b) => TYPE_CODES[a] - TYPE_CODES[b]);

/**
 * Turns offsets that never decrease into positions, in one pass over
 * the line breaks of `source`. As in the lexer, only `\n` ends a line.
 */
class PositionWalker {
    private line = 0;
    private line_start = 0;
    private next_line_start: number;

    constructor(private readonly source: string) {
        this.next_line_start = this.line_start_after(0);
    }

    position_at(offset: number): Position {
        while (this.next_line_start <= offset) {
            this.line++;
            this.line_start = this.next_line_start;
            this.next_line_start = this.line_start_after(this.line_start);
        }
        return { line: this.line, character: offset - this.line_start };
    }

    private line_start_after(offset: number): number {
        const newline = this.source.indexOf('\n', offset);
        return newline === -1 ? Infinity : newline + 1;
    }
}

/**
 * A closed file's tokens, held as its source text plus nine bytes per
 * token instead of several objects per token.
 *
 * Relies on two properties of `StataLexer.tokenize`: tokens are in
 * source order without overlap, and each token's value is exactly the
 * source text its range covers. tests/property/packed-tokens.prop.test.ts
 * checks both.
 */
export class PackedTokens {
    /** Start and end offset of each token, in turn. */
    private readonly offsets: Uint32Array;
    /** Type code and flags of each token. */
    private readonly kinds: Uint8Array;

    constructor(readonly source: string, tokens: readonly Token[]) {
        const line_offsets = compute_line_offsets(source);
        this.offsets = new Uint32Array(tokens.length * 2);
        this.kinds = new Uint8Array(tokens.length);
        for (let i = 0; i < tokens.length; i++) {
            const { type, range, quoteStyle, starts_program_definition } =
                tokens[i];
            this.offsets[2 * i] =
                line_offsets[range.start.line] + range.start.character;
            this.offsets[2 * i + 1] =
                line_offsets[range.end.line] + range.end.character;
            let kind = TYPE_CODES[type];
            if (quoteStyle === 'simple') kind |= SIMPLE_QUOTE_FLAG;
            if (quoteStyle === 'compound') kind |= COMPOUND_QUOTE_FLAG;
            if (starts_program_definition) kind |= PROGRAM_START_FLAG;
            this.kinds[i] = kind;
        }
    }

    /** The tokens as the lexer made them, built anew on each call. */
    unpack(): Token[] {
        const { source, offsets, kinds } = this;
        const walker = new PositionWalker(source);
        const the_tokens: Token[] = [];
        for (let i = 0; i < kinds.length; i++) {
            const start = offsets[2 * i];
            const end = offsets[2 * i + 1];
            const kind = kinds[i];
            const my_token: Token = {
                type: TOKEN_TYPES[kind & TYPE_MASK],
                value: source.substring(start, end),
                range: {
                    start: walker.position_at(start),
                    end: walker.position_at(end),
                },
            };
            if (kind & SIMPLE_QUOTE_FLAG) my_token.quoteStyle = 'simple';
            if (kind & COMPOUND_QUOTE_FLAG) my_token.quoteStyle = 'compound';
            if (kind & PROGRAM_START_FLAG) {
                my_token.starts_program_definition = true;
            }
            the_tokens.push(my_token);
        }
        return the_tokens;
    }
}
