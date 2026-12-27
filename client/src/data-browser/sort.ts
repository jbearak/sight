/**
 * Sort engine for the data browser (pure; no I/O).
 *
 * `build_sort_column` turns one whole-column read plus its variable
 * metadata into a {@link SortColumn}; `compute_permutation`
 * lexicographically orders rows across one or more columns into a
 * `Uint32Array` permutation over original row indices.
 *
 * Keys become unsigned integer codes that ascend in display order, and a
 * radix sort orders the rows by them. Strings are collated once per
 * distinct value, not once per comparison. A string key with too many
 * distinct values for that to pay is compared row by row, but only among
 * rows that every key before it leaves tied.
 *
 * Invariants (ported from Raven's data-viewer sort.ts):
 *   - **Stable**: equal rows keep their original order (every radix pass
 *     is stable, and `Array.prototype.sort` is since ES2019).
 *   - **NA-last in both directions**: Stata missing values always sort
 *     after present values regardless of asc/desc. (Deliberate UX
 *     choice — not Stata's "missing == +infinity" semantics.)
 *   - **WYSIWYG labels**: labelled-numeric columns sort by the displayed
 *     label when Labels is on, by the underlying numeric code when off.
 *   - **Format independence**: display format never affects order.
 */

import type { Column, DictionaryColumn } from './dta-source.js';

export type SortKind = 'numeric' | 'labelledNumeric' | 'date' | 'string';

/**
 * One sort key's values: numbers, or the strings that order it. Row `i`
 * is a Stata missing value iff `missing[i]` is non-zero.
 */
export type SortColumn = Column | DictionaryColumn;

// Stata date/time display formats that live on a day/millisecond domain
// an ISO string converts cleanly into: daily (%td, legacy %d) and clock
// (%tc, %tC). The other %t<x> formats (%tw weekly, %tm monthly, %tq
// quarterly, %th half-yearly, %ty yearly, %tg generic) store integer
// offsets in non-day units, so a date filter's ISO->days conversion would
// silently mis-match them. They classify as `numeric` and are
// sorted/filtered by the raw code (still monotonic in time). See
// iso_to_stata_date in filter.ts.
const DATE_FORMAT_PATTERN = /^%-?(t[cCd]|d)/;
const STRING_TYPE_PATTERN = /^(str\d+|strL)$/i;

// A labelled column with more distinct values than both of these (the
// second a share of its rows) is mostly unlabelled numbers.
const MIN_DISTINCT_LABELS = 65_536;
const MAX_DISTINCT_LABELS_SHARE = 1 / 4;

const COLLATOR = new Intl.Collator(undefined, {
    sensitivity: 'variant',
    numeric: true,
});

export function classify_sort_kind(variable: {
    type: string;
    format: string;
    has_value_labels: boolean;
}): SortKind {
    if (STRING_TYPE_PATTERN.test(variable.type)) {
        return 'string';
    }
    if (variable.has_value_labels) {
        return 'labelledNumeric';
    }
    if (DATE_FORMAT_PATTERN.test(variable.format)) {
        return 'date';
    }
    return 'numeric';
}

/**
 * Build a {@link SortColumn} from a whole-column read.
 *
 * `labels_on` routes labelled-numeric columns by displayed label vs.
 * underlying code. A `labelledNumeric` column with `labels_on === false`
 * (or no `value_label_table`) sorts exactly like a `numeric` column.
 */
export function build_sort_column(
    column: SortColumn,
    kind: SortKind,
    value_label_table: Map<number, string> | undefined,
    labels_on: boolean
): SortColumn {
    const use_labels =
        kind === 'labelledNumeric'
        && labels_on
        && value_label_table !== undefined;
    return use_labels && column.kind === 'number'
        ? displayed_labels(column.values, column.missing, value_label_table)
        : column;
}

/** Each row's displayed label: its number where it has no label. */
function displayed_labels(
    values: Float64Array,
    missing: Uint8Array,
    value_label_table: Map<number, string>
): SortColumn {
    const display_of = (my_value: number) =>
        value_label_table.get(my_value) ?? String(my_value);
    const my_max_distinct = Math.max(
        MIN_DISTINCT_LABELS,
        values.length * MAX_DISTINCT_LABELS_SHARE
    );
    const the_codes = new Uint32Array(values.length);
    const the_display: string[] = [];
    const the_code_of = new Map<number, number>();
    for (let i = 0; i < values.length; i++) {
        if (missing[i] !== 0) continue;
        const my_value = values[i];
        let my_code = the_code_of.get(my_value);
        if (my_code === undefined) {
            my_code = the_display.length;
            if (my_code >= my_max_distinct) {
                return {
                    kind: 'string',
                    values: Array.from(values, (my_v, row) =>
                        missing[row] !== 0 ? '' : display_of(my_v)),
                    missing,
                };
            }
            the_code_of.set(my_value, my_code);
            the_display.push(display_of(my_value));
        }
        the_codes[i] = my_code;
    }
    return {
        kind: 'dictionary',
        codes: the_codes,
        values: the_display,
        missing,
    };
}

/** Integer codes, one per row: rows order by ascending code. */
type RowCodes = Uint32Array | Uint8Array;

type RowCompare = (a: number, b: number) => number;

/**
 * Build a stable, NA-last, multi-key lexicographic permutation.
 *
 * `directions[k]` is `1` for ascending, `-1` for descending. An empty
 * `columns` array yields the identity permutation.
 */
export function compute_permutation(
    columns: readonly SortColumn[],
    directions: readonly (1 | -1)[],
    nobs: number
): Uint32Array {
    let my_perm: Uint32Array = new Uint32Array(nobs);
    for (let i = 0; i < nobs; i++) {
        my_perm[i] = i;
    }

    // Codes up to the first key that needs a comparator, which then
    // compares by every key after it too.
    const the_codes: RowCodes[] = [];
    const the_compares: RowCompare[] = [];
    columns.forEach((my_col, k) => {
        for (const my_part of key_parts(my_col, directions[k], k === 0)) {
            if (typeof my_part === 'function') {
                the_compares.push(my_part);
            } else if (the_compares.length > 0) {
                the_compares.push((a, b) => my_part[a] - my_part[b]);
            } else {
                the_codes.push(my_part);
            }
        }
    });

    // Last key first: each stable pass keeps the later keys' order
    // among the rows it leaves tied.
    for (let k = the_codes.length - 1; k >= 0; k--) {
        my_perm = sort_by_codes(my_perm, the_codes[k]);
    }
    if (the_compares.length > 0) {
        sort_tied_rows(my_perm, the_codes, the_compares);
    }
    return my_perm;
}

/**
 * One key, most significant part first, with its direction applied and
 * missing rows last: codes, or a comparator for strings that cost more
 * to rank than to compare.
 */
function key_parts(
    column: SortColumn,
    direction: 1 | -1,
    is_first_key: boolean
): (RowCodes | RowCompare)[] {
    if (column.kind === 'number') {
        return number_codes(column.values, column.missing, direction);
    }

    let my_compare: RowCompare;
    if (column.kind === 'dictionary') {
        const { codes, values, missing } = column;
        // The first key orders every row, so ranking always pays. A
        // later one may have few ties to break, or none.
        const my_ranking_cost = values.length * Math.log2(values.length);
        if (is_first_key || my_ranking_cost <= codes.length) {
            const the_ranks = collation_ranks(values, direction);
            const the_row_ranks = new Uint32Array(codes.length);
            for (let i = 0; i < codes.length; i++) {
                the_row_ranks[i] = missing && missing[i] !== 0
                    ? values.length
                    : the_ranks[codes[i]];
            }
            return [the_row_ranks];
        }
        my_compare = (a, b) => codes[a] === codes[b]
            ? 0
            : direction * COLLATOR.compare(values[codes[a]], values[codes[b]]);
    } else {
        // A binary strL sorts as "".
        const the_text = column.values.map(
            my_value => typeof my_value === 'string' ? my_value : ''
        );
        my_compare = (a, b) =>
            direction * COLLATOR.compare(the_text[a], the_text[b]);
    }
    // Every missing code ties, so only whether a row is missing counts.
    const the_missing = column.missing?.map(my_code => my_code === 0 ? 0 : 1);
    return the_missing ? [the_missing, my_compare] : [my_compare];
}

/**
 * Each string's place in `direction` order, counted from 0. Strings the
 * collator calls equal ("1" and "01") share a place.
 */
function collation_ranks(
    values: readonly string[],
    direction: 1 | -1
): Uint32Array {
    const the_order = Array.from(values, (_, i) => i);
    the_order.sort((a, b) =>
        direction * COLLATOR.compare(values[a], values[b]));
    const the_ranks = new Uint32Array(values.length);
    let my_rank = 0;
    for (let i = 1; i < the_order.length; i++) {
        const my_same = COLLATOR.compare(
            values[the_order[i - 1]],
            values[the_order[i]]
        ) === 0;
        if (!my_same) my_rank++;
        the_ranks[the_order[i]] = my_rank;
    }
    return the_ranks;
}

/** Numbers as codes: one array where 32 bits hold them, else a high and
 *  a low half. */
function number_codes(
    values: Float64Array,
    missing: Uint8Array,
    direction: 1 | -1
): Uint32Array[] {
    const my_count = values.length;
    let my_min = Infinity;
    let my_max = -Infinity;
    let my_all_integers = true;
    for (let i = 0; i < my_count; i++) {
        if (missing[i] !== 0) continue;
        const my_value = values[i];
        if (my_value < my_min) my_min = my_value;
        if (my_value > my_max) my_max = my_value;
        if (my_value !== Math.floor(my_value)) my_all_integers = false;
    }
    const my_range = my_max - my_min;
    const the_low = new Uint32Array(my_count);

    if (my_all_integers && my_range < Number.MAX_SAFE_INTEGER) {
        // Distance from the end that sorts first; missing one past the
        // other end. Storing to a Uint32Array keeps the low 32 bits.
        const the_high = my_range + 1 < 2 ** 32
            ? null
            : new Uint32Array(my_count);
        for (let i = 0; i < my_count; i++) {
            let my_distance = my_range + 1;
            if (missing[i] === 0) {
                my_distance = direction > 0
                    ? values[i] - my_min
                    : my_max - values[i];
            }
            the_low[i] = my_distance;
            if (the_high) the_high[i] = my_distance / 2 ** 32;
        }
        return the_high ? [the_high, the_low] : [the_low];
    }

    // A double's bits ascend with its value once a positive number's
    // sign bit is set and every bit of a negative number is flipped.
    const the_bits = new Uint32Array(
        values.buffer,
        values.byteOffset,
        my_count * 2
    );
    const the_high = new Uint32Array(my_count);
    const my_flip = direction > 0 ? 0 : 0xffffffff;
    for (let i = 0; i < my_count; i++) {
        if (missing[i] !== 0) {
            the_high[i] = 0xffffffff;
            the_low[i] = 0xffffffff;
            continue;
        }
        // -0 ties with 0.
        const my_high = values[i] === 0 ? 0 : the_bits[2 * i + 1];
        const my_low = the_bits[2 * i];
        const my_negative = my_high >= 0x80000000;
        the_high[i] = my_flip
            ^ (my_negative ? ~my_high : my_high | 0x80000000);
        the_low[i] = my_flip ^ (my_negative ? ~my_low : my_low);
    }
    return [the_high, the_low];
}

const DIGIT_BITS = 11;
const DIGIT_MASK = (1 << DIGIT_BITS) - 1;

/**
 * Reorder `rows` by ascending code, keeping their order where codes tie:
 * a radix sort, one pass per 11-bit digit that is not the same in every
 * row.
 */
function sort_by_codes(rows: Uint32Array, codes: RowCodes): Uint32Array {
    const my_count = rows.length;
    // Codes travel with their rows, so each pass reads both in order.
    let the_rows = rows;
    let the_codes: Uint32Array = new Uint32Array(my_count);
    const the_starts = [0, 1, 2].map(() => new Uint32Array(1 << DIGIT_BITS));
    const [the_first, the_second, the_third] = the_starts;
    for (let i = 0; i < my_count; i++) {
        const my_code = codes[rows[i]];
        the_codes[i] = my_code;
        the_first[my_code & DIGIT_MASK]++;
        the_second[(my_code >>> DIGIT_BITS) & DIGIT_MASK]++;
        the_third[my_code >>> (2 * DIGIT_BITS)]++;
    }

    let the_next_rows: Uint32Array | null = null;
    let the_next_codes: Uint32Array | null = null;
    for (let k = 0; k < the_starts.length; k++) {
        const the_digit_starts = the_starts[k];
        if (the_digit_starts.includes(my_count)) continue;
        let my_start = 0;
        for (let d = 0; d < the_digit_starts.length; d++) {
            const my_size = the_digit_starts[d];
            the_digit_starts[d] = my_start;
            my_start += my_size;
        }

        the_next_rows ??= new Uint32Array(my_count);
        the_next_codes ??= new Uint32Array(my_count);
        const my_shift = k * DIGIT_BITS;
        for (let i = 0; i < my_count; i++) {
            const my_code = the_codes[i];
            const my_at =
                the_digit_starts[(my_code >>> my_shift) & DIGIT_MASK]++;
            the_next_rows[my_at] = the_rows[i];
            the_next_codes[my_at] = my_code;
        }
        [the_rows, the_next_rows] = [the_next_rows, the_rows];
        [the_codes, the_next_codes] = [the_next_codes, the_codes];
    }
    return the_rows;
}

/**
 * Sort, in place, each run of rows with the same `codes` by `compares`.
 * `rows` is already in order by `codes`.
 */
function sort_tied_rows(
    rows: Uint32Array,
    codes: readonly RowCodes[],
    compares: readonly RowCompare[]
): void {
    const compare: RowCompare = (a, b) => {
        for (const my_compare of compares) {
            const my_order = my_compare(a, b);
            if (my_order !== 0) return my_order;
        }
        return 0;
    };
    const is_tied = (a: number, b: number): boolean => {
        for (const my_codes of codes) {
            if (my_codes[a] !== my_codes[b]) return false;
        }
        return true;
    };
    let my_start = 0;
    while (my_start < rows.length) {
        const the_run = [rows[my_start]];
        let my_end = my_start + 1;
        while (my_end < rows.length && is_tied(rows[my_end], the_run[0])) {
            the_run.push(rows[my_end]);
            my_end++;
        }
        if (the_run.length > 1) {
            the_run.sort(compare);
            for (let i = 0; i < the_run.length; i++) {
                rows[my_start + i] = the_run[i];
            }
        }
        my_start = my_end;
    }
}
