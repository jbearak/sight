import { describe, expect, it } from 'bun:test';
import {
    get_tile_cell,
    patch_tiles,
    size_unmeasured_columns,
    split_into_tiles,
    tile_grid_for,
    tile_key,
    tile_variables,
    TileLedger,
    tiles_on_screen,
    with_text_lengths,
    type TileGrid,
} from '../../../client/src/data-browser/webview/column-tiles';
import type { MetadataMessage } from '../../../client/src/data-browser/types';

/** 10 variables in tiles of 4: 0-3, 4-7, 8-9. */
const GRID: TileGrid = { tile_columns: 4, tile_count: 3, column_count: 10 };
const ALL_SHOWN = Array.from({ length: 10 }, (_, i) => i);

describe('column tiles', () => {
    it('are used only when the metadata says so', () => {
        const variables = new Array(10).fill({});
        expect(tile_grid_for({ variables })).toBeNull();
        expect(tile_grid_for({ variables, tile_columns: 4 })).toEqual(GRID);
    });

    it('have a key each, over all pages', () => {
        const the_keys = [0, 13, 26].flatMap(my_start =>
            [0, 1, 2].map(my_tile => tile_key(GRID, my_start, my_tile)));
        expect(new Set(the_keys).size).toBe(9);
    });

    it('end with the last variable', () => {
        expect(tile_variables(GRID, [0, 2])).toEqual([0, 1, 2, 3, 8, 9]);
    });

    it('cover the columns on screen and some on each side', () => {
        const my_grid = { tile_columns: 32, tile_count: 10, column_count: 320 };
        const the_columns = Array.from({ length: 320 }, (_, i) => i);
        expect(tiles_on_screen(my_grid, the_columns, 40, 10)).toEqual([1]);
        expect(tiles_on_screen(my_grid, the_columns, 39, 10)).toEqual([0, 1]);
        expect(tiles_on_screen(my_grid, the_columns, 40, 17)).toEqual([1, 2]);
        expect(tiles_on_screen(my_grid, the_columns, 310, 10)).toEqual([9]);
        expect(tiles_on_screen(my_grid, the_columns, 0, 0)).toEqual([]);
        // Hidden columns are skipped, not loaded.
        expect(tiles_on_screen(my_grid, [3, 70, 300], 0, 3))
            .toEqual([0, 2, 9]);
    });

    it('give back the cells of a reply', () => {
        const the_rows = [0, 1].map(my_row =>
            [0, 1, 2, 3, 8, 9].map(my_col => ({ raw: my_row * 100 + my_col })));
        const the_pages = split_into_tiles(
            GRID, { page_start: 13, tiles: [0, 2] }, the_rows
        );
        for (const my_col of ALL_SHOWN) {
            expect(get_tile_cell(GRID, the_pages, 13, 1, my_col)?.raw)
                .toBe(my_col >= 4 && my_col < 8 ? undefined : 100 + my_col);
        }
        expect(get_tile_cell(GRID, the_pages, 0, 1, 0)).toBeUndefined();
        expect(get_tile_cell(GRID, the_pages, 13, 2, 0)).toBeUndefined();
    });

    it('take late cells only for the reply they complete', () => {
        const the_rows = [[0, 1, 2, 3, 8, 9].map(raw => ({ raw }))];
        const the_pages = split_into_tiles(
            GRID, { page_start: 0, tiles: [0, 2] }, the_rows
        );
        const my_message = {
            type: 'rowCells' as const, start: 0, request_id: 'a',
            columns: [2, 9], rows: [[{ raw: 'two' }, { raw: 'nine' }]],
        };
        const the_seen: unknown[] = [];
        const my_patched = patch_tiles(
            GRID, the_pages, my_message, my_key => my_key === 2,
            (my_before, my_after) => the_seen.push([my_before, my_after])
        );
        expect(get_tile_cell(GRID, my_patched, 0, 0, 2)?.raw).toBe(2);
        expect(get_tile_cell(GRID, my_patched, 0, 0, 9)?.raw).toBe('nine');
        expect(get_tile_cell(GRID, the_pages, 0, 0, 9)?.raw).toBe(9);
        expect(the_seen).toEqual([[the_pages.get(2), my_patched.get(2)]]);
    });

    it('keep the lengths other messages gave', () => {
        const lengths = with_text_lengths(null, {
            type: 'textLengths', request_id: 'w', columns: [0, 2],
            lengths: [[5, 7], [6, 8]],
        });
        expect(with_text_lengths(lengths, {
            type: 'textLengths', request_id: 'w', columns: [1],
            lengths: [[1], [2]],
        })).toEqual([[5, 1, 7], [6, 2, 8]]);
    });
});

describe('default widths of a file in column tiles', () => {
    const metadata = {
        variables: ALL_SHOWN.map(i => ({
            name: `v${i}`, type: 'str40', format: '%40s', label: '',
            has_value_labels: false,
        })),
    } as unknown as MetadataMessage;
    const HINTS = Object.fromEntries(ALL_SHOWN.map(i => [`v${i}`, 72]));
    const the_pages = split_into_tiles(GRID, { page_start: 0, tiles: [1] }, [
        [4, 5, 6, 7].map(() => ({ raw: 'x'.repeat(20) })),
    ]);

    it('come from loaded cells until the host has measured them', () => {
        const the_lengths = [0, 1, 2, 3].map(() => [1, 1, 1, 1, 1]);
        const my_hints = size_unmeasured_columns(
            HINTS, the_lengths, metadata, GRID, the_pages, true, true
        );
        // v4 is measured; v5 to v7 are loaded; v8 and v9 are neither.
        expect(ALL_SHOWN.map(i => my_hints[`v${i}`] > 72))
            .toEqual(ALL_SHOWN.map(i => i >= 5 && i <= 7));
    });

    it('read no loaded cell once all are measured', () => {
        const the_lengths = [0, 1, 2, 3].map(() => ALL_SHOWN.map(() => 1));
        const unread = new Proxy(new Map(), {
            get: () => { throw new Error('read the pages'); },
        });
        expect(size_unmeasured_columns(
            HINTS, the_lengths, metadata, GRID, unread, true, true
        )).toBe(HINTS);
    });
});

describe('TileLedger', () => {
    it('asks only for what is missing', () => {
        const my_ledger = new TileLedger(GRID);
        const my_first = my_ledger.ask(0, [0, 1]);
        expect(my_first?.tiles).toEqual([0, 1]);
        expect(my_ledger.ask(0, [0, 1])).toBeNull();
        expect(my_ledger.ask(0, [1, 2])?.tiles).toEqual([2]);
        expect(my_ledger.ask(13, [1])?.tiles).toEqual([1]);
        expect(my_ledger.waiting_count).toBe(3);
        expect(my_ledger.settle(my_first!.request_id))
            .toEqual({ page_start: 0, tiles: [0, 1] });
        expect(my_ledger.waiting_count).toBe(2);
        // Loaded now: neither asked for nor taken again.
        expect(my_ledger.ask(0, [0, 1])).toBeNull();
        expect(my_ledger.settle(my_first!.request_id)).toBeNull();
    });

    it('takes no reply to a request made before a clear', () => {
        const my_ledger = new TileLedger(GRID);
        const my_old = my_ledger.ask(0, [0]);
        my_ledger.clear();
        const my_new = my_ledger.ask(0, [0]);
        expect(my_ledger.settle(my_old!.request_id)).toBeNull();
        expect(my_ledger.release(my_old!.request_id)).toBeNull();
        expect(my_ledger.ask(0, [0])).toBeNull();
        expect(my_ledger.settle(my_new!.request_id)?.tiles).toEqual([0]);
    });

    it('takes no reply meant for the file shown before', () => {
        const my_old = new TileLedger(GRID).ask(0, [0])!;
        const my_ledger = new TileLedger(GRID);
        my_ledger.ask(0, [0]);
        expect(my_ledger.settle(my_old.request_id)).toBeNull();
        expect(my_ledger.waiting_count).toBe(1);
    });

    it('asks again for what the host discarded', () => {
        const my_ledger = new TileLedger(GRID);
        const my_first = my_ledger.ask(0, [0, 1]);
        my_ledger.release(my_first!.request_id);
        expect(my_ledger.waiting_count).toBe(0);
        expect(my_ledger.ask(0, [0, 1])?.tiles).toEqual([0, 1]);
    });

    it('drops other orders\' tiles, but not requests on their way', () => {
        const my_ledger = new TileLedger(GRID);
        const my_old = my_ledger.ask(0, [0])!;
        my_ledger.settle(my_old.request_id);
        const my_new = my_ledger.ask(0, [1])!;
        const my_waiting = my_ledger.ask(0, [2])!;
        my_ledger.settle(my_new.request_id);
        my_ledger.keep_only(my_new.request_id);
        expect(my_ledger.ask(0, [0, 1, 2])?.tiles).toEqual([0]);
        expect(my_ledger.settle(my_waiting.request_id)?.tiles).toEqual([2]);
    });
});
