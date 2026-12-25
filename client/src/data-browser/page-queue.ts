/**
 * What the row reader (row-reader-worker.ts) reads next.
 *
 * Dragging the scrollbar asks for every page it passes, faster than a
 * wide or slow file can be read. Read in the order asked for, the rows
 * the drag stops on come last. So the pages of the newest view are read
 * first, and pages too old to be on screen are dropped unread.
 *
 * Reads for a copy keep their place: one is never dropped, waits only
 * for requests made before it, and is not overtaken by later ones.
 */

/** Rows of the grid, in the order shown. */
export interface GridRows {
    start: number;
    count: number;
}

/** A request to read; `grid` is set only when it is a grid page. */
export interface QueuedRead {
    grid?: GridRows;
}

/** Rows a usual window shows, with the 10 the grid reads ahead. */
const VIEW_ROWS = 50;

/**
 * More rows than a window shows (8,704 px of them), so that no page on
 * screen is dropped. If one ever is, the webview asks for it again; that
 * ends, because the reader reads a page between one round and the next.
 */
const TALLEST_VIEW_ROWS = 256;

/** The most pages of `page_rows` rows that `view_rows` rows touch. */
function pages_in_view(view_rows: number, page_rows: number): number {
    return Math.ceil(view_rows / Math.max(1, page_rows)) + 1;
}

export class PageQueue<T extends QueuedRead> {
    /** In the order asked for. */
    private readonly waiting: T[] = [];
    private grid_count = 0;

    /**
     * Add a request. Returns the oldest grid page, now dropped, if more
     * are waiting than the tallest view needs.
     */
    push(request: T): T | null {
        this.waiting.push(request);
        if (!request.grid) return null;
        this.grid_count++;
        const my_limit = pages_in_view(
            TALLEST_VIEW_ROWS, request.grid.count
        );
        if (this.grid_count <= my_limit) return null;
        return this.take(this.waiting.findIndex(my_r => my_r.grid));
    }

    /** Take the request to read next; null when none is waiting. */
    next(): T | null {
        if (this.waiting.length === 0) return null;
        const my_copy = this.waiting.findIndex(my_r => !my_r.grid);
        if (my_copy === 0) return this.take(0);
        // The newest page, or the top of the view it completes: the
        // webview asks for a view's pages from the top down, and a
        // small scroll down for the page below the last.
        const my_newest = (my_copy < 0 ? this.waiting.length : my_copy) - 1;
        let i = my_newest;
        const my_oldest = my_newest + 1 - pages_in_view(
            VIEW_ROWS, this.waiting[i].grid?.count ?? 1
        );
        while (
            i > Math.max(0, my_oldest)
            && follows(this.waiting[i - 1].grid, this.waiting[i].grid)
        ) {
            i--;
        }
        return this.take(i);
    }

    private take(index: number): T {
        const [my_request] = this.waiting.splice(index, 1);
        if (my_request.grid) this.grid_count--;
        return my_request;
    }
}

/** Whether page `next` starts where `page` ends. */
function follows(
    page: GridRows | undefined,
    next: GridRows | undefined
): boolean {
    return page !== undefined
        && next !== undefined
        && page.start + page.count === next.start;
}
