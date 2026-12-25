import { describe, expect, it, mock } from 'bun:test';
import { column_of, miss } from './cells';
import { build_cell_value } from '../../../client/src/data-browser/cell-format';
import {
    build_grid_columns,
    clamp_column_width,
    collect_sampled_value_width_hints,
    compute_default_column_width,
    compute_header_width_px,
    compute_sampled_value_width_px,
    describe_browser_row_count,
    describe_restore_message,
    describe_subset,
    describe_visible_rows,
    get_cell_display_value,
    get_variable_header_subtitle,
    get_variable_header_tooltip,
    get_needed_page_starts,
    MAX_COLUMN_WIDTH_PX,
    merge_persisted_and_default_widths,
    MIN_COLUMN_WIDTH_PX,
} from '../../../client/src/data-browser/webview/grid-model';
import { VSCODE_MOCK_SHARED_EXPORTS } from '../../vscode-mock-shared-exports';

describe('build_cell_value', () => {
    it('preserves exact missing markers', () => {
        const my_cell = build_cell_value(
            miss('.a'),
            {
                type: 'double',
                format: '%9.0g',
                value_label_name: '',
            }
        );

        expect(my_cell.raw).toBeNull();
        expect(my_cell.missing_type).toBe('.a');
        // The grid shows the code itself; no copies of it are sent.
        expect(get_cell_display_value(my_cell, false, true)).toBe('.a');
        expect(get_cell_display_value(my_cell, false, false)).toBe('.a');
        expect(my_cell.raw_display).toBeUndefined();
    });

    it('looks up value label for extended missing values', () => {
        // 2147483622 = 0x7fffffe6 = Stata's int encoding for .a
        const my_table = new Map<number, string>([
            [2147483622, 'Not applicable'],
        ]);
        const my_cell = build_cell_value(
            miss('.a'),
            {
                type: 'double',
                format: '%9.0g',
                value_label_name: 'reason_lbl',
            },
            my_table
        );

        expect(my_cell.raw).toBeNull();
        expect(my_cell.missing_type).toBe('.a');
        expect(my_cell.label_display).toBe('Not applicable');
    });

    it('can leave labels to the webview, which looks them up', () => {
        const my_table = new Map<number, string>([
            [1, 'Foreign'],
            [2147483622, 'Not applicable'],
        ]);
        const my_variable = {
            type: 'byte',
            format: '%9.0g',
            value_label_name: 'foreign_lbl',
        };
        const my_shipped = { '1': 'Foreign', '2147483622': 'Not applicable' };
        const my_value = build_cell_value(1, my_variable, my_table, false);
        const my_missing = build_cell_value(
            miss('.a'), my_variable, my_table, false
        );
        expect(my_value).toEqual({ raw: 1 });
        expect(my_missing).toEqual({ raw: null, missing_type: '.a' });
        expect(get_cell_display_value(my_value, true, true, my_shipped))
            .toBe('Foreign');
        expect(get_cell_display_value(my_missing, true, true, my_shipped))
            .toBe('Not applicable');
        expect(get_cell_display_value(my_value, false, true, my_shipped))
            .toBe('1');
    });

    it('sends a formatted display only where it differs from the value', () => {
        const my_plain = build_cell_value(
            42, { type: 'double', format: '%9.0g', value_label_name: '' }
        );
        expect(my_plain).toEqual({ raw: 42 });
        const my_date = build_cell_value(
            21521, { type: 'long', format: '%td', value_label_name: '' }
        );
        expect(my_date).toEqual({ raw: 21521, formatted_display: '2018-12-03' });
        expect(get_cell_display_value(my_date, false, false)).toBe('21521');
    });

    it('preserves raw, formatted, and labeled views', () => {
        const my_table = new Map<number, string>([
            [1, 'Foreign'],
        ]);
        const my_cell = build_cell_value(
            1,
            {
                type: 'byte',
                format: '%9.0g',
                value_label_name: 'foreign_lbl',
            },
            my_table
        );

        expect(my_cell.raw).toBe(1);
        expect(get_cell_display_value(my_cell, false, false)).toBe('1');
        expect(get_cell_display_value(my_cell, false, true)).toBe('1');
        expect(my_cell.label_display).toBe('Foreign');
    });
});

describe('grid-model helpers', () => {
    it('picks the visible display in the correct precedence order', () => {
        expect(get_cell_display_value({
            raw: null,
            raw_display: '.z',
            formatted_display: '.z',
            missing_type: '.z',
        }, true, true)).toBe('.z');

        // labeled missing shows label when show_labels=true
        expect(get_cell_display_value({
            raw: null,
            raw_display: '.a',
            formatted_display: '.a',
            label_display: 'Not applicable',
            missing_type: '.a',
        }, true, true)).toBe('Not applicable');

        // labeled missing shows missing type when show_labels=false
        expect(get_cell_display_value({
            raw: null,
            raw_display: '.a',
            formatted_display: '.a',
            label_display: 'Not applicable',
            missing_type: '.a',
        }, false, true)).toBe('.a');

        expect(get_cell_display_value({
            raw: 1,
            raw_display: '1',
            formatted_display: '1.00',
            label_display: 'Foreign',
        }, true, true)).toBe('Foreign');

        expect(get_cell_display_value({
            raw: 1,
            raw_display: '1',
            formatted_display: '1.00',
            label_display: 'Foreign',
        }, false, true)).toBe('1.00');

        expect(get_cell_display_value({
            raw: 1,
            raw_display: '1',
            formatted_display: '1.00',
            label_display: 'Foreign',
        }, false, false)).toBe('1');
    });

    it('formats visible row counts', () => {
        expect(describe_visible_rows(1000, 0, 50))
            .toBe('Showing 1-50 of 1,000');
    });

    it('routes missing metadata to the loading row-count label', () => {
        expect(describe_browser_row_count(null, undefined, 0, 0))
            .toBe('Loading…');
    });

    it('words the restore message by which prefs apply', () => {
        expect(describe_restore_message(true, true))
            .toBe('Applying your saved sort & filter…');
        expect(describe_restore_message(true, false))
            .toBe('Applying your saved sort…');
        expect(describe_restore_message(false, true))
            .toBe('Applying your saved filter…');
    });

    it('exposes variable labels for header subtitles', () => {
        expect(get_variable_header_subtitle({
            name: 'foreign',
            type: 'byte',
            format: '%9.0g',
            label: 'Car origin',
            has_value_labels: true,
        })).toBe('Car origin');

        expect(build_grid_columns({
            type: 'metadata',
            nobs: 1,
            variables: [{
                name: 'foreign',
                type: 'byte',
                format: '%9.0g',
                label: 'Car origin',
                has_value_labels: true,
            }],
            name: 'auto',
            dataset_key: '/tmp/auto.dta',
        }, {})[0]?.variable_label).toBe('Car origin');

        expect(get_variable_header_tooltip({
            name: 'foreign',
            type: 'byte',
            format: '%9.0g',
            label: 'Car origin',
            has_value_labels: true,
        })).toBe('Car origin');
    });

    it('returns null when metadata is missing or not subsetted', () => {
        expect(describe_subset(null)).toBeNull();
        expect(describe_subset({
            type: 'metadata',
            nobs: 10,
            variables: [],
            name: 'auto',
            dataset_key: '/tmp/auto.dta',
            schema_hash: 'h',
            subsetted: false,
        })).toBeNull();
    });

    it('describes the subset conditions when subsetted', () => {
        expect(describe_subset({
            type: 'metadata',
            nobs: 10,
            variables: [],
            name: 'auto',
            dataset_key: '/tmp/auto.dta',
            schema_hash: 'h',
            subsetted: true,
            varlist: ['make', 'price'],
            if_condition: 'foreign == 1',
            in_condition: '1/10',
        })).toBe(
            'Subsetted (vars: make, price; if foreign == 1; in 1/10)'
        );
    });

    it('falls back to a bare label when subsetted with no conditions', () => {
        expect(describe_subset({
            type: 'metadata',
            nobs: 10,
            variables: [],
            name: 'auto',
            dataset_key: '/tmp/auto.dta',
            schema_hash: 'h',
            subsetted: true,
        })).toBe('Subsetted');
    });

    it('normalizes row requests to page starts', () => {
        expect(get_needed_page_starts(10, 450))
            .toEqual([0, 200, 400]);
    });

    it('builds explicit widths and prefers persisted widths by variable name', () => {
        const my_columns = build_grid_columns({
            type: 'metadata',
            nobs: 1,
            variables: [{
                name: 'foreign',
                type: 'byte',
                format: '%9.0g',
                label: 'Car origin',
                has_value_labels: true,
            }],
            name: 'auto',
            dataset_key: '/tmp/auto.dta',
        }, {
            foreign: 222,
        });

        expect(my_columns[0]?.width).toBe(222);
    });

    it('computes header widths from the longer of name or label', () => {
        expect(compute_header_width_px({
            name: 'x',
            type: 'str10',
            format: '%9s',
            label: 'Long descriptive label',
            has_value_labels: false,
        })).toBeGreaterThan(compute_header_width_px({
            name: 'x',
            type: 'str10',
            format: '%9s',
            label: '',
            has_value_labels: false,
        }));
    });

    it('computes sampled widths from the longest sample and clamps them', () => {
        expect(compute_sampled_value_width_px({
            name: 'make',
            type: 'str18',
            format: '%18s',
            label: '',
            has_value_labels: false,
        }, ['short', 'significantly longer sample'])).toBeGreaterThan(
            compute_sampled_value_width_px({
                name: 'make',
                type: 'str18',
                format: '%18s',
                label: '',
                has_value_labels: false,
            }, ['short'])
        );

        expect(compute_sampled_value_width_px({
            name: 'make',
            type: 'strL',
            format: '%9s',
            label: '',
            has_value_labels: false,
        }, ['x'.repeat(400)])).toBe(MAX_COLUMN_WIDTH_PX);
    });

    it('computes default widths from sampled labels and formats', () => {
        const my_metadata = {
            type: 'metadata' as const,
            nobs: 2,
            variables: [{
                name: 'foreign',
                type: 'byte',
                format: '%9.0g',
                label: 'Car origin',
                has_value_labels: true,
            }],
            name: 'auto',
            dataset_key: '/tmp/auto.dta',
        };

        const my_pages = new Map([
            [0, [[{
                raw: 1,
                raw_display: '1',
                formatted_display: '1',
                label_display: 'Domestic/Imported',
            }], [{
                raw: 0,
                raw_display: '0',
                formatted_display: '0',
                label_display: 'Domestic',
            }]]],
        ]);

        const my_label_widths =
            collect_sampled_value_width_hints(
                my_metadata,
                my_pages,
                true,
                true
            );
        const my_raw_widths =
            collect_sampled_value_width_hints(
                my_metadata,
                my_pages,
                false,
                false
            );

        expect(my_label_widths.foreign)
            .toBeGreaterThan(my_raw_widths.foreign);
    });

    it('merges persisted widths over sampled defaults and falls back to computed defaults', () => {
        const my_metadata = {
            type: 'metadata' as const,
            nobs: 1,
            variables: [{
                name: 'make',
                type: 'str18',
                format: '%18s',
                label: '',
                has_value_labels: false,
            }, {
                name: 'price',
                type: 'double',
                format: '%9.0g',
                label: '',
                has_value_labels: false,
            }],
            name: 'auto',
            dataset_key: '/tmp/auto.dta',
        };

        const my_merged = merge_persisted_and_default_widths(
            my_metadata,
            { price: 180 },
            { make: 140 }
        );

        expect(my_merged.price).toBe(180);
        expect(my_merged.make).toBe(140);
        expect(my_merged.make).toBeGreaterThanOrEqual(
            MIN_COLUMN_WIDTH_PX
        );
    });

    it('clamps invalid widths to the supported range', () => {
        expect(clamp_column_width(10)).toBe(MIN_COLUMN_WIDTH_PX);
        expect(clamp_column_width(1000)).toBe(MAX_COLUMN_WIDTH_PX);
        expect(clamp_column_width(undefined)).toBe(150);
    });

    it('falls back to header widths when no samples are available', () => {
        const my_variable = {
            name: 'long_variable_name',
            type: 'str10',
            format: '%9s',
            label: '',
            has_value_labels: false,
        };

        expect(compute_default_column_width(my_variable, []))
            .toBe(compute_header_width_px(my_variable));
    });
});

mock.module('vscode', () => ({
    ...VSCODE_MOCK_SHARED_EXPORTS,
    workspace: {
        getConfiguration: () => ({
            get: (_key: string, default_value: unknown) => default_value,
        }),
    },
    window: {
        showErrorMessage: () => undefined,
    },
    env: {
        clipboard: {
            writeText: async (text: string) => {
                the_clipboard_writes.push(text);
            },
        },
    },
}));

/** What the panel put on the clipboard, in order. */
const the_clipboard_writes: string[] = [];

type PostedMessage = {
    type: string;
    col_index?: number;
    bins?: unknown[];
};

type HistogramPanelHarness = {
    panel_like: any;
    posted: PostedMessage[];
    read_count: () => number;
};

async function make_histogram_panel(
    variable: {
        name: string;
        type: string;
        format: string;
        value_label_name: string;
    },
    values_or_error: number[] | Error,
    value_label_tables: Map<string, Map<number, string>> = new Map()
): Promise<HistogramPanelHarness> {
    const { DataBrowserPanel } = await import(
        '../../../client/src/data-browser/browser-panel'
    );
    const posted: PostedMessage[] = [];
    let read_count = 0;
    const panel_like: any = Object.create(DataBrowserPanel.prototype);
    panel_like.dta_file = {
        nvar: 1,
        variables: [variable],
        value_label_tables,
    };
    panel_like.histogram_cache = new Map();
    panel_like.panel = {
        webview: {
            postMessage: (message: PostedMessage) => {
                posted.push(message);
                return true;
            },
        },
    };
    // Histograms are computed by a job (in-process here, since no worker
    // bundle is configured) that reads the column through read_columns.
    panel_like.dta_file.read_columns = (indices: number[]) => {
        read_count += 1;
        if (values_or_error instanceof Error) {
            throw values_or_error;
        }
        return new Map([[indices[0], column_of(values_or_error)]]);
    };

    return {
        panel_like,
        posted,
        read_count: () => read_count,
    };
}

describe('DataBrowserPanel histogram requests', () => {
    it('lazily computes and caches a numeric histogram on request', async () => {
        const { panel_like, posted, read_count } =
            await make_histogram_panel({
                name: 'price',
                type: 'double',
                format: '%9.0g',
                value_label_name: '',
            }, [1, 2, 3, 4, 5]);

        await panel_like.handle_request_histogram({
            type: 'requestHistogram',
            col_index: 0,
        });
        await panel_like.handle_request_histogram({
            type: 'requestHistogram',
            col_index: 0,
        });

        expect(read_count()).toBe(1);
        expect(posted.length).toBe(2);
        expect(posted[0]?.type).toBe('histogramData');
        expect(posted[0]?.col_index).toBe(0);
        expect(posted[0]?.bins?.length).toBe(50);
        expect(posted[0]?.bins).toEqual(posted[1]?.bins);
        expect(
            (posted[0]?.bins ?? [])
                .reduce((sum, bin: any) => sum + bin.count, 0)
        ).toBe(5);
    });

    it('allows labelled numeric columns to use histogram brushes', async () => {
        const the_labels = new Map<string, Map<number, string>>([
            ['origin', new Map([
                [0, 'Domestic'],
                [1, 'Foreign'],
            ])],
        ]);
        const { panel_like, posted, read_count } =
            await make_histogram_panel({
                name: 'foreign',
                type: 'byte',
                format: '%9.0g',
                value_label_name: 'origin',
            }, [0, 1, 1], the_labels);

        await panel_like.handle_request_histogram({
            type: 'requestHistogram',
            col_index: 0,
        });

        expect(read_count()).toBe(1);
        expect(posted[0]?.bins?.length).toBe(50);
        expect(
            (posted[0]?.bins ?? [])
                .reduce((sum, bin: any) => sum + bin.count, 0)
        ).toBe(3);
    });

    it('replies with empty bins for out-of-range histogram requests', async () => {
        const { panel_like, posted, read_count } =
            await make_histogram_panel({
                name: 'price',
                type: 'double',
                format: '%9.0g',
                value_label_name: '',
            }, [1, 2, 3]);

        await panel_like.handle_request_histogram({
            type: 'requestHistogram',
            col_index: 99,
        });

        expect(posted).toEqual([{
            type: 'histogramData',
            col_index: 99,
            bins: [],
        }]);
        expect(read_count()).toBe(0);
    });

    it('does not scan non-numeric columns for histogram requests', async () => {
        const { panel_like, posted, read_count } =
            await make_histogram_panel({
                name: 'make',
                type: 'str18',
                format: '%18s',
                value_label_name: '',
            }, [1, 2, 3]);

        await panel_like.handle_request_histogram({
            type: 'requestHistogram',
            col_index: 0,
        });

        expect(read_count()).toBe(0);
        expect(posted).toEqual([{
            type: 'histogramData',
            col_index: 0,
            bins: [],
        }]);
    });

    it('settles scan failures with an empty histogram reply', async () => {
        const { panel_like, posted } = await make_histogram_panel({
            name: 'price',
            type: 'double',
            format: '%9.0g',
            value_label_name: '',
        }, new Error('decode failed'));

        await expect(panel_like.handle_request_histogram({
            type: 'requestHistogram',
            col_index: 0,
        })).resolves.toBeUndefined();

        expect(posted).toEqual([{
            type: 'histogramData',
            col_index: 0,
            bins: [],
        }]);
    });
});

type CopyRowsReply = {
    type: string;
    request_id?: string;
    rows?: unknown[][] | null;
    message?: string;
};

async function make_copy_panel(): Promise<{
    panel_like: any;
    posted: CopyRowsReply[];
    the_reads: unknown[];
}> {
    const { DataBrowserPanel } = await import(
        '../../../client/src/data-browser/browser-panel'
    );
    const posted: CopyRowsReply[] = [];
    const the_reads: unknown[] = [];
    const panel_like: any = Object.create(DataBrowserPanel.prototype);
    panel_like.disposed = false;
    panel_like.file_changed = false;
    panel_like.generation = 3;
    panel_like.copy_seq = 0;
    panel_like.webview_copy = null;
    panel_like.view_generation = 0;
    panel_like.effective_perm = new Uint32Array([4, 3, 2, 1, 0]);
    panel_like.panel = {
        webview: {
            postMessage: (message: CopyRowsReply) => {
                posted.push(message);
                return true;
            },
        },
    };
    // Columns [1, 3): column 2 is a strL whose cells come later.
    panel_like.reader = {
        read_page: async (rows: unknown, col_start: number, col_end: number) => {
            the_reads.push({ rows, col_start, col_end });
            return {
                rows: [
                    [{ raw: 'a' }, { raw: null, pending: true }],
                    [{ raw: 'b' }, { raw: null, pending: true }],
                ],
                rest: Promise.resolve({
                    columns: [2],
                    rows: [[{ raw: 'long a' }], [{ raw: 'long b' }]],
                }),
            };
        },
    };
    return { panel_like, posted, the_reads };
}

describe('DataBrowserPanel rows read for a copy', () => {
    it('reads rows in the order shown, waiting for their strLs', async () => {
        const { panel_like, posted, the_reads } = await make_copy_panel();
        await panel_like.handle_copy_rows({
            type: 'requestCopyRows', request_id: 'copy-0',
            start: 1, count: 2, col_start: 1, col_end: 3,
        });
        expect(the_reads).toEqual([{
            rows: { rows: new Uint32Array([3, 2]) }, col_start: 1, col_end: 3,
        }]);
        expect(posted).toEqual([{
            type: 'copyRows',
            request_id: 'copy-0',
            rows: [
                [{ raw: 'a' }, { raw: 'long a' }],
                [{ raw: 'b' }, { raw: 'long b' }],
            ],
            view_generation: 0,
        }]);
    });

    it('reads nothing for a copy if the order changes meanwhile', async () => {
        const { panel_like, posted } = await make_copy_panel();
        const my_read = panel_like.reader.read_page;
        panel_like.reader.read_page = async (...args: unknown[]) => {
            panel_like.generation += 1;
            return my_read(...args);
        };
        await panel_like.handle_copy_rows({
            type: 'requestCopyRows', request_id: 'copy-1',
            start: 0, count: 2, col_start: 1, col_end: 3,
        });
        expect(posted).toHaveLength(1);
        expect(posted[0].rows).toBeNull();
        expect(posted[0].message).toContain('changed');
    });
});

describe('DataBrowserPanel Copy Column', () => {
    it('writes nothing if a later copy came while it ran', async () => {
        const { panel_like } = await make_copy_panel();
        panel_like.dta_file = { variables: [{ name: 'make' }] };
        let finish: () => void = () => undefined;
        const my_gate = new Promise<void>(resolve => {
            finish = resolve;
        });
        panel_like.run_job = async () => {
            await my_gate;
            return { kind: 'copy', text: 'whole column' };
        };
        the_clipboard_writes.length = 0;
        const my_copy = panel_like.handle_copy_column(0, true, true);
        // The user copies a cell meanwhile.
        await panel_like.handle_message({ type: 'copyStarted', copy_id: 1 });
        finish();
        await my_copy;
        expect(the_clipboard_writes).toEqual([]);

        const my_second = panel_like.handle_copy_column(0, true, true);
        await my_second;
        expect(the_clipboard_writes).toEqual(['whole column']);
    });

    it('wins over an earlier keyboard copy still reading its rows', async () => {
        const { panel_like } = await make_copy_panel();
        panel_like.dta_file = { variables: [{ name: 'make' }] };
        panel_like.run_job = async () => ({
            kind: 'copy', text: 'NEW COLUMN',
        });
        the_clipboard_writes.length = 0;
        // A keyboard copy of a selection with a row not loaded: it
        // starts, then reads the row from the host...
        await panel_like.handle_message({ type: 'copyStarted', copy_id: 1 });
        // ...while the user picks Copy Column, which finishes first.
        await panel_like.handle_message({
            type: 'copyColumn', col_index: 0,
            show_labels: true, show_formats: true,
        });
        // The keyboard copy's text arrives last.
        await panel_like.handle_message({
            type: 'copyText', copy_id: 1, text: 'OLD SELECTION',
            is_whole: true,
        });
        expect(the_clipboard_writes).toEqual(['NEW COLUMN']);
    });

    it('yields to a later keyboard copy that finishes first', async () => {
        const { panel_like } = await make_copy_panel();
        panel_like.dta_file = { variables: [{ name: 'make' }] };
        let finish: () => void = () => undefined;
        const my_gate = new Promise<void>(resolve => {
            finish = resolve;
        });
        panel_like.run_job = async () => {
            await my_gate;
            return { kind: 'copy', text: 'OLD COLUMN' };
        };
        the_clipboard_writes.length = 0;
        const my_column = panel_like.handle_copy_column(0, true, true);
        await panel_like.handle_message({ type: 'copyStarted', copy_id: 7 });
        await panel_like.handle_message({
            type: 'copyText', copy_id: 7, text: 'NEW SELECTION',
            is_whole: true,
        });
        finish();
        await my_column;
        expect(the_clipboard_writes).toEqual(['NEW SELECTION']);
    });

    it('writes only the latest of two keyboard copies', async () => {
        const { panel_like } = await make_copy_panel();
        the_clipboard_writes.length = 0;
        await panel_like.handle_message({ type: 'copyStarted', copy_id: 1 });
        await panel_like.handle_message({ type: 'copyStarted', copy_id: 2 });
        await panel_like.handle_message({
            type: 'copyText', copy_id: 2, text: 'second', is_whole: true,
        });
        await panel_like.handle_message({
            type: 'copyText', copy_id: 1, text: 'first', is_whole: true,
        });
        expect(the_clipboard_writes).toEqual(['second']);
    });
});

describe('DataBrowserPanel column tiles', () => {
    /** 6 variables; 2 and 4 are strLs. */
    async function make_tile_panel() {
        const { panel_like, posted } = await make_copy_panel();
        const the_lengths_read: unknown[] = [];
        panel_like.effective_perm = null;
        panel_like.sidecar = { name: 'survey' };
        panel_like.dta_file = {
            nvar: 6, is_strl: (my_col: number) => my_col === 2 || my_col === 4,
        };
        panel_like.reader.read_text_lengths = async (
            rows: unknown, columns: number[]
        ) => {
            the_lengths_read.push({ rows, columns });
            return [0, 1, 2, 3].map(() => columns.map(() => 5));
        };
        return { panel_like, posted: posted as any[], the_lengths_read };
    }

    it('names the variables of cells it could not read', async () => {
        const { panel_like, posted } = await make_tile_panel();
        panel_like.reader.read_page = async () => ({
            rows: [[{ raw: 1 }, { raw: null, pending: true }]],
            rest: Promise.reject(new Error('EIO')),
        });
        await panel_like.handle_row_request({
            type: 'requestRows', start: 0, count: 1,
            columns: [1, 4], request_id: 'tiles_1',
        });
        expect(posted.map(my_m => my_m.type)).toEqual(['rowData', 'rowCells']);
        expect(posted[1].columns).toEqual([4]);
        expect(posted[1].rows[0][0].raw_display).toBe('(unreadable)');
    });

    it('answers a page of tiles it could not read', async () => {
        const { panel_like, posted } = await make_tile_panel();
        panel_like.reader.read_page = async () => {
            throw new Error('EIO');
        };
        const my_request = { type: 'requestRows', start: 13, count: 13 };
        await panel_like.handle_row_request({
            ...my_request, columns: [1], request_id: 'tiles_1',
        });
        expect(posted).toEqual([{
            type: 'rowsStale', start: 13, request_id: 'tiles_1', failed: true,
        }]);
        // A request for whole rows gets no answer, as before.
        await panel_like.handle_row_request({
            ...my_request, request_id: 'req_1',
        });
        expect(posted).toHaveLength(1);
    });

    it('measures texts in the order shown, strLs last', async () => {
        const { panel_like, posted, the_lengths_read } =
            await make_tile_panel();
        panel_like.effective_perm = new Uint32Array([4, 3, 2, 1, 0]);
        await panel_like.handle_message({
            type: 'requestTextLengths', request_id: 'widths-0',
            start: 1, count: 3,
        });
        const rows = { rows: new Uint32Array([3, 2, 1]) };
        expect(the_lengths_read).toEqual([
            { rows, columns: [0, 1, 3, 5] },
            { rows, columns: [2, 4] },
        ]);
        expect(posted.map(my_m => [my_m.type, my_m.request_id, my_m.columns]))
            .toEqual([
                ['textLengths', 'widths-0', [0, 1, 3, 5]],
                ['textLengths', 'widths-0', [2, 4]],
            ]);
    });

    it('sends no lengths measured in an order no longer shown', async () => {
        const { panel_like, posted, the_lengths_read } =
            await make_tile_panel();
        const my_read = panel_like.reader.read_text_lengths;
        panel_like.reader.read_text_lengths = async (...the_args: any[]) => {
            const my_lengths = await my_read(...the_args);
            panel_like.view_generation += 1;
            return my_lengths;
        };
        await panel_like.handle_message({
            type: 'requestTextLengths', request_id: 'widths-0',
            start: 0, count: 24,
        });
        expect(the_lengths_read).toHaveLength(1);
        expect(posted).toEqual([]);
    });
});
