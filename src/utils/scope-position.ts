// Position → owning-scope resolution over the analyzer's ScopeInfo
// array (do-file scope first, then one entry per program body). THE
// single mechanism for "which scope owns this position" — shared by
// the analyzer's token/Mata passes and the diagnostics provider. Do
// not add a second way to answer this question.
//
// Limitation (pre-existing): the parser only builds `program` block
// nodes under `#delimit cr`, so under `#delimit ;` positions inside a
// program fall back to the do-file scope.

import { Range } from 'vscode-languageserver-textdocument';
import { ScopeInfo } from '../types';

export interface Position {
    line: number;
    character: number;
}

/** Line-then-character comparator shared with scoped-locals.ts. */
export function compare_positions(a: Position, b: Position): number {
    if (a.line !== b.line) {
        return a.line - b.line;
    }
    return a.character - b.character;
}

/** Is `position` within `range` (inclusive), comparing line then char? */
export function position_within_range(
    position: Position,
    range: Range
): boolean {
    return (
        compare_positions(position, range.start) >= 0 &&
        compare_positions(position, range.end) <= 0
    );
}

/**
 * First line of a program scope's BODY. The analyzer records
 * `body_start_line` when a `program define` header is ///-continued
 * across several physical lines; absent, the body starts on the line
 * after the header line.
 */
export function program_body_start_line(scope: ScopeInfo): number {
    return scope.body_start_line ?? scope.range.start.line + 1;
}

interface ProgramScopesByStart {
    /** Length of the scopes array when indexed; scopes are only appended. */
    scope_count: number;
    /** Program scopes, earliest start first. */
    by_start: ScopeInfo[];
    /**
     * For each entry of `by_start`, the index of the next one out: the
     * latest-starting earlier scope that can still hold a position at or
     * after this entry's start, or -1.
     */
    enclosing: number[];
}

const program_scope_indexes = new WeakMap<ScopeInfo[], ProgramScopesByStart>();

/**
 * Program scopes sorted for `find_enclosing_scope`, which runs for every
 * macro reference and so must not visit every program each time.
 */
function program_scopes_by_start(scopes: ScopeInfo[]): ProgramScopesByStart {
    const known = program_scope_indexes.get(scopes);
    if (known !== undefined && known.scope_count === scopes.length) {
        return known;
    }
    // Lookups read `by_start` backwards. Reversing before the stable sort
    // makes the first of several scopes with one start win.
    const by_start = scopes
        .filter((my_scope) => my_scope.type === 'program')
        .reverse()
        .sort((a, b) => compare_positions(a.range.start, b.range.start));
    const enclosing: number[] = [];
    const the_open: number[] = [];
    for (let i = 0; i < by_start.length; i++) {
        const start = by_start[i].range.start;
        while (
            the_open.length > 0 &&
            compare_positions(
                by_start[the_open[the_open.length - 1]].range.end, start
            ) < 0
        ) {
            the_open.pop();
        }
        enclosing.push(the_open[the_open.length - 1] ?? -1);
        the_open.push(i);
    }
    const index = { scope_count: scopes.length, by_start, enclosing };
    program_scope_indexes.set(scopes, index);
    return index;
}

/**
 * Innermost program scope whose (character-precise, inclusive) range
 * contains `position`, else the do-file scope (`scopes[0]`).
 *
 * With `body_only`, a program scope matches only on its body lines:
 * the `program define` header (all physical lines of it, when
 * ///-continued) and the `end` line are excluded, because Stata
 * expands macros there at definition time in the enclosing frame
 * (issue #273). A nested program's header still resolves to its
 * enclosing program's body, not the do-file scope.
 */
export function find_enclosing_scope(
    scopes: ScopeInfo[],
    position: Position,
    options?: { body_only?: boolean }
): ScopeInfo {
    if (scopes.length === 0) {
        // Every producer pushes the do-file scope first, so an empty
        // array is a caller bug — fail loudly rather than return an
        // undefined that NPEs at a distance.
        throw new Error('find_enclosing_scope: scopes must be non-empty');
    }
    // The do-file scope alone, or a lone scope, is the answer either way
    if (scopes.length === 1) {
        return scopes[0];
    }
    const { by_start, enclosing } = program_scopes_by_start(scopes);
    let low = 0;
    let high = by_start.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (compare_positions(by_start[middle].range.start, position) <= 0) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    // Nested program scopes start later than their enclosing scope, so
    // the latest-starting match is the innermost.
    for (let i = low - 1; i >= 0; i = enclosing[i]) {
        const my_scope = by_start[i];
        if (!position_within_range(position, my_scope.range)) {
            continue;
        }
        if (
            options?.body_only === true &&
            (position.line < program_body_start_line(my_scope) ||
                position.line >= my_scope.range.end.line)
        ) {
            continue;
        }
        return my_scope;
    }
    return scopes[0];
}
