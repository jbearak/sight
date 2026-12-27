import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import * as fc from 'fast-check';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { VSCODE_MOCK_SHARED_EXPORTS } from '../../vscode-mock-shared-exports';

// vscode is mocked so browser-panel can be imported headless.
const the_clipboard: string[] = [];
mock.module('vscode', () => ({
    ...VSCODE_MOCK_SHARED_EXPORTS,
    env: {
        clipboard: {
            writeText: async (text: string) => {
                the_clipboard.push(text);
            },
        },
    },
    workspace: {
        getConfiguration: () => ({
            get: (_key: string, default_value: unknown) => default_value,
        }),
    },
    window: {
        showErrorMessage: () => undefined,
        showWarningMessage: () => undefined,
    },
}));

import { make_fixture } from '../../../scripts/bench-data-browser/make-fixtures';
import { compute_default_column_width } from '../../../client/src/data-browser/webview/grid-model';
import {
    open_app,
    type AppHarness,
    type AppOptions,
} from './app-harness/open-app';

/**
 * A file with many variables is read in column tiles (column-tiles.ts).
 * These tests run the webview and the host panel together, on 1,000
 * rows of the wide benchmark fixture: 500 variables, with labels,
 * coded missing values, strN and long strLs.
 */

const READER_PATH = path.resolve(
    import.meta.dir,
    '../../../client/src/data-browser/row-reader-worker.ts'
);
const COLUMN_COUNT = 500;
/** Its first strL: grid column of `open1`. */
const FIRST_STRL = COLUMN_COUNT - 5;

let the_dir = '';
let the_path = '';

beforeAll(() => {
    the_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sight-tiles-'));
    the_path = make_fixture(the_dir, 'wide', 0.001);
});

afterAll(() => {
    // Windows can't delete the files until the panels let go of them.
    fs.rmSync(the_dir, {
        recursive: true, force: true, maxRetries: 20, retryDelay: 100,
    });
});

async function with_app<T>(
    options: Partial<AppOptions>,
    use: (app: AppHarness) => Promise<T>
): Promise<T> {
    const my_app = await open_app({
        path: the_path, clipboard: the_clipboard, ...options,
    });
    try {
        return await use(my_app);
    } finally {
        await my_app.close();
    }
}

function sort_by(col_index: number, direction: 'asc' | 'desc') {
    return {
        type: 'setSort', keys: [{ col_index, direction }], labels_on: true,
    };
}

function filter_on(col_index: number | null) {
    return {
        type: 'setFilters',
        labels_on: true,
        entries: col_index === null ? [] : [{
            id: 'f', col_index, predicate: { kind: 'isNotEmpty' },
            enabled: true, include_missing: false,
        }],
    };
}

const cells_sent = (app: AppHarness): number => app.received
    .filter(my_message => my_message.type === 'rowData')
    .reduce((my_sum, my_message) =>
        my_sum + my_message.rows.length * (my_message.rows[0]?.length ?? 0), 0);

const page_requests = (app: AppHarness): any[] => app.sent.filter(
    my_message => my_message.type === 'requestRows' && my_message.columns
);

type Step =
    | { kind: 'scroll'; row: number }
    | { kind: 'scroll_x'; x_px: number }
    | { kind: 'resize'; width_px: number; rows: number }
    | { kind: 'click'; text: string }
    | { kind: 'toggle_column'; col: number }
    | { kind: 'sort'; col: number; direction: 'asc' | 'desc' }
    | { kind: 'filter'; col: number | null }
    | { kind: 'copy'; x: number; y: number; width: number; height: number }
    | { kind: 'copy_row'; row: number }
    | { kind: 'rest' };

/** Do `steps`, then report everything the user could see. */
async function run(
    app: AppHarness,
    steps: readonly Step[]
): Promise<unknown[]> {
    const the_results: unknown[] = [];
    for (const my_step of steps) {
        switch (my_step.kind) {
            case 'scroll':
                await app.scroll_to({ row: my_step.row });
                break;
            case 'scroll_x':
                await app.scroll_to({ x_px: my_step.x_px });
                break;
            case 'resize':
                await app.resize(my_step);
                break;
            case 'click':
                // Labels applies a filter or sort on labels again.
                await app.click(my_step.text);
                await app.settle();
                break;
            case 'toggle_column': {
                await app.click('Columns');
                const my_name = app.panel.dta_file.variables[my_step.col].name;
                await app.click(my_name);
                await app.click('Columns');
                break;
            }
            case 'sort':
                // A new order samples widths where the grid is when it
                // lands, so let it land before the next scroll.
                await app.host(sort_by(my_step.col, my_step.direction));
                await app.settle();
                break;
            case 'filter':
                await app.host(filter_on(my_step.col));
                await app.settle();
                break;
            case 'copy':
            case 'copy_row': {
                await app.settle();
                const { rows } = app.screen();
                if (rows === 0) break;
                if (my_step.kind === 'copy_row') {
                    await app.select_rows(my_step.row % rows, 1);
                } else {
                    const my_y = my_step.y % rows;
                    await app.select({
                        x: my_step.x, y: my_y, width: my_step.width,
                        height: Math.min(my_step.height, rows - my_y),
                    });
                }
                the_results.push(await app.copy());
                break;
            }
            case 'rest':
                await app.settle();
                break;
        }
    }
    await app.settle();
    const { region, rows, cells, widths } = app.screen();
    the_results.push({ region, rows, cells, widths });
    return the_results;
}

describe('data browser with column tiles: same as whole rows', () => {
    const arbitrary_col = fc.integer({ min: 0, max: COLUMN_COUNT - 1 });
    const arbitrary_step: fc.Arbitrary<Step> = fc.oneof(
        { weight: 4, arbitrary: fc.record({
            kind: fc.constant('scroll' as const),
            row: fc.integer({ min: 0, max: 999 }),
        }) },
        { weight: 4, arbitrary: fc.record({
            kind: fc.constant('scroll_x' as const),
            x_px: fc.integer({ min: 0, max: 110_000 }),
        }) },
        { weight: 1, arbitrary: fc.record({
            kind: fc.constant('resize' as const),
            width_px: fc.integer({ min: 300, max: 3000 }),
            // Below 14 rows a screen holds fewer rows than are sampled.
            rows: fc.integer({ min: 14, max: 70 }),
        }) },
        { weight: 1, arbitrary: fc.record({
            kind: fc.constant('click' as const),
            text: fc.constantFrom('Labels', 'Formats'),
        }) },
        { weight: 1, arbitrary: fc.record({
            kind: fc.constant('toggle_column' as const), col: arbitrary_col,
        }) },
        { weight: 2, arbitrary: fc.record({
            kind: fc.constant('sort' as const),
            col: arbitrary_col,
            direction: fc.constantFrom('asc' as const, 'desc' as const),
        }) },
        { weight: 1, arbitrary: fc.record({
            kind: fc.constant('filter' as const),
            col: fc.option(arbitrary_col, { nil: null }),
        }) },
        { weight: 1, arbitrary: fc.record({
            kind: fc.constant('copy' as const),
            x: fc.integer({ min: 0, max: 400 }),
            y: fc.integer({ min: 0, max: 999 }),
            width: fc.integer({ min: 1, max: 80 }),
            height: fc.integer({ min: 1, max: 150 }),
        }) },
        { weight: 1, arbitrary: fc.record({
            kind: fc.constant('copy_row' as const),
            row: fc.integer({ min: 0, max: 999 }),
        }) },
        { weight: 2, arbitrary: fc.record({
            kind: fc.constant('rest' as const),
        }) }
    );

    it('after any mix of scrolls, sorts, filters, switches and copies', async () => {
        await fc.assert(fc.asyncProperty(
            fc.array(arbitrary_step, { minLength: 1, maxLength: 10 }),
            async the_steps => {
                const my_tiled = await with_app(
                    {}, my_app => run(my_app, the_steps)
                );
                const my_whole = await with_app(
                    { whole_rows: true }, my_app => run(my_app, the_steps)
                );
                expect(my_tiled).toEqual(my_whole);
            }
        ), { numRuns: 12 });
    }, 120_000);
});

describe('data browser with column tiles: widths and hidden columns', () => {
    const same_as_whole_rows = async (steps: Step[]): Promise<void> => {
        const my_tiled = await with_app({}, my_app => run(my_app, steps));
        const my_whole = await with_app(
            { whole_rows: true }, my_app => run(my_app, steps)
        );
        expect(my_tiled).toEqual(my_whole);
    };

    it('samples the top rows again after a scroll up in a new order', () =>
        same_as_whole_rows([
            { kind: 'scroll', row: 700 },
            { kind: 'sort', col: 450, direction: 'desc' },
            { kind: 'scroll', row: 400 },
            { kind: 'scroll', row: 0 },
        ]));

    it('loads columns that move into an unchanged region', () =>
        // q1 to q40 are all as wide as a column gets.
        same_as_whole_rows(Array.from({ length: 40 }, (_, i) => ({
            kind: 'toggle_column' as const, col: i + 1,
        }))));
});

describe('data browser: the widths it saves', () => {
    let measured: Record<string, number>;

    beforeAll(async () => {
        measured = await with_app({}, async my_app => my_app.screen().widths);
    });

    /** Resize a column; what is saved, less the width it was given. */
    async function save(
        app: AppHarness,
        name: string
    ): Promise<Record<string, number>> {
        await app.resize_column(name, 199);
        await app.settle();
        expect(app.screen().widths[name]).toBe(199);
        const { [name]: my_width, ...the_others } = app.sent.findLast(
            my_message => my_message.type === 'columnWidthsChanged').widths;
        expect(my_width).toBe(199);
        return the_others;
    }

    /** Every width in `saved` is the measured one. */
    function expect_measured(saved: Record<string, number>): void {
        expect(saved).toEqual(Object.fromEntries(
            Object.keys(saved).map(my_name => [my_name, measured[my_name]])
        ));
    }

    const without = (...the_types: string[]): Partial<AppOptions> => ({
        to_webview: (my_message, deliver) => {
            if (!the_types.includes(my_message.type)) deliver(my_message);
        },
    });

    it('leaves out columns it has yet to measure', async () => {
        const saved = await with_app(without('textLengths'), async my_app => {
            const my_saved = await save(my_app, 'q1');
            expect_measured(my_saved);
            // Those on screen are known from their cells.
            expect(my_saved).toHaveProperty('q2');
            return my_saved;
        });
        await with_app({
            to_webview: (my_message, deliver) => deliver(
                my_message.type === 'metadata'
                    ? { ...my_message, stored_column_widths: saved }
                    : my_message
            ),
        }, async my_app => {
            expect(my_app.screen().widths).toEqual(measured);
        });
    });

    it('leaves out every other column until the first rows arrive', () =>
        with_app({ whole_rows: true, ...without('rowData') }, async my_app => {
            expect(await save(my_app, 'q1')).toEqual({});
        }));

    it('leaves out strLs that are still being read', async () => {
        const the_app: { sent?: any[] } = {};
        await with_app({
            to_webview: (my_message, deliver) => {
                if (['textLengths', 'rowCells'].includes(my_message.type)) {
                    return;
                }
                if (my_message.type === 'rowData') {
                    const { columns } = the_app.sent?.find(my_request =>
                        my_request.request_id === my_message.request_id
                    ) ?? { columns: [] };
                    for (const my_row of my_message.rows) {
                        columns.forEach((my_col: number, j: number) => {
                            if (my_col >= FIRST_STRL) {
                                my_row[j] = { raw: null, pending: true };
                            }
                        });
                    }
                }
                deliver(my_message);
            },
        }, async my_app => {
            the_app.sent = my_app.sent;
            await my_app.scroll_to({ x_px: 1_000_000 });
            await my_app.settle();
            const { cells, region } = my_app.screen();
            expect(cells[0][FIRST_STRL - region!.x]).toBe('');
            const my_saved = await save(my_app, 'q1');
            expect_measured(my_saved);
            expect(Object.keys(my_saved).filter(my_name =>
                my_name.startsWith('open'))).toEqual([]);
        });
    });

    // `widths.constructor` is a function on any object.
    for (const my_types of [['textLengths'], []]) {
        const my_state = my_types.length ? 'not yet' : 'already';
        it(`handles a variable named constructor, ${my_state} measured`, () =>
            with_app({
                to_webview: (my_message, deliver) => {
                    if (my_types.includes(my_message.type)) return;
                    if (my_message.type === 'metadata') {
                        my_message.variables.find((my_variable: any) =>
                            my_variable.name === 'q300').name = 'constructor';
                    }
                    deliver(my_message);
                },
            }, async my_app => {
                expect(my_app.screen().widths.constructor)
                    .toBe(measured.q300);
                const my_saved = await save(my_app, 'q1');
                expect(Object.hasOwn(my_saved, 'constructor'))
                    .toBe(my_types.length === 0);
            }));
    }

    it('forgets the widths of the last file in the same panel', async () => {
        const my_other = path.join(the_dir, 'other.dta');
        fs.copyFileSync(the_path, my_other);
        let is_holding = false;
        await with_app({
            to_webview: (my_message, deliver) => {
                if (is_holding && my_message.type === 'textLengths') return;
                deliver(my_message);
            },
        }, async my_app => {
            await my_app.resize_column('q300', 199);
            await my_app.settle();
            is_holding = true;
            await my_app.panel.refresh({
                version: 1, uuid: 'other', name: 'other', dtapath: my_other,
                N: 0, k: 0, replace: false, subsetted: false,
            }, my_other);
            await my_app.settle();
            expect_measured(await save(my_app, 'q1'));
        });
    });
});

describe('data browser with column tiles: what it reads', () => {
    it('asks for the columns on screen, and whole rows ask for all', async () => {
        const my_whole = await with_app({ whole_rows: true }, async my_app => {
            await my_app.scroll_to({ row: 500 });
            await my_app.settle();
            return cells_sent(my_app);
        });
        await with_app({}, async my_app => {
            await my_app.scroll_to({ row: 500 });
            await my_app.settle();
            // The same rows, 32 of 500 columns.
            expect(cells_sent(my_app)).toBe(my_whole / COLUMN_COUNT * 32);
            // One request per page, however many tiles it lacks.
            const the_starts = page_requests(my_app).map(my_m => my_m.start);
            expect(new Set(the_starts).size).toBe(the_starts.length);
        });
    });

    it('asks for no tile twice, scrolling back and forth', async () => {
        await with_app({}, async my_app => {
            for (const x_px of [0, 9000, 0, 30_000, 9000]) {
                for (const row of [0, 300, 0]) {
                    await my_app.scroll_to({ row, x_px });
                    await my_app.settle();
                }
            }
            const the_cells = page_requests(my_app).flatMap(my_m =>
                my_m.columns.map((my_col: number) => `${my_m.start} ${my_col}`)
            );
            expect(new Set(the_cells).size).toBe(the_cells.length);
        });
    });

    it('measures the widths once, for any scroll down or across', async () => {
        await with_app({}, async my_app => {
            for (const row of [100, 600, 900, 50]) {
                await my_app.scroll_to({ row, x_px: row * 50 });
                await my_app.settle();
            }
            expect(my_app.sent.filter(my_m =>
                my_m.type === 'requestTextLengths'
            )).toHaveLength(1);
        });
    });

    it('does not move columns when far ones come on screen', async () => {
        await with_app({}, async my_app => {
            const { widths } = my_app.screen();
            for (const x_px of [20_000, 60_000, 95_000]) {
                await my_app.scroll_to({ x_px });
                expect(my_app.screen().widths).toEqual(widths);
                await my_app.settle();
                expect(my_app.screen().widths).toEqual(widths);
            }
        });
    });

    it('keeps a width through a sort that comes before any is measured', async () => {
        const held: (() => void)[] = [];
        let is_holding_rows = false;
        await with_app({
            to_webview: (my_message, deliver) => {
                if (
                    my_message.type === 'textLengths'
                    || (is_holding_rows && my_message.type === 'rowData')
                ) {
                    held.push(() => deliver(my_message));
                } else {
                    deliver(my_message);
                }
            },
        }, async my_app => {
            // Sized by the cells loaded, for want of measured lengths.
            await my_app.scroll_to({ x_px: 1_000_000 });
            await my_app.settle();
            const { widths } = my_app.screen();
            const { variables } = my_app.received.find(
                my_message => my_message.type === 'metadata'
            );
            // Some are wider than their header, so a loss would show.
            expect(variables.some((my_variable: any) =>
                widths[my_variable.name]
                    > compute_default_column_width(my_variable, [])
            )).toBe(true);
            is_holding_rows = true;
            await my_app.host(sort_by(0, 'desc'));
            await my_app.settle();
            expect(my_app.screen().cells.flat().every(my_t => my_t === ''))
                .toBe(true);
            expect(my_app.screen().widths).toEqual(widths);
            for (const release of held) release();
            await my_app.settle();
        });
    });

    it('repaints the columns on screen only', async () => {
        await with_app({}, async my_app => {
            // Away from the first columns, which a wrong offset would hit.
            await my_app.scroll_to({ x_px: 30_000 });
            await my_app.settle();
            const my_before = my_app.damage.length;
            await my_app.scroll_to({ row: 500 });
            await my_app.settle();
            const region = my_app.screen().region!;
            const the_shown = new Set<string>();
            for (let r = region.y; r < region.y + region.height; r++) {
                for (let c = region.x; c < region.x + region.width; c++) {
                    the_shown.add(`${c} ${r}`);
                }
            }
            const the_repainted = my_app.damage.slice(my_before)
                .map(([my_col, my_row]) => `${my_col} ${my_row}`);
            expect(new Set(the_repainted)).toEqual(the_shown);
            // Once for the scroll, and once for each of up to two pages.
            expect(the_repainted.length)
                .toBeLessThanOrEqual(3 * the_shown.size);
        });
    });

    it('loads columns that hiding others brings on screen', async () => {
        await with_app({}, async my_app => {
            await my_app.click('Columns');
            await my_app.click('Hide all');
            await my_app.settle();
            for (const my_name of ['q1', 'n5', 's30']) {
                await my_app.click(my_name);
            }
            await my_app.settle();
            const { cells } = my_app.screen();
            expect(cells).toHaveLength(30);
            expect(cells.every(my_row => my_row.length === 3)).toBe(true);
            // q1 and n5 are never empty.
            expect(cells.every(my_row => my_row[0] && my_row[1])).toBe(true);
            // One request per page for tiles far apart.
            const my_last = page_requests(my_app).at(-1);
            expect(my_last.columns.length % 32).toBe(0);
        });
    });
});

describe('data browser with column tiles: replies late, lost or stale', () => {
    /** The first shown cell of each row, for telling the order. */
    const first_column = (app: AppHarness): string[] =>
        app.screen().cells.map(my_row => my_row[0]);

    it('never shows two orders in one row', async () => {
        // A sort lands while the webview waits for a newer one: the
        // tiles on screen are in file order, and new ones are not.
        let held: (() => void)[] | null = null;
        await with_app({
            to_webview: (my_message, deliver) => {
                if (held && my_message.type === 'sortApplied') {
                    held.push(() => deliver(my_message));
                } else {
                    deliver(my_message);
                }
            },
        }, async my_app => {
            held = [];
            await my_app.host(sort_by(0, 'desc'));
            await my_app.settle();
            const my_file_order = first_column(my_app);
            // Its tiles come from the sorted view now.
            await my_app.scroll_to({ x_px: 9000 });
            await my_app.settle();
            await my_app.scroll_to({ x_px: 0 });
            await my_app.settle();
            const my_shown = first_column(my_app);
            expect(my_shown).not.toEqual(my_file_order);
            expect(my_shown).toEqual([...my_shown].sort().reverse());
            for (const release of held) release();
            await my_app.settle();
            expect(first_column(my_app)).toEqual(my_shown);
        });
    });

    it('fills in strLs read after their page', async () => {
        await with_app({ reader_worker_path: READER_PATH }, async my_app => {
            await my_app.scroll_to({ x_px: 1_000_000 });
            await my_app.settle();
            const my_tiled = my_app.screen();
            const my_whole = await my_app.panel.reader.read_page(
                { start: 0, count: 30 }, FIRST_STRL, COLUMN_COUNT
            );
            const my_at = (my_tiled.region?.width ?? 0) - 5;
            expect(my_tiled.cells.map(my_row => my_row.slice(my_at)))
                .toEqual(my_whole.rows.map((my_row: any[]) =>
                    my_row.map(my_cell => my_cell.truncated
                        ? `${my_cell.raw}…`
                        : my_cell.raw)));
        });
    });

    it('asks for what is on screen after a drag, not all it passed', async () => {
        let held: (() => void)[] | null = null;
        await with_app({
            to_webview: (my_message, deliver) => {
                if (held) held.push(() => deliver(my_message));
                else deliver(my_message);
            },
        }, async my_app => {
            const my_before = page_requests(my_app).length;
            held = [];
            for (let i = 1; i <= 60; i++) {
                await my_app.scroll_to({ x_px: i * 1500 });
            }
            await my_app.settle();
            // Two screens' requests, of one or two pages each, and what
            // the last of them started.
            expect(page_requests(my_app).length - my_before)
                .toBeLessThanOrEqual(5);
            const the_replies = held as (() => void)[];
            held = null;
            for (const my_deliver of the_replies) my_deliver();
            await my_app.settle();
            const { cells } = my_app.screen();
            expect(cells[0].length).toBeGreaterThan(3);
            expect(cells.flat().filter(my_text => my_text === '').length)
                .toBeLessThan(cells.flat().length / 2);
        });
    });

    it('goes on after pages it could not read, without asking again', async () => {
        await with_app({}, async my_app => {
            const my_reader = my_app.panel.reader ?? null;
            const my_page_reader = my_app.panel.page_reader();
            const my_read = my_page_reader.read_page.bind(my_page_reader);
            let is_broken = true;
            my_app.panel.page_reader = () => ({
                ...my_page_reader,
                read_text_lengths: () => Promise.reject(new Error('EIO')),
                read_page: (...the_args: unknown[]) => is_broken
                    ? Promise.reject(new Error('EIO'))
                    : my_read(...the_args),
            });
            for (let i = 1; i <= 8; i++) {
                await my_app.scroll_to({ x_px: i * 9000 });
                await my_app.settle();
            }
            const my_failed = page_requests(my_app).length;
            await my_app.settle();
            expect(page_requests(my_app)).toHaveLength(my_failed);
            is_broken = false;
            await my_app.scroll_to({ x_px: 90_000 });
            await my_app.settle();
            expect(my_app.screen().cells.flat().some(my_t => my_t !== ''))
                .toBe(true);
            my_app.panel.reader = my_reader;
        });
    });

    it('copies cells never shown, in the order shown', async () => {
        await with_app({}, async my_app => {
            await my_app.host(sort_by(0, 'desc'));
            await my_app.settle();
            await my_app.select({ x: 0, y: 2, width: COLUMN_COUNT, height: 2 });
            const the_lines = (await my_app.copy()).split('\n');
            const my_first = first_column(my_app);
            expect(the_lines[0].split('\t')[0]).toBe(my_first[2]);
            expect(the_lines[0].split('\t').length)
                .toBeGreaterThanOrEqual(COLUMN_COUNT);
        });
    });

    it('stops loading when the file is rewritten mid-scroll', async () => {
        const my_copy = path.join(the_dir, 'rewritten.dta');
        fs.copyFileSync(the_path, my_copy);
        await with_app({
            path: my_copy, reader_worker_path: READER_PATH,
        }, async my_app => {
            for (let i = 1; i <= 6; i++) {
                await my_app.scroll_to({ row: i * 90, x_px: i * 9000 });
                if (i === 3) fs.appendFileSync(my_copy, 'x');
            }
            await my_app.settle();
            const the_types = my_app.received.map(my_m => my_m.type);
            const my_at = the_types.indexOf('fileChanged');
            expect(my_at).toBeGreaterThan(0);
            // Requests still waiting are answered, with no data.
            expect(the_types.slice(my_at + 1)
                .filter(my_type => my_type !== 'rowsStale')).toEqual([]);
        });
    });

    it('stops quietly when closed with replies on their way', async () => {
        const my_app = await open_app({
            path: the_path, clipboard: the_clipboard,
            reader_worker_path: READER_PATH,
        });
        for (let i = 1; i <= 10; i++) {
            await my_app.scroll_to({ row: i * 90, x_px: i * 4000 });
        }
        const my_count = my_app.received.length;
        // One the host has surely not answered when the panel closes.
        void my_app.host({
            type: 'requestRows', start: 0, count: 100, columns: [0],
            request_id: 'unanswered',
        });
        await my_app.close();
        expect(my_app.received).toHaveLength(my_count);
        // Nor does the host go on posting to a closed panel.
        expect(my_app.posted_after_close).toEqual([]);
    });
});
