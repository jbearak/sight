/**
 * The data browser's rank and radix sort gives exactly the order of the
 * comparator sort it replaced, which lives on here as the oracle.
 */

import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import * as fs from 'fs';
import * as path from 'path';
import {
    DtaSource,
    type BrowserVariable,
    type Cell,
    type Column,
} from '../../client/src/data-browser/dta-source';
import {
    run_compute_job,
    type ColumnSource,
    type OrderResult,
} from '../../client/src/data-browser/compute-jobs';
import {
    build_sort_column,
    classify_sort_kind,
    compute_permutation,
    type SortKind,
} from '../../client/src/data-browser/sort';
import type { SortState } from '../../client/src/data-browser/types';
import {
    ALL_MISSING_NAMES,
    column_of,
    dictionary_of,
    miss,
} from '../unit/data-browser/cells';

// --- The comparator sort this replaced ---

const COLLATOR = new Intl.Collator(undefined, {
    sensitivity: 'variant',
    numeric: true,
});

interface OldSortColumn {
    missing: Uint8Array;
    compare: (a: number, b: number) => number;
}

function old_sort_column(
    column: Column,
    kind: SortKind,
    value_label_table: Map<number, string> | undefined,
    labels_on: boolean
): OldSortColumn {
    if (column.kind === 'string') {
        const the_text = column.values.map(
            my_value => typeof my_value === 'string' ? my_value : ''
        );
        return {
            missing: new Uint8Array(the_text.length),
            compare: (a, b) => COLLATOR.compare(the_text[a], the_text[b]),
        };
    }
    const { values, missing } = column;
    if (
        kind === 'labelledNumeric'
        && labels_on
        && value_label_table !== undefined
    ) {
        const the_display = Array.from(values, (my_value, i) =>
            missing[i] !== 0
                ? ''
                : value_label_table.get(my_value) ?? String(my_value));
        return {
            missing,
            compare: (a, b) =>
                COLLATOR.compare(the_display[a], the_display[b]),
        };
    }
    return {
        missing,
        compare: (a, b) => Math.sign(values[a] - values[b]),
    };
}

function old_permutation(
    columns: readonly OldSortColumn[],
    directions: readonly (1 | -1)[],
    nobs: number
): number[] {
    const the_index = Array.from({ length: nobs }, (_, i) => i);
    return the_index.sort((a, b) => {
        for (let k = 0; k < columns.length; k++) {
            const my_col = columns[k];
            const a_missing = my_col.missing[a] !== 0;
            const b_missing = my_col.missing[b] !== 0;
            if (a_missing && b_missing) continue;
            if (a_missing) return 1;
            if (b_missing) return -1;
            const my_cmp = my_col.compare(a, b);
            if (my_cmp !== 0) return my_cmp * directions[k];
        }
        return 0;
    });
}

/** The order the old sort gave for a job on `source`. */
function old_order(source: ColumnSource, sort: SortState): number[] {
    const the_columns = source.read_columns(
        sort.keys.map(my_key => my_key.col_index)
    );
    return old_permutation(
        sort.keys.map(my_key => {
            const my_var = source.variables[my_key.col_index];
            const my_table = source.value_label_tables.get(
                my_var.value_label_name
            );
            const my_column = the_columns.get(my_key.col_index);
            if (!my_column) throw new Error('column not read');
            return old_sort_column(
                my_column,
                classify_sort_kind({
                    ...my_var,
                    has_value_labels: my_table !== undefined,
                }),
                my_table,
                sort.labels_on_when_sorted
            );
        }),
        sort.keys.map(my_key => my_key.direction === 'desc' ? -1 : 1),
        source.nobs
    );
}

function new_order(source: ColumnSource, sort: SortState): number[] {
    const my_result = run_compute_job(
        { kind: 'order', sort, filter: null },
        source
    ) as OrderResult;
    if (!my_result.permutation) throw new Error('nothing was sorted');
    return [...my_result.permutation];
}

// --- Datasets ---

interface TestColumn {
    type: string;
    format: string;
    labels: Map<number, string> | null;
    cells: Cell[];
    /** Whether the reader gives up on a dictionary for it. */
    plain: boolean;
}

function source_of(columns: TestColumn[], nobs: number): ColumnSource {
    const variables: BrowserVariable[] = columns.map((my_col, j) => ({
        name: `v${j}`,
        type: my_col.type,
        format: my_col.format,
        label: '',
        value_label_name: my_col.labels ? `labels${j}` : '',
    }));
    const value_label_tables = new Map<string, Map<number, string>>();
    columns.forEach((my_col, j) => {
        if (my_col.labels) value_label_tables.set(`labels${j}`, my_col.labels);
    });
    return {
        nobs,
        nvar: columns.length,
        variables,
        value_label_tables,
        read_columns: (
            col_indices: readonly number[],
            strings?: 'dictionary'
        ): Map<number, Column> => new Map(col_indices.map(my_col => {
            const my_plain = column_of(columns[my_col].cells);
            // The cast stands in for the reader's two overloads.
            return [my_col, strings && !columns[my_col].plain
                ? dictionary_of(my_plain) as Column
                : my_plain];
        })),
    };
}

const arbitrary_missing = fc.constantFrom(...ALL_MISSING_NAMES).map(miss);

/** Mostly present, with every missing code possible. */
const with_missing = (present: fc.Arbitrary<number>): fc.Arbitrary<Cell> =>
    fc.oneof(
        { weight: 4, arbitrary: present },
        { weight: 1, arbitrary: arbitrary_missing }
    );

// Stata's doubles end below 2^1023, and it stores no infinity or NaN.
const STATA_MAX_DOUBLE = 8.98846567431158e307;
const arbitrary_double = fc.oneof(
    fc.constantFrom(
        0, -0, 1, -1, 0.5, -0.5, 5e-324, -5e-324,
        STATA_MAX_DOUBLE, -STATA_MAX_DOUBLE, 2 ** 53, 2 ** 53 + 2
    ),
    fc.double({
        min: -STATA_MAX_DOUBLE,
        max: STATA_MAX_DOUBLE,
        noNaN: true,
    })
);

// Each of these takes a different route to integer codes.
const arbitrary_numbers = fc.constantFrom<fc.Arbitrary<number>>(
    fc.constantFrom(0, -0, 1, 2),
    fc.integer({ min: -127, max: 100 }),
    fc.integer({ min: -2147483647, max: 2147483620 }),
    // Either side of the widest range that fits in 32 bits.
    fc.constantFrom(0, 1, 2 ** 32 - 2, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1),
    // %tc: milliseconds, too wide for 32 bits.
    fc.integer({ min: 0, max: 60_000 }).map(my_s => 1.9e12 + my_s * 86_400_000),
    fc.maxSafeInteger(),
    fc.float({ noNaN: true, noDefaultInfinity: true }),
    arbitrary_double
);

// Case, accents (composed or not), digit runs, punctuation, and strings
// the collator calls equal. No invisible characters, and no digits other
// than ASCII ones: next to an accent in fr-CA, or an ASCII digit in da,
// tr, ar or zh, ICU can put a < b < c = a, which has no one right order.
const arbitrary_text = fc.oneof(
    fc.constantFrom(
        '', ' ', 'a', 'A', 'b', 'B', 'Z', 'z', '\u00e1', 'a\u0301', '\u00e4',
        '\u00c4', 'ab', 'aB', 'Ab', 'resume', 'r\u00e9sum\u00e9', 'co-op',
        'coop', 'ss', '\u00df', '1', '01', '001', '2', '10', '1.5', '-1',
        'file2', 'file10', 'file02', '\u65e5\u672c', '\u{1f600}',
        '999999999999999999999', '1000000000000000000000'
    ),
    fc.string({
        maxLength: 4,
        unit: fc.constantFrom(...'aAbZ012 _-.,/#\u00e9\u00c9\u0301\u0142'),
    })
);

const NUMBER_FORMATS = ['%9.0g', '%10.2f', '%td', '%tc', '%tm'];

function arbitrary_column(nobs: number): fc.Arbitrary<TestColumn> {
    const cells = (one: fc.Arbitrary<Cell>) =>
        fc.array(one, { minLength: nobs, maxLength: nobs });
    const my_number = arbitrary_numbers.chain(my_numbers => fc.record({
        type: fc.constant('double'),
        format: fc.constantFrom(...NUMBER_FORMATS),
        labels: fc.constant(null),
        cells: cells(with_missing(my_numbers)),
        plain: fc.constant(false),
    }));
    // Labels repeat text and leave some values without one.
    const my_labelled = fc.record({
        type: fc.constant('double'),
        format: fc.constantFrom(...NUMBER_FORMATS),
        labels: fc.uniqueArray(
            fc.tuple(fc.integer({ min: -3, max: 6 }), arbitrary_text),
            { selector: ([my_code]) => my_code, maxLength: 8 }
        ).map(the_pairs => new Map(the_pairs)),
        cells: cells(with_missing(fc.oneof(
            fc.integer({ min: -3, max: 12 }),
            fc.constantFrom(-0, 1.5, 1e21)
        ))),
        plain: fc.constant(false),
    });
    const my_string = fc.record({
        type: fc.constantFrom('str20', 'strL'),
        format: fc.constant('%9s'),
        labels: fc.constant(null),
        cells: cells(arbitrary_text),
        plain: fc.boolean(),
    });
    const my_binary = fc.record({
        type: fc.constant('strL'),
        format: fc.constant('%9s'),
        labels: fc.constant(null),
        cells: cells(fc.oneof(
            arbitrary_text,
            fc.constant(new Uint8Array([1, 0, 2]))
        )),
        plain: fc.constant(true),
    });
    return fc.oneof(my_number, my_labelled, my_string, my_binary);
}

const arbitrary_sort = fc.integer({ min: 0, max: 40 }).chain(nobs =>
    fc.array(arbitrary_column(nobs), { minLength: 1, maxLength: 3 })
        .chain(columns => fc.record({
            nobs: fc.constant(nobs),
            columns: fc.constant(columns),
            sort: fc.record({
                // A column may come twice; the first time decides.
                keys: fc.array(
                    fc.record({
                        col_index: fc.nat({ max: columns.length - 1 }),
                        direction: fc.constantFrom<'asc' | 'desc'>(
                            'asc',
                            'desc'
                        ),
                    }),
                    { minLength: 1, maxLength: 4 }
                ),
                labels_on_when_sorted: fc.boolean(),
            }),
        })));

/** How often `run` calls a collator's `compare`. */
function count_collations(run: () => void): number {
    const my_property = Object.getOwnPropertyDescriptor(
        Intl.Collator.prototype,
        'compare'
    );
    if (!my_property?.get) throw new Error('compare is not a getter');
    const read_compare = my_property.get;
    let my_calls = 0;
    Object.defineProperty(Intl.Collator.prototype, 'compare', {
        ...my_property,
        get(this: Intl.Collator) {
            const compare = read_compare.call(this) as
                (a: string, b: string) => number;
            return (a: string, b: string) => {
                my_calls++;
                return compare(a, b);
            };
        },
    });
    try {
        run();
    } finally {
        Object.defineProperty(
            Intl.Collator.prototype,
            'compare',
            my_property
        );
    }
    return my_calls;
}

describe('data browser sort: same order as the comparator sort', () => {
    it('for any columns, directions, labels mode and keys', () => {
        fc.assert(fc.property(arbitrary_sort, ({ nobs, columns, sort }) => {
            const my_source = source_of(columns, nobs);
            expect(new_order(my_source, sort))
                .toEqual(old_order(my_source, sort));
        }), { numRuns: 1500 });
    });

    it('for every column of every fixture file', () => {
        const my_dir = path.join(import.meta.dir, '../fixtures/dta');
        let my_dictionaries = 0;
        for (const my_name of fs.readdirSync(my_dir)) {
            if (!my_name.endsWith('.dta')) continue;
            const my_source = DtaSource.open(path.join(my_dir, my_name));
            try {
                const the_columns = my_source.column_range(0, 60);
                for (const my_col of my_source.read_columns(
                    the_columns,
                    'dictionary'
                ).values()) {
                    if (my_col.kind === 'dictionary') my_dictionaries++;
                }
                for (const col_index of the_columns) {
                    for (const direction of ['asc', 'desc'] as const) {
                        const my_sort: SortState = {
                            // The next column breaks this one's ties.
                            keys: [
                                { col_index, direction },
                                {
                                    col_index:
                                        (col_index + 1) % my_source.nvar,
                                    direction: 'asc',
                                },
                            ],
                            labels_on_when_sorted: true,
                        };
                        expect(new_order(my_source, my_sort))
                            .toEqual(old_order(my_source, my_sort));
                    }
                }
            } finally {
                my_source.close();
            }
        }
        expect(my_dictionaries).toBeGreaterThan(20);
    });

    it('and a filter in the same job still sees every string', () => {
        const the_names = ['b', 'a', 'B', '', 'a', 'ab'];
        const my_source = source_of([{
            type: 'str2',
            format: '%2s',
            labels: null,
            cells: the_names,
            plain: false,
        }], the_names.length);
        expect(run_compute_job({
            kind: 'order',
            sort: {
                keys: [{ col_index: 0, direction: 'asc' }],
                labels_on_when_sorted: true,
            },
            filter: {
                entries: [{
                    id: 'f1',
                    col_index: 0,
                    predicate: {
                        kind: 'strStartsWith',
                        value: 'a',
                        case_sensitive: true,
                    },
                    enabled: true,
                    include_missing: false,
                }],
                labels_on_when_filtered: true,
            },
        }, my_source)).toEqual({
            kind: 'order',
            permutation: new Uint32Array([3, 1, 4, 5, 0, 2]),
            filtered_indices: new Uint32Array([1, 4, 5]),
        });
    });

    it('for a labelled column of mostly distinct, unlabelled numbers', () => {
        // Past the distinct values worth ranking, rows are compared.
        const my_count = 70_000;
        const the_cells: Cell[] = Array.from({ length: my_count }, (_, i) =>
            i % 1000 === 0 ? miss('.b') : (i * 7919) % 69_997 - 100);
        const my_source = source_of([{
            type: 'double',
            format: '%9.0g',
            labels: new Map([[-9, 'Refused'], [5, 'Five']]),
            cells: the_cells,
            plain: false,
        }], my_count);
        const my_sort: SortState = {
            keys: [{ col_index: 0, direction: 'desc' }],
            labels_on_when_sorted: true,
        };
        expect(new_order(my_source, my_sort))
            .toEqual(old_order(my_source, my_sort));
    });
});

describe('data browser sort: collator calls', () => {
    const ROWS = 5000;
    const DISTINCT = 10;
    // Scattered, so no sort finds the rows already in order.
    const the_picks = Array.from(
        { length: ROWS },
        (_, i) => (i * 7919) % 104_729 % DISTINCT
    );
    const order_by = (
        columns: ReturnType<typeof build_sort_column>[]
    ) => count_collations(() => {
        compute_permutation(columns, columns.map(() => 1 as const), ROWS);
    });
    // Sorting 10 strings and comparing neighbours takes far fewer.
    const MAX_CALLS = DISTINCT * DISTINCT;

    it('collates each distinct string of a column once', () => {
        const my_source = source_of([{
            type: 'str12',
            format: '%12s',
            labels: null,
            cells: the_picks.map(my_pick => `district ${my_pick}`),
            plain: false,
        }], ROWS);
        const my_calls = count_collations(() => {
            new_order(my_source, {
                keys: [{ col_index: 0, direction: 'asc' }],
                labels_on_when_sorted: true,
            });
        });
        expect(my_calls).toBeGreaterThan(0);
        expect(my_calls).toBeLessThanOrEqual(MAX_CALLS);
    });

    it('collates each distinct label of a column once', () => {
        const my_table = new Map(Array.from(
            { length: DISTINCT },
            (_, i) => [i, `label ${i}`]
        ));
        const my_calls = order_by([build_sort_column(
            column_of(the_picks),
            'labelledNumeric',
            my_table,
            true
        )]);
        expect(my_calls).toBeGreaterThan(0);
        expect(my_calls).toBeLessThanOrEqual(MAX_CALLS);
    });

    it('collates a later, mostly distinct key only to break ties', () => {
        const the_names = dictionary_of(column_of(
            the_picks.map((my_pick, i) => `name ${my_pick} ${i}`)
        ));
        const the_ids = column_of(the_picks.map((_, i) => ROWS - i));
        expect(order_by([the_ids, the_names])).toBe(0);
        // Pairs of rows: about one comparison each.
        const the_pairs = column_of(
            the_picks.map((_, i) => (ROWS - i) >> 1)
        );
        expect(order_by([the_pairs, the_names]))
            .toBeLessThanOrEqual(ROWS);
    });
});
