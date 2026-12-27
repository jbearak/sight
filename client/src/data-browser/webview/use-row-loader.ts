import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import type {
    CellValue,
    ComputeCancelledMessage,
    CopyRowsMessage,
    FilterAppliedMessage,
    FilterEntry,
    FilterState,
    FilterStatusMessage,
    FileChangedMessage,
    FullTextMessage,
    HistogramBin,
    HistogramDataMessage,
    MetadataMessage,
    RestorePendingMessage,
    RestoreSettledMessage,
    RowCellsMessage,
    RowResponse,
    RowsStaleMessage,
    SortAppliedMessage,
    SortKey,
    SortState,
    SortStatusMessage,
    TextLengthsMessage,
    WebviewMessage,
} from '../types.js';
import { EMPTY_FILTER, EMPTY_SORT } from '../types.js';
import {
    get_tile_cell,
    patch_tiles,
    split_into_tiles,
    tile_grid_for,
    tile_variables,
    TileLedger,
    WIDTH_SAMPLE_ROWS,
    with_text_lengths,
    type TextLengths,
    type TileGrid,
} from './column-tiles.js';
import {
    get_needed_page_starts,
    PAGE_SIZE,
} from './grid-model.js';
import {
    build_pending_filter,
    filter_applied_outcome,
    filter_work_pending,
    visible_filter_state,
} from './filter-intent.js';
import { page_starts_to_refetch } from './refetch-page-starts.js';
import { RowRequestTracker } from './row-request-tracker.js';
import { WebviewTiming } from './debug-timing.js';
import {
    build_pending_sort,
    sort_applied_outcome,
    sort_work_pending,
    visible_sort_state,
} from './sort-intent.js';

/**
 * Delay before the "applying saved sort/filter" UI appears. A restore
 * that finishes faster than this (small/fast files) never flashes the
 * message; only a genuinely slow restore reveals it (and its Cancel).
 */
export const RESTORE_DEBOUNCE_MS = 200;

/**
 * How long the grid rests before the default column widths of a file
 * read in column tiles are measured again, on rows above those they were
 * measured on. The first measurement of an order doesn't wait.
 */
export const WIDTH_REST_MS = 150;

/** Which saved preferences a restore is reapplying. */
export interface RestorePendingState {
    restore_id: number;
    sort: boolean;
    filter: boolean;
}

/** Rows read for a copy, and the host view they were read in. */
export interface CopyRowsRead {
    rows: CellValue[][];
    view_generation: number;
}

declare function acquireVsCodeApi(): VsCodeApi;

interface VsCodeApi {
    postMessage(message: WebviewMessage): void;
}

export interface UseRowLoaderResult {
    metadata: MetadataMessage | null;
    ensure_rows: (start_row: number, end_row: number) => void;
    /** The cell of variable `var_index`; undefined if not loaded. */
    get_cell: (
        row_index: number,
        var_index: number
    ) => CellValue | undefined;
    /** Loaded rows by page start; by `tile_key` with a `tile_grid`. */
    pages: Map<number, CellValue[][]>;
    /** How pages are split into column tiles; null if they hold rows. */
    tile_grid: TileGrid | null;
    /** What the host measured for default widths, with a `tile_grid`. */
    text_lengths: TextLengths | null;
    vscode_api: VsCodeApi;
    sort: SortState;
    sort_pending: boolean;
    filter: FilterState;
    filter_pending: boolean;
    nobs_effective: number | undefined;
    apply_sort: (keys: SortKey[], labels_on: boolean) => void;
    apply_filter: (entries: FilterEntry[], labels_on: boolean) => void;
    histograms: Map<number, HistogramBin[]>;
    request_histogram: (col_index: number) => void;
    /** `tiles`: the column tiles on screen, with a `tile_grid`. */
    update_viewport: (
        start_row: number,
        end_row: number,
        tiles: number[]
    ) => void;
    /** Other column tiles are on screen in the same rows: load them. */
    show_tiles: (tiles: number[]) => void;
    // Non-null (after the debounce) while a saved sort/filter is being
    // reapplied on open and the grid is not yet showing.
    restore_pending: RestorePendingState | null;
    restore_cancelling: boolean;
    cancel_restore: () => void;
    /** Stop the running sort/filter (the progress line's Cancel). */
    cancel_compute: () => void;
    /**
     * Whole text of strLs shown as previews, by file row and column;
     * null when the host could not read them.
     */
    request_full_text: (
        cells: { row: number; col: number }[]
    ) => Promise<string[] | null>;
    /**
     * Rows `[start, start + count)` in the order shown, columns
     * `[col_start, col_end)`, with every strL read, for a copy, and
     * the host view they were read in. With `view_generation`, only
     * in that view. Rejects with why if they can't be read, the view
     * is another, or the order changes.
     */
    request_copy_rows: (
        start: number,
        count: number,
        col_start: number,
        col_end: number,
        view_generation: number | undefined
    ) => Promise<CopyRowsRead>;
    /** The host view a loaded row was read in; undefined if not loaded. */
    get_row_view: (row_index: number) => number | undefined;
    /**
     * Bumped whenever the rows shown change order or dataset, so a copy
     * that read some rows before can tell.
     */
    order_version: () => number;
    /** The file was rewritten in place; nothing more will load. */
    file_changed: boolean;
}

type IncomingMessage =
    | MetadataMessage
    | RowResponse
    | SortAppliedMessage
    | SortStatusMessage
    | FilterAppliedMessage
    | FilterStatusMessage
    | HistogramDataMessage
    | RestorePendingMessage
    | RestoreSettledMessage
    | ComputeCancelledMessage
    | RowsStaleMessage
    | RowCellsMessage
    | FullTextMessage
    | TextLengthsMessage
    | CopyRowsMessage
    | FileChangedMessage;

export function use_row_loader(): UseRowLoaderResult {
    const vscode_api = useMemo(() => acquireVsCodeApi(), []);
    const [metadata, set_metadata] = useState<MetadataMessage | null>(
        null
    );
    const [pages, set_pages] = useState<Map<number, CellValue[][]>>(
        () => new Map()
    );
    const pages_ref = useRef<Map<number, CellValue[][]>>(new Map());
    const [sort, set_sort] = useState<SortState>(EMPTY_SORT);
    const [pending_sort, set_pending_sort] =
        useState<SortState | null>(null);
    const pending_sort_ref = useRef<SortState | null>(null);
    const [sort_pending, set_sort_pending] = useState(false);
    const [filter, set_filter] = useState<FilterState>(EMPTY_FILTER);
    const [pending_filter, set_pending_filter] =
        useState<FilterState | null>(null);
    const pending_filter_ref = useRef<FilterState | null>(null);
    const [filter_pending, set_filter_pending] = useState(false);
    // The visible row count after sort+filter. Both sortApplied and
    // filterApplied carry the host's effective count, so a single state
    // tracks it regardless of which arrives last.
    const [nobs_effective, set_nobs_effective] =
        useState<number | undefined>(undefined);
    const [histograms, set_histograms] =
        useState<Map<number, HistogramBin[]>>(() => new Map());
    const [file_changed, set_file_changed] = useState(false);
    // The request each page shown came from, so a `rowCells` follow-up
    // completes only the page it belongs to.
    const page_request_ids = useRef(new Map<number, string>());
    // The host view each page's rows were read in (RowResponse), by
    // the page's rows themselves, so a copy, which reads the pages a
    // render shows, takes rows of one view only.
    const page_views = useRef(new WeakMap<CellValue[][], number>());
    // Waiting requestFullText calls, by request id.
    const full_text_waiters = useRef(
        new Map<string, (texts: string[] | null) => void>()
    );
    const next_full_text_id = useRef(0);
    // Waiting requestCopyRows calls, by request id.
    const copy_rows_waiters = useRef(
        new Map<string, (msg: CopyRowsMessage) => void>()
    );
    const next_copy_rows_id = useRef(0);
    const order_version_ref = useRef(0);
    // Saved-preference restore UI: `restore_pending` is set only after
    // the debounce timer fires, so a fast restore never flashes it.
    const [restore_pending, set_restore_pending] =
        useState<RestorePendingState | null>(null);
    const [restore_cancelling, set_restore_cancelling] = useState(false);
    const restore_timer = useRef<ReturnType<typeof setTimeout> | null>(
        null
    );
    const restore_id_ref = useRef<number | null>(null);
    // Columns whose histogram has been requested (pending or arrived), so
    // opening a numeric filter popover repeatedly doesn't re-request.
    const requested_histograms = useRef<Set<number>>(new Set());
    const pending_pages = useRef(new RowRequestTracker());
    const timing = useMemo(
        () => new WebviewTiming(my_msg => vscode_api.postMessage(my_msg)),
        [vscode_api]
    );
    // Last visible window [start, end), kept in a ref so the message
    // handler (registered once) can re-request it after a sort lands.
    const viewport_ref = useRef<{
        start: number;
        end: number;
        tiles: number[];
    }>({
        start: 0,
        end: 0,
        tiles: [],
    });

    // Dismiss the saved-preference restore banner (timer + state). Used
    // when a restore settles, when the user supersedes it with their own
    // sort/filter, and on fresh metadata.
    const clear_restore_ui = useCallback(() => {
        if (restore_timer.current !== null) {
            clearTimeout(restore_timer.current);
            restore_timer.current = null;
        }
        set_restore_pending(null);
        set_restore_cancelling(false);
        restore_id_ref.current = null;
    }, []);

    const set_pending_sort_state = useCallback((
        next_sort: SortState | null
    ) => {
        pending_sort_ref.current = next_sort;
        set_pending_sort(next_sort);
    }, []);

    const set_pending_filter_state = useCallback((
        next_filter: FilterState | null
    ) => {
        pending_filter_ref.current = next_filter;
        set_pending_filter(next_filter);
    }, []);

    // Rows per page, taken from host metadata so wide datasets page in
    // smaller windows. A ref keeps request/lookup math in sync without
    // re-creating callbacks; the default covers pre-metadata calls.
    const page_size_ref = useRef<number>(PAGE_SIZE);

    // A file with many variables: its pages are read in column tiles,
    // and `pages` is keyed by tile (column-tiles.ts). Null otherwise,
    // and then none of the tile state below is used.
    const [tile_grid, set_tile_grid] = useState<TileGrid | null>(null);
    const tiles_ref = useRef<{
        grid: TileGrid;
        ledger: TileLedger;
        /** The host view every loaded tile was read in. */
        view: number | null;
    } | null>(null);
    const [text_lengths, set_text_lengths] =
        useState<TextLengths | null>(null);
    // The measurement for the default widths: the first row it was asked
    // for in this order, its request, and the timer of a next one.
    const widths_ref = useRef<{
        start: number | null;
        request_id: string;
        timer: ReturnType<typeof setTimeout> | null;
    }>({ start: null, request_id: '', timer: null });
    const next_widths_id = useRef(0);

    const request_page = useCallback(
        (page_start: number) => {
            const request_id = pending_pages.current.track(page_start);
            vscode_api.postMessage({
                type: 'requestRows',
                start: page_start,
                count: page_size_ref.current,
                request_id,
            });
        },
        [vscode_api]
    );

    const reset_widths = useCallback(() => {
        const my_widths = widths_ref.current;
        if (my_widths.timer !== null) clearTimeout(my_widths.timer);
        widths_ref.current = { start: null, request_id: '', timer: null };
    }, []);

    /**
     * Have the host measure the default column widths, as they would be
     * sampled from whole rows: on the first rows of the first page shown
     * in this order. A page further up moves the sample, once the grid
     * rests.
     */
    const measure_widths = useCallback((page_start: number) => {
        const my_widths = widths_ref.current;
        if (my_widths.start !== null && page_start >= my_widths.start) {
            return;
        }
        const ask = (): void => {
            my_widths.timer = null;
            my_widths.request_id = `widths-${next_widths_id.current++}`;
            vscode_api.postMessage({
                type: 'requestTextLengths',
                request_id: my_widths.request_id,
                start: my_widths.start ?? 0,
                count: WIDTH_SAMPLE_ROWS,
            });
        };
        const is_first = my_widths.start === null;
        my_widths.start = page_start;
        if (my_widths.timer !== null) clearTimeout(my_widths.timer);
        if (is_first) ask();
        else my_widths.timer = setTimeout(ask, WIDTH_REST_MS);
    }, [vscode_api]);

    /** The pages the viewport's rows are in; none before there is one. */
    const viewport_page_starts = useCallback((): number[] => {
        const { start, end } = viewport_ref.current;
        return end > start
            ? get_needed_page_starts(start, end, page_size_ref.current)
            : [];
    }, []);

    /**
     * Ask for the tiles on screen that aren't loaded. While two screens'
     * requests are unanswered, nothing: every reply comes back here, for
     * what is on screen by then. So a drag over a slow connection loads
     * where it stops, not all that it passed.
     */
    const request_missing_tiles = useCallback(() => {
        const my_tiles = tiles_ref.current;
        const the_page_starts = viewport_page_starts();
        if (!my_tiles || the_page_starts.length === 0) return;
        const is_held =
            my_tiles.ledger.waiting_count >= 2 * the_page_starts.length;
        for (const my_page_start of is_held ? [] : the_page_starts) {
            const my_request = my_tiles.ledger.ask(
                my_page_start, viewport_ref.current.tiles
            );
            if (!my_request) continue;
            vscode_api.postMessage({
                type: 'requestRows',
                start: my_page_start,
                count: page_size_ref.current,
                columns: tile_variables(my_tiles.grid, my_request.tiles),
                request_id: my_request.request_id,
            });
        }
        // After the cells, so that they don't wait for it.
        measure_widths(the_page_starts[0]);
    }, [vscode_api, measure_widths, viewport_page_starts]);

    useEffect(() => {
        pages_ref.current = pages;
    }, [pages]);

    const visible_sort = useMemo(
        () => visible_sort_state(sort, pending_sort),
        [sort, pending_sort]
    );
    const visible_filter = useMemo(
        () => visible_filter_state(filter, pending_filter),
        [filter, pending_filter]
    );
    const visible_sort_pending = useMemo(
        () => sort_work_pending(sort_pending, pending_sort),
        [sort_pending, pending_sort]
    );
    const visible_filter_pending = useMemo(
        () => filter_work_pending(filter_pending, pending_filter),
        [filter_pending, pending_filter]
    );

    // The visible order changed (a sort/filter applied or a restore
    // settled to a non-natural order): drop the cached pages and re-request
    // the viewport so the host serves rows in the new order. The host has
    // cleared its own cache and bumped its generation, so any in-flight
    // row read under the old order is discarded host-side.
    const reset_pages_and_refetch_viewport = useCallback(() => {
        const my_pages = new Map<number, CellValue[][]>();
        if (tiles_ref.current) {
            tiles_ref.current.ledger.clear();
            tiles_ref.current.view = null;
            pages_ref.current = my_pages;
            order_version_ref.current += 1;
            set_pages(my_pages);
            // The old order's widths stay until the new one's arrive.
            reset_widths();
            request_missing_tiles();
            return;
        }
        const my_loaded_page_starts = pages_ref.current.keys();
        const my_viewport = viewport_ref.current;
        const the_page_starts = page_starts_to_refetch({
            viewport_start: my_viewport.start,
            viewport_end: my_viewport.end,
            page_size: page_size_ref.current,
            loaded_page_starts: my_loaded_page_starts,
        });

        pages_ref.current = my_pages;
        order_version_ref.current += 1;
        set_pages(my_pages);
        pending_pages.current.clear();
        for (const my_start of the_page_starts) {
            request_page(my_start);
        }
    }, [
        request_page,
        reset_widths,
        request_missing_tiles,
    ]);

    useEffect(() => {
        function on_message(event: MessageEvent) {
            const my_msg = event.data as IncomingMessage;

            if (my_msg.type === 'restorePending') {
                // Defer showing the UI until the debounce elapses; a
                // restore that completes sooner clears the timer on
                // 'metadata' below and never flashes the message.
                restore_id_ref.current = my_msg.restore_id;
                set_restore_cancelling(false);
                if (restore_timer.current !== null) {
                    clearTimeout(restore_timer.current);
                }
                const my_info: RestorePendingState = {
                    restore_id: my_msg.restore_id,
                    sort: my_msg.sort,
                    filter: my_msg.filter,
                };
                // If a banner is already visible (a prior restore whose
                // debounce elapsed), swap its wording to this restore at
                // once rather than showing stale text until the timer.
                set_restore_pending(my_prev =>
                    my_prev ? my_info : my_prev
                );
                restore_timer.current = setTimeout(() => {
                    set_restore_pending(my_info);
                    restore_timer.current = null;
                }, RESTORE_DEBOUNCE_MS);
                return;
            }

            if (my_msg.type === 'metadata') {
                // A refresh may have opened another file in this panel.
                set_file_changed(false);
                // Metadata is posted first (paint-first); a `restorePending`
                // for this dataset follows and re-arms the banner. Clearing
                // here resets any stale banner from a prior lifecycle.
                clear_restore_ui();
                timing.on_metadata(my_msg.debug_timing === true);

                const my_pages = new Map<number, CellValue[][]>();
                pages_ref.current = my_pages;
                order_version_ref.current += 1;
                page_size_ref.current = my_msg.page_size ?? PAGE_SIZE;
                const my_grid = tile_grid_for(my_msg);
                tiles_ref.current = my_grid && {
                    grid: my_grid,
                    ledger: new TileLedger(my_grid),
                    view: null,
                };
                set_tile_grid(my_grid);
                reset_widths();
                set_text_lengths(null);
                set_metadata(my_msg);
                set_pages(my_pages);
                pending_pages.current.clear();
                set_sort(my_msg.stored_sort ?? EMPTY_SORT);
                set_pending_sort_state(null);
                set_sort_pending(false);
                set_filter(my_msg.stored_filter ?? EMPTY_FILTER);
                set_pending_filter_state(null);
                set_filter_pending(false);
                set_nobs_effective(undefined);
                set_histograms(new Map());
                requested_histograms.current.clear();
                return;
            }

            const my_tiles = tiles_ref.current;
            if (my_msg.type === 'rowData' && my_tiles) {
                const my_request = my_tiles.ledger.settle(my_msg.request_id);
                if (!my_request) return;
                const my_view = my_msg.view_generation;
                // The host serves another order than the tiles loaded: a
                // sort replaced by a newer one that is still running. A
                // row must not mix two orders, so the older tiles go.
                const is_new_order =
                    my_tiles.view !== null && my_tiles.view !== my_view;
                my_tiles.view = my_view;
                const my_loaded = split_into_tiles(
                    my_tiles.grid, my_request, my_msg.rows
                );
                for (const my_rows of my_loaded.values()) {
                    page_views.current.set(my_rows, my_view);
                }
                set_pages(my_previous => {
                    const my_next = new Map(
                        is_new_order ? [] : my_previous
                    );
                    for (const [my_key, my_rows] of my_loaded) {
                        my_next.set(my_key, my_rows);
                    }
                    pages_ref.current = my_next;
                    return my_next;
                });
                if (is_new_order) {
                    my_tiles.ledger.keep_only(my_msg.request_id);
                    order_version_ref.current += 1;
                    reset_widths();
                }
                request_missing_tiles();
                timing.on_rows();
                return;
            }

            if (my_msg.type === 'rowCells' && my_tiles) {
                set_pages(my_previous => {
                    const my_next = patch_tiles(
                        my_tiles.grid,
                        my_previous,
                        my_msg,
                        my_key => my_tiles.ledger.is_from(
                            my_key, my_msg.request_id
                        ),
                        (my_before, my_after) => {
                            const my_view =
                                page_views.current.get(my_before);
                            if (my_view !== undefined) {
                                page_views.current.set(my_after, my_view);
                            }
                        }
                    );
                    pages_ref.current = my_next;
                    return my_next;
                });
                return;
            }

            if (my_msg.type === 'rowsStale' && my_tiles) {
                // As below: ask again for what is still on screen, but
                // not for tiles that can't be read.
                if (my_msg.failed) {
                    my_tiles.ledger.settle(my_msg.request_id);
                } else {
                    my_tiles.ledger.release(my_msg.request_id);
                }
                request_missing_tiles();
                return;
            }

            if (my_msg.type === 'textLengths') {
                if (my_msg.request_id !== widths_ref.current.request_id) {
                    return;
                }
                set_text_lengths(my_previous =>
                    with_text_lengths(my_previous, my_msg)
                );
                return;
            }

            if (my_msg.type === 'rowData') {
                // Accept only the response for the currently pending request
                // for this page. Sort/filter resets can clear and re-request
                // a page while an older response is still in flight.
                if (!pending_pages.current.accepts(
                    my_msg.start,
                    my_msg.request_id
                )) {
                    return;
                }
                page_request_ids.current.set(my_msg.start, my_msg.request_id);
                page_views.current.set(my_msg.rows, my_msg.view_generation);
                set_pages(my_previous => {
                    const my_next = new Map(my_previous);
                    my_next.set(my_msg.start, my_msg.rows);
                    pages_ref.current = my_next;
                    return my_next;
                });
                timing.on_rows();
                return;
            }

            if (my_msg.type === 'rowCells') {
                if (
                    page_request_ids.current.get(my_msg.start)
                    !== my_msg.request_id
                ) {
                    return;
                }
                set_pages(my_previous => {
                    const my_page = my_previous.get(my_msg.start);
                    if (!my_page) return my_previous;
                    const my_next = new Map(my_previous);
                    const my_patched = my_page.map((my_row, i) => {
                        const my_cells = my_msg.rows[i];
                        if (!my_cells) return my_row;
                        const my_out = my_row.slice();
                        my_msg.columns.forEach((my_col, j) => {
                            my_out[my_col] = my_cells[j];
                        });
                        return my_out;
                    });
                    // The same rows, completed: the same view.
                    const my_view = page_views.current.get(my_page);
                    if (my_view !== undefined) {
                        page_views.current.set(my_patched, my_view);
                    }
                    my_next.set(my_msg.start, my_patched);
                    pages_ref.current = my_next;
                    return my_next;
                });
                return;
            }

            if (my_msg.type === 'sortApplied') {
                // A user sort during a background restore supersedes it;
                // dismiss the restore banner (the host aborted the restore).
                clear_restore_ui();
                const my_outcome = sort_applied_outcome(
                    my_msg.sort,
                    pending_sort_ref.current
                );
                set_sort(my_msg.sort);
                set_pending_sort_state(my_outcome.pending_sort);
                if (my_outcome.refetch_rows) {
                    set_nobs_effective(my_msg.nobs_effective);
                }
                set_sort_pending(false);
                if (my_outcome.refetch_rows) {
                    reset_pages_and_refetch_viewport();
                }
                return;
            }

            if (my_msg.type === 'rowsStale') {
                // The host discarded this read (the order changed while it
                // ran). Ask again if the page is still in view; otherwise
                // ensure_rows asks when it scrolls back.
                if (!pending_pages.current.release(
                    my_msg.start,
                    my_msg.request_id
                )) {
                    return;
                }
                const my_viewport = viewport_ref.current;
                if (
                    my_msg.start < my_viewport.end
                    && my_msg.start + page_size_ref.current
                        > my_viewport.start
                ) {
                    request_page(my_msg.start);
                }
                return;
            }

            if (my_msg.type === 'computeCancelled') {
                // The order on screen is still the applied one; drop the
                // pending chips and show the applied state. A cancelled
                // sort/filter may have superseded a restore, whose banner
                // must not outlive it.
                clear_restore_ui();
                set_sort(my_msg.sort);
                set_pending_sort_state(null);
                set_sort_pending(false);
                set_filter(my_msg.filter);
                set_pending_filter_state(null);
                set_filter_pending(false);
                set_nobs_effective(my_msg.nobs_effective);
                return;
            }

            if (my_msg.type === 'sortStatus') {
                set_sort_pending(my_msg.state === 'pending');
                return;
            }

            if (my_msg.type === 'filterApplied') {
                // A user filter during a background restore supersedes it;
                // dismiss the restore banner (the host aborted the restore).
                clear_restore_ui();
                const my_outcome = filter_applied_outcome(
                    my_msg.filter,
                    pending_filter_ref.current
                );
                set_filter(my_msg.filter);
                set_pending_filter_state(my_outcome.pending_filter);
                if (my_outcome.refetch_rows) {
                    set_nobs_effective(my_msg.nobs_filtered);
                }
                set_filter_pending(false);
                if (my_outcome.refetch_rows) {
                    reset_pages_and_refetch_viewport();
                }
                return;
            }

            if (my_msg.type === 'filterStatus') {
                set_filter_pending(my_msg.state === 'pending');
                return;
            }

            if (my_msg.type === 'restoreSettled') {
                // Ignore a settle from a superseded lifecycle (a reload /
                // refresh started a newer restore, or a user action already
                // dismissed the banner and nulled the id).
                if (my_msg.restore_id !== restore_id_ref.current) {
                    return;
                }
                clear_restore_ui();
                // Switch the (already painted, natural-order) grid to the
                // restored order.
                set_sort(my_msg.sort);
                set_pending_sort_state(null);
                set_filter(my_msg.filter);
                set_pending_filter_state(null);
                set_nobs_effective(my_msg.nobs_effective);
                set_sort_pending(false);
                set_filter_pending(false);
                // Only re-request when the settle actually changed the
                // order. A settle that leaves natural order — no sort keys
                // and no ENABLED filter entry (e.g. Skip, an empty restore,
                // or a restored filter whose entries are all disabled) —
                // leaves the already-painted natural rows valid, so
                // blanking and reloading them would be a pointless flicker.
                const my_order_changed =
                    my_msg.sort.keys.length > 0
                    || my_msg.filter.entries.some(
                        my_entry => my_entry.enabled
                    );
                if (my_order_changed) {
                    reset_pages_and_refetch_viewport();
                }
                return;
            }

            if (my_msg.type === 'copyRows') {
                const my_waiter = copy_rows_waiters.current.get(
                    my_msg.request_id
                );
                if (typeof my_waiter !== 'function') return;
                copy_rows_waiters.current.delete(my_msg.request_id);
                my_waiter(my_msg);
                return;
            }

            if (my_msg.type === 'fullText') {
                const my_waiter = full_text_waiters.current.get(
                    my_msg.request_id
                );
                // Only a request this webview made has a waiter.
                if (typeof my_waiter !== 'function') return;
                full_text_waiters.current.delete(my_msg.request_id);
                my_waiter(my_msg.texts);
                return;
            }

            if (my_msg.type === 'fileChanged') {
                set_file_changed(true);
                return;
            }

            if (my_msg.type === 'histogramData') {
                set_histograms(my_previous => {
                    const my_next = new Map(my_previous);
                    my_next.set(my_msg.col_index, my_msg.bins);
                    return my_next;
                });
                return;
            }
        }

        window.addEventListener('message', on_message);
        vscode_api.postMessage({ type: 'ready' });
        return () => {
            window.removeEventListener('message', on_message);
            if (restore_timer.current !== null) {
                clearTimeout(restore_timer.current);
                restore_timer.current = null;
            }
            reset_widths();
        };
    }, [
        vscode_api,
        timing,
        reset_pages_and_refetch_viewport,
        clear_restore_ui,
        set_pending_sort_state,
        set_pending_filter_state,
        request_page,
        reset_widths,
        request_missing_tiles,
    ]);

    const cancel_restore = useCallback(() => {
        const my_id = restore_id_ref.current;
        if (my_id === null) return;
        set_restore_cancelling(true);
        vscode_api.postMessage({
            type: 'cancelRestore',
            restore_id: my_id,
        });
    }, [vscode_api]);

    const cancel_compute = useCallback(() => {
        vscode_api.postMessage({ type: 'cancelCompute' });
    }, [vscode_api]);

    function ensure_rows(start_row: number, end_row: number) {
        if (tiles_ref.current) {
            request_missing_tiles();
            return;
        }
        const the_page_starts = get_needed_page_starts(
            start_row,
            end_row,
            page_size_ref.current
        );

        for (const my_page_start of the_page_starts) {
            if (
                pages.has(my_page_start)
                || pending_pages.current.has_pending(my_page_start)
            ) {
                continue;
            }
            request_page(my_page_start);
        }
    }

    const update_viewport = useCallback(
        (start_row: number, end_row: number, tiles: number[]) => {
            viewport_ref.current = {
                start: start_row,
                end: end_row,
                tiles,
            };
        },
        []
    );

    const show_tiles = useCallback((tiles: number[]) => {
        viewport_ref.current = { ...viewport_ref.current, tiles };
        request_missing_tiles();
    }, [request_missing_tiles]);

    function get_cell(
        row_index: number,
        var_index: number
    ): CellValue | undefined {
        const my_page_size = page_size_ref.current;
        const my_page_start = Math.floor(row_index / my_page_size)
            * my_page_size;
        if (tile_grid) {
            return get_tile_cell(
                tile_grid,
                pages,
                my_page_start,
                row_index - my_page_start,
                var_index
            );
        }
        const my_page = pages.get(my_page_start);
        if (!my_page) {
            return undefined;
        }
        return my_page[row_index - my_page_start]?.[var_index];
    }

    /** The host view row `row_index`'s page was read in, if loaded. */
    function get_row_view(row_index: number): number | undefined {
        if (tile_grid) {
            // Every tile was read in one view, whichever rows it has: a
            // copy of cells not loaded must match those on screen.
            const [my_tile] = pages.values();
            return my_tile && page_views.current.get(my_tile);
        }
        const my_page_size = page_size_ref.current;
        const my_page_start = Math.floor(row_index / my_page_size)
            * my_page_size;
        const my_page = pages.get(my_page_start);
        return my_page ? page_views.current.get(my_page) : undefined;
    }

    const apply_sort = useCallback(
        (keys: SortKey[], labels_on: boolean) => {
            // Dismiss the restore banner at once: the host's sortApplied
            // can be seconds away for a large user sort, and the saved
            // restore is already superseded.
            clear_restore_ui();
            set_pending_sort_state(build_pending_sort(keys, labels_on));
            vscode_api.postMessage({
                type: 'setSort',
                keys,
                labels_on,
            });
        },
        [vscode_api, clear_restore_ui, set_pending_sort_state]
    );

    const apply_filter = useCallback(
        (entries: FilterEntry[], labels_on: boolean) => {
            clear_restore_ui();
            set_pending_filter_state(
                build_pending_filter(entries, labels_on)
            );
            vscode_api.postMessage({
                type: 'setFilters',
                entries,
                labels_on,
            });
        },
        [vscode_api, clear_restore_ui, set_pending_filter_state]
    );

    const request_histogram = useCallback(
        (col_index: number) => {
            if (requested_histograms.current.has(col_index)) return;
            requested_histograms.current.add(col_index);
            vscode_api.postMessage({
                type: 'requestHistogram',
                col_index,
            });
        },
        [vscode_api]
    );

    const request_full_text = useCallback(
        (cells: { row: number; col: number }[]) =>
            new Promise<string[] | null>(resolve => {
                const my_id = `full-${next_full_text_id.current++}`;
                full_text_waiters.current.set(my_id, resolve);
                vscode_api.postMessage({
                    type: 'requestFullText',
                    request_id: my_id,
                    cells,
                });
            }),
        [vscode_api]
    );

    const request_copy_rows = useCallback(
        (
            start: number,
            count: number,
            col_start: number,
            col_end: number,
            view_generation: number | undefined
        ) => new Promise<CopyRowsRead>((resolve, reject) => {
            const my_id = `copy-${next_copy_rows_id.current++}`;
            copy_rows_waiters.current.set(my_id, my_msg => {
                if (my_msg.rows && my_msg.view_generation !== undefined) {
                    resolve({
                        rows: my_msg.rows,
                        view_generation: my_msg.view_generation,
                    });
                } else {
                    reject(new Error(
                        my_msg.message ?? 'the rows could not be read'
                    ));
                }
            });
            vscode_api.postMessage({
                type: 'requestCopyRows',
                request_id: my_id,
                start,
                count,
                col_start,
                col_end,
                ...(view_generation !== undefined && { view_generation }),
            });
        }),
        [vscode_api]
    );

    const order_version = useCallback(() => order_version_ref.current, []);

    return {
        metadata,
        ensure_rows,
        get_cell,
        pages,
        tile_grid,
        text_lengths,
        vscode_api,
        sort: visible_sort,
        sort_pending: visible_sort_pending,
        filter: visible_filter,
        filter_pending: visible_filter_pending,
        nobs_effective,
        apply_sort,
        apply_filter,
        histograms,
        request_histogram,
        update_viewport,
        show_tiles,
        restore_pending,
        restore_cancelling,
        cancel_restore,
        cancel_compute,
        request_full_text,
        request_copy_rows,
        get_row_view,
        order_version,
        file_changed,
    };
}
