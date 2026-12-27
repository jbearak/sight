/**
 * Pages split into column tiles, for files with many variables.
 *
 * A page of such a file is read a tile (`tile_columns` variables) at a
 * time, and only the tiles on screen are asked for: the grid shows 15 to
 * 40 columns, and whole rows of 5,000 variables take megabytes. The rows
 * of a page are the same as for whole rows, so everything keyed by row
 * is unchanged. Files with fewer variables don't use this module (see
 * `tile_columns_for_column_count`).
 *
 * One request asks for all the tiles a page is missing. A page read in
 * file order takes one disk read, and a sorted one a read per row,
 * whatever columns it has, so a request per tile would repeat them.
 */

import type {
    CellValue,
    MetadataMessage,
    RowCellsMessage,
    TextLengthsMessage,
} from '../types.js';
import {
    collect_sampled_value_width_hints,
    compute_width_for_text_length,
    text_length_mode,
    width_of,
} from './grid-model.js';

/** Columns fetched on each side of those on screen. */
const READ_AHEAD_COLUMNS = 8;

/**
 * Rows measured for the default column widths: as many as
 * `collect_sampled_value_width_hints` samples from whole rows.
 */
export const WIDTH_SAMPLE_ROWS = 24;

/** How a file's variables are split into tiles. */
export interface TileGrid {
    tile_columns: number;
    tile_count: number;
    column_count: number;
}

/** Loaded cells by {@link tile_key}: a tile's rows, its variables only. */
export type TilePages = Map<number, CellValue[][]>;

/** The tiles one request asks for, all of one page. */
export interface TileRequest {
    page_start: number;
    tiles: number[];
}

/** The file's tiles, or null when its pages hold whole rows. */
export function tile_grid_for(metadata: {
    tile_columns?: number;
    variables: readonly unknown[];
}): TileGrid | null {
    const my_columns = metadata.tile_columns;
    if (!my_columns) return null;
    return {
        tile_columns: my_columns,
        tile_count: Math.ceil(metadata.variables.length / my_columns),
        column_count: metadata.variables.length,
    };
}

/** One number for a tile of a page. */
export function tile_key(
    grid: TileGrid,
    page_start: number,
    tile: number
): number {
    return page_start * grid.tile_count + tile;
}

/** The variables of `tiles`, in order. */
export function tile_variables(
    grid: TileGrid,
    tiles: readonly number[]
): number[] {
    const the_variables: number[] = [];
    for (const my_tile of tiles) {
        const my_start = my_tile * grid.tile_columns;
        const my_end = Math.min(
            my_start + grid.tile_columns, grid.column_count
        );
        for (let i = my_start; i < my_end; i++) the_variables.push(i);
    }
    return the_variables;
}

/**
 * The tiles to load for grid columns `[first, first + count)` and a few
 * on each side. `visible_col_map` gives each grid column's variable.
 */
export function tiles_on_screen(
    grid: TileGrid,
    visible_col_map: readonly number[],
    first: number,
    count: number
): number[] {
    if (count <= 0) return [];
    const the_tiles = new Set<number>();
    const my_end = Math.min(
        first + count + READ_AHEAD_COLUMNS, visible_col_map.length
    );
    for (let i = Math.max(0, first - READ_AHEAD_COLUMNS); i < my_end; i++) {
        the_tiles.add(Math.floor(visible_col_map[i] / grid.tile_columns));
    }
    return [...the_tiles].sort((a, b) => a - b);
}

/** The cell of variable `col` in row `row_in_page` of a page. */
export function get_tile_cell(
    grid: TileGrid,
    pages: TilePages,
    page_start: number,
    row_in_page: number,
    col: number
): CellValue | undefined {
    const my_tile = Math.floor(col / grid.tile_columns);
    return pages.get(tile_key(grid, page_start, my_tile))
        ?.[row_in_page]?.[col - my_tile * grid.tile_columns];
}

/** The rows of a reply to `request`, by {@link tile_key}. */
export function split_into_tiles(
    grid: TileGrid,
    request: TileRequest,
    rows: CellValue[][]
): TilePages {
    const the_tiles: TilePages = new Map();
    request.tiles.forEach((my_tile, i) => {
        // Every tile is full except the file's last, which comes last.
        const my_start = i * grid.tile_columns;
        the_tiles.set(
            tile_key(grid, request.page_start, my_tile),
            request.tiles.length === 1
                ? rows
                : rows.map(my_row => my_row.slice(
                    my_start, my_start + grid.tile_columns
                ))
        );
    });
    return the_tiles;
}

/**
 * `pages` with the cells of a `rowCells` message filled in, for the
 * tiles that `is_from_request` says still hold that request's reply.
 * `on_patched` gets each tile's rows before and after.
 */
export function patch_tiles(
    grid: TileGrid,
    pages: TilePages,
    message: RowCellsMessage,
    is_from_request: (key: number) => boolean,
    on_patched: (before: CellValue[][], after: CellValue[][]) => void
): TilePages {
    const the_patches = new Map<number, { at: number; from: number }[]>();
    message.columns.forEach((my_col, j) => {
        const my_tile = Math.floor(my_col / grid.tile_columns);
        const my_key = tile_key(grid, message.start, my_tile);
        const my_cell = { at: my_col - my_tile * grid.tile_columns, from: j };
        const my_list = the_patches.get(my_key);
        if (my_list) my_list.push(my_cell);
        else the_patches.set(my_key, [my_cell]);
    });
    const my_next = new Map(pages);
    for (const [my_key, the_cells] of the_patches) {
        const my_rows = pages.get(my_key);
        if (!my_rows || !is_from_request(my_key)) continue;
        const my_patched = my_rows.map((my_row, i) => {
            const my_values = message.rows[i];
            if (!my_values) return my_row;
            const my_out = my_row.slice();
            for (const { at, from } of the_cells) {
                my_out[at] = my_values[from];
            }
            return my_out;
        });
        on_patched(my_rows, my_patched);
        my_next.set(my_key, my_patched);
    }
    return my_next;
}

// Shared by every ledger: a late reply for the file shown before must
// not match a request for this one.
let request_counter = 0;

/**
 * Which tiles are loaded or asked for, and by which request. Kept apart
 * from the rendered pages, which lag behind the messages, so that a tile
 * is never asked for twice. A reply counts only while its tiles are
 * still waiting for it: `clear` (a sort, a filter, another file) makes
 * every reply on its way stale.
 */
export class TileLedger {
    private readonly request_of_tile = new Map<number, string>();
    private readonly waiting = new Map<string, TileRequest>();

    constructor(private readonly grid: TileGrid) {}

    /**
     * Record a request for those of `tiles` the page is missing; null if
     * it has, or waits for, them all.
     */
    ask(
        page_start: number,
        tiles: readonly number[]
    ): { request_id: string; tiles: number[] } | null {
        const the_missing = tiles.filter(my_tile =>
            !this.request_of_tile.has(tile_key(this.grid, page_start, my_tile))
        );
        if (the_missing.length === 0) return null;
        request_counter += 1;
        const request_id = 'tiles_' + String(request_counter);
        this.waiting.set(request_id, { page_start, tiles: the_missing });
        for (const my_tile of the_missing) {
            this.request_of_tile.set(
                tile_key(this.grid, page_start, my_tile), request_id
            );
        }
        return { request_id, tiles: the_missing };
    }

    /** Requests not answered yet. */
    get waiting_count(): number {
        return this.waiting.size;
    }

    /** A reply came: the tiles it holds, or null if it is stale. */
    settle(request_id: string): TileRequest | null {
        const my_request = this.waiting.get(request_id) ?? null;
        this.waiting.delete(request_id);
        return my_request;
    }

    /** The host discarded a request: forget its tiles. */
    release(request_id: string): TileRequest | null {
        const my_request = this.settle(request_id);
        for (const my_tile of my_request?.tiles ?? []) {
            this.request_of_tile.delete(
                tile_key(this.grid, my_request!.page_start, my_tile)
            );
        }
        return my_request;
    }

    /** Whether a loaded tile came from `request_id`. */
    is_from(key: number, request_id: string): boolean {
        return this.request_of_tile.get(key) === request_id;
    }

    /** Forget every loaded tile but those of `request_id`. */
    keep_only(request_id: string): void {
        for (const [my_key, my_id] of this.request_of_tile) {
            if (my_id !== request_id && !this.waiting.has(my_id)) {
                this.request_of_tile.delete(my_key);
            }
        }
    }

    clear(): void {
        this.request_of_tile.clear();
        this.waiting.clear();
    }
}

/**
 * Longest text of each variable in the sampled rows, a list for each
 * `text_length_mode`; undefined until the host has measured it.
 */
export type TextLengths = (number | undefined)[][];

/** `lengths` with those of a `textLengths` message. */
export function with_text_lengths(
    lengths: TextLengths | null,
    message: TextLengthsMessage
): TextLengths {
    return message.lengths.map((my_list, my_mode) => {
        const my_next = lengths?.[my_mode]?.slice() ?? [];
        message.columns.forEach((my_col, j) => {
            my_next[my_col] = my_list[j];
        });
        return my_next;
    });
}

/**
 * Default column widths by variable name. A variable without one is not
 * measured yet, and its cells are not loaded or still being read.
 */
export type WidthHints = Partial<Record<string, number>>;

/** Default column widths from the lengths the host has measured. */
export function width_hints_from_lengths(
    metadata: MetadataMessage,
    lengths: TextLengths | null,
    show_labels: boolean,
    show_formats: boolean
): WidthHints {
    const the_lengths = lengths?.[text_length_mode(show_labels, show_formats)];
    const the_hints: WidthHints = {};
    metadata.variables.forEach((my_variable, i) => {
        const my_length = the_lengths?.[i];
        if (my_length === undefined) return;
        the_hints[my_variable.name] =
            compute_width_for_text_length(my_variable, my_length);
    });
    return the_hints;
}

/**
 * `hints`, with the variables the host hasn't measured sized by their
 * loaded cells, so that the first columns shown have their width with
 * their cells. Returns `hints` itself once all are measured, and does
 * no work then: it runs again for every page that arrives.
 */
export function size_unmeasured_columns(
    hints: WidthHints,
    lengths: TextLengths | null,
    metadata: MetadataMessage,
    grid: TileGrid,
    pages: TilePages,
    show_labels: boolean,
    show_formats: boolean
): WidthHints {
    const is_measured = (col: number): boolean =>
        lengths?.[0]?.[col] !== undefined;
    if (metadata.variables.every((_, i) => is_measured(i))) return hints;
    const the_rows_by_tile = new Map<number, TilePages>();
    for (const [my_key, my_rows] of pages) {
        const my_tile = my_key % grid.tile_count;
        const my_pages = the_rows_by_tile.get(my_tile) ?? new Map();
        my_pages.set((my_key - my_tile) / grid.tile_count, my_rows);
        the_rows_by_tile.set(my_tile, my_pages);
    }
    const my_hints = { ...hints };
    for (const [my_tile, my_pages] of the_rows_by_tile) {
        const the_columns = tile_variables(grid, [my_tile]);
        if (the_columns.every(is_measured)) continue;
        const the_sampled = collect_sampled_value_width_hints(
            {
                ...metadata,
                variables: the_columns.map(i => metadata.variables[i]),
            },
            my_pages,
            show_labels,
            show_formats
        );
        for (const my_col of the_columns) {
            if (is_measured(my_col)) continue;
            const my_name = metadata.variables[my_col].name;
            my_hints[my_name] = width_of(the_sampled, my_name);
        }
    }
    return my_hints;
}
