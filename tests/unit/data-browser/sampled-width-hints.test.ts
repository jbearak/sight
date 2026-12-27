import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import {
    collect_sampled_value_width_hints,
    compute_default_column_width,
    get_cell_display_value,
} from '../../../client/src/data-browser/webview/grid-model';
import type {
    CellValue,
    MetadataMessage,
    VariableDescription,
} from '../../../client/src/data-browser/types';

type Pages = Map<number, CellValue[][]>;

const SAMPLES_PER_VARIABLE = 24;

function variable(
    name: string,
    overrides: Partial<VariableDescription> = {}
): VariableDescription {
    return {
        name,
        type: 'strL',
        format: '%9s',
        label: '',
        has_value_labels: false,
        ...overrides,
    };
}

function metadata_for(variables: VariableDescription[]): MetadataMessage {
    return {
        type: 'metadata',
        nobs: 1_000_000,
        variables,
        name: 'survey',
        dataset_key: '/tmp/survey.dta',
        schema_hash: 'survey',
    };
}

/** A string cell `length` characters wide. */
function text_cell(length: number): CellValue {
    return { raw: 'x'.repeat(length) };
}

/** The width chosen when the longest sample has `length` characters. */
function width_for(my_variable: VariableDescription, length: number): number {
    return compute_default_column_width(my_variable, ['x'.repeat(length)]);
}

/**
 * `collect_sampled_value_width_hints` as it was when it walked every
 * loaded row, as the reference for which cells are sampled. Only what
 * it leaves out is new: columns with no sample, or one still `pending`.
 */
function hints_from_every_row(
    metadata: MetadataMessage | null,
    pages: Map<number, CellValue[][]>,
    show_labels: boolean,
    show_formats: boolean
): Record<string, number> {
    if (!metadata) {
        return {};
    }

    const is_read = (text: string | null): text is string => text !== null;
    const my_samples_by_name = new Map<string, (string | null)[]>();
    for (const my_variable of metadata.variables) {
        my_samples_by_name.set(my_variable.name, []);
    }

    const the_sorted_page_starts = [...pages.keys()].sort(
        (a, b) => a - b
    );

    for (const my_page_start of the_sorted_page_starts) {
        const my_page = pages.get(my_page_start);
        if (!my_page) {
            continue;
        }

        for (const my_row of my_page) {
            for (
                let my_col_index = 0;
                my_col_index < metadata.variables.length;
                my_col_index++
            ) {
                const my_variable =
                    metadata.variables[my_col_index];
                const my_cell = my_row[my_col_index];
                if (!my_variable || !my_cell) {
                    continue;
                }

                const my_samples = my_samples_by_name.get(
                    my_variable.name
                );
                if (!my_samples || my_samples.length >= 24) {
                    continue;
                }

                my_samples.push(my_cell.pending ? null : (
                    get_cell_display_value(
                        my_cell,
                        show_labels,
                        show_formats,
                        my_variable.value_labels
                    )
                ));
            }
        }
    }

    const my_width_hints: Record<string, number> = {};
    for (const my_variable of metadata.variables) {
        const my_samples = my_samples_by_name.get(
            my_variable.name
        ) ?? [];
        if (my_samples.length === 0 || !my_samples.every(is_read)) continue;
        my_width_hints[my_variable.name] =
            compute_default_column_width(
                my_variable,
                my_samples
            );
    }

    return my_width_hints;
}

describe('data-browser sampled width hints', () => {
    const NAME = variable('name');

    function hint(pages: Pages): number | undefined {
        return collect_sampled_value_width_hints(
            metadata_for([NAME]), pages, true, true
        ).name;
    }

    function column(lengths: number[]): CellValue[][] {
        return lengths.map(my_length => [text_cell(my_length)]);
    }

    it('gives no hints before the metadata arrives', () => {
        expect(collect_sampled_value_width_hints(
            null, new Map([[0, [[text_cell(20)]]]]), true, true
        )).toEqual({});
    });

    it('gives none while no cell is loaded', () => {
        expect(hint(new Map())).toBeUndefined();
        expect(hint(new Map([[0, []]]))).toBeUndefined();
    });

    it('gives none while a sampled strL is still being read', () => {
        const my_unread: CellValue[] = [{ raw: null, pending: true }];
        const the_read = column(new Array(24).fill(30));
        expect(hint(new Map([[0, [my_unread, ...the_read]]])))
            .toBeUndefined();
        expect(hint(new Map([[0, [...the_read, my_unread]]])))
            .toBe(width_for(NAME, 30));
    });

    it('samples the 24th row but not the 25th', () => {
        const the_short: number[] = new Array(23).fill(1);
        expect(hint(new Map([[0, column([...the_short, 30])]])))
            .toBe(width_for(NAME, 30));
        expect(hint(new Map([[0, column([...the_short, 1, 30])]])))
            .toBe(width_for(NAME, 1));
    });

    it('fills up from the next page when the first is short', () => {
        const the_short: number[] = new Array(13).fill(1);
        expect(hint(new Map([
            [0, column(the_short)],
            [13, column([...the_short.slice(0, 10), 30, 1, 1])],
        ]))).toBe(width_for(NAME, 30));
        expect(hint(new Map([
            [0, column(the_short)],
            [13, column([...the_short.slice(0, 11), 30, 1])],
        ]))).toBe(width_for(NAME, 1));
    });

    it('samples the first rows shown, whatever order pages arrive in', () => {
        const my_top = column(new Array(200).fill(30));
        const my_far = column(new Array(200).fill(1));
        expect(hint(new Map([[9000, my_far], [0, my_top]])))
            .toBe(width_for(NAME, 30));
    });

    it('goes on past rows without a cell until every column is full', () => {
        const the_variables = [variable('full'), variable('late')];
        const the_rows: CellValue[][] = [
            ...Array.from({ length: 60 }, () => [text_cell(1)]),
            [text_cell(30), text_cell(30)],
        ];
        expect(collect_sampled_value_width_hints(
            metadata_for(the_variables), new Map([[0, the_rows]]), true, true
        )).toEqual({
            full: width_for(the_variables[0], 1),
            late: width_for(the_variables[1], 30),
        });
    });
});

describe('data-browser sampled width hints: work per page arrival', () => {
    const PAGE_ROWS = 200;

    /** Cells read by one call, with the same `cell` in every row. */
    function cells_read(page_count: number, cells: CellValue[]): number {
        let my_reads = 0;
        const my_row = new Proxy(cells, {
            get(my_target, my_key, my_receiver) {
                if (typeof my_key === 'string' && /^\d+$/.test(my_key)) {
                    my_reads++;
                }
                return Reflect.get(my_target, my_key, my_receiver);
            },
        });
        const my_page: CellValue[][] = new Array(PAGE_ROWS).fill(my_row);
        const my_pages: Pages = new Map();
        for (let i = 0; i < page_count; i++) {
            my_pages.set(i * PAGE_ROWS, my_page);
        }
        collect_sampled_value_width_hints(
            metadata_for(cells.map((_, i) => variable(`v${i}`))),
            my_pages, true, true
        );
        return my_reads;
    }

    // Every kind of cell the host sends counts as a sample, so a column
    // with nothing in it does not keep the walk going.
    const THE_ROWS: [string, CellValue[]][] = [
        ['values', [{ raw: 1 }, { raw: 'text' }]],
        ['a column that is all missing', [
            { raw: 1 }, { raw: null, missing_type: '.' },
        ]],
        ['a column of empty strings', [{ raw: 1 }, { raw: '' }]],
        ['strLs not read yet', [{ raw: 1 }, { raw: null, pending: true }]],
    ];

    for (const [my_name, my_cells] of THE_ROWS) {
        it(`does not grow with the pages loaded: ${my_name}`, () => {
            const my_expected = SAMPLES_PER_VARIABLE * my_cells.length;
            for (const my_page_count of [1, 2, 50]) {
                expect(cells_read(my_page_count, my_cells))
                    .toBe(my_expected);
            }
        });
    }
});

describe('data-browser sampled width hints: same as walking every row', () => {
    const arbitrary_text = fc.integer({ min: 0, max: 40 })
        .map(my_length => 'x'.repeat(my_length));

    const arbitrary_cell: fc.Arbitrary<CellValue> = fc.oneof(
        arbitrary_text.map(raw => ({ raw })),
        fc.record({
            raw: fc.integer({ min: 0, max: 3 }),
            raw_display: arbitrary_text,
            formatted_display: arbitrary_text,
        }),
        fc.record({
            raw: fc.integer({ min: 0, max: 3 }),
            label_display: arbitrary_text,
        }),
        fc.constantFrom<CellValue>(
            { raw: null, missing_type: '.' },
            { raw: null, missing_type: '.a' },
            { raw: null, pending: true },
            { raw: 'cut', truncated: true }
        )
    );

    const arbitrary_variables = fc.array(
        fc.record({
            type: fc.constantFrom('double', 'str12', 'strL'),
            format: fc.constantFrom('%9.0g', '%td', '%9s'),
            label: arbitrary_text,
            has_value_labels: fc.boolean(),
            value_labels: fc.option(
                fc.dictionary(
                    fc.constantFrom('0', '1', '2', '3'),
                    arbitrary_text
                ),
                { nil: undefined }
            ),
        }),
        { minLength: 0, maxLength: 4 }
    );

    /**
     * What can happen between two calls: a page arrives or is replaced
     * (a refetch, or strLs filled in), a sort, filter or refresh drops
     * the pages, or labels or formats are switched.
     */
    const arbitrary_step = fc.oneof(
        {
            weight: 6,
            arbitrary: fc.record({
                kind: fc.constant('page' as const),
                page: fc.integer({ min: 0, max: 5 }),
                rows: fc.array(
                    // Short rows leave a column without a cell.
                    fc.array(arbitrary_cell, { minLength: 0, maxLength: 4 }),
                    { minLength: 0, maxLength: 20 }
                ),
            }),
        },
        {
            weight: 1,
            arbitrary: fc.record({
                kind: fc.constantFrom(
                    'drop_pages' as const,
                    'labels' as const,
                    'formats' as const
                ),
            }),
        }
    );

    it('after every page, reset and display change', () => {
        fc.assert(fc.property(
            arbitrary_variables,
            fc.boolean(),
            fc.array(arbitrary_step, { minLength: 1, maxLength: 12 }),
            (my_shapes, repeat_a_name, the_steps) => {
                // A damaged file can repeat a name; those columns share
                // one set of samples.
                const my_metadata = metadata_for(my_shapes.map(
                    (my_shape, i) => variable(
                        repeat_a_name && i === 1 ? 'v0' : `v${i}`,
                        my_shape
                    )
                ));
                let my_pages: Pages = new Map();
                let show_labels = true;
                let show_formats = true;
                for (const my_step of the_steps) {
                    if (my_step.kind === 'page') {
                        my_pages = new Map(my_pages);
                        my_pages.set(my_step.page * 20, my_step.rows);
                    } else if (my_step.kind === 'drop_pages') {
                        my_pages = new Map();
                    } else if (my_step.kind === 'labels') {
                        show_labels = !show_labels;
                    } else {
                        show_formats = !show_formats;
                    }
                    expect(collect_sampled_value_width_hints(
                        my_metadata, my_pages, show_labels, show_formats
                    )).toEqual(hints_from_every_row(
                        my_metadata, my_pages, show_labels, show_formats
                    ));
                }
            }
        ), { numRuns: 300 });
    });
});
