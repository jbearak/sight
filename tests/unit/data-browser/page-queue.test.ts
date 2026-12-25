import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import {
    PageQueue,
    type GridRows,
} from '../../../client/src/data-browser/page-queue';
import { page_size_for_column_count } from '../../../client/src/data-browser/page-size';
import { get_needed_page_starts } from '../../../client/src/data-browser/webview/grid-model';

/** A grid page (`grid` set) or a read for a copy. */
interface Read {
    id: number;
    grid?: GridRows;
}

/** Rows in a page of a file with 5,000 variables (13). */
const WIDE_PAGE = page_size_for_column_count(5000);

function page(start: number, count = WIDE_PAGE): Read {
    return { id: start, grid: { start, count } };
}

/** The pages the webview asks for to show `rows` rows from `first`. */
function view_pages(first: number, rows: number, count = WIDE_PAGE): Read[] {
    return get_needed_page_starts(first, first + rows, count)
        .map(my_start => page(my_start, count));
}

function drain(queue: PageQueue<Read>): number[] {
    const the_ids: number[] = [];
    for (
        let my_read = queue.next();
        my_read !== null;
        my_read = queue.next()
    ) {
        the_ids.push(my_read.id);
    }
    return the_ids;
}

describe('PageQueue', () => {
    it('reads the view a drag stops on first, from the top down', () => {
        const my_queue = new PageQueue<Read>();
        let the_last: Read[] = [];
        let my_asked = 0;
        for (let my_step = 0; my_step < 60; my_step++) {
            the_last = view_pages(my_step * 10_000, 50);
            for (const my_page of the_last) {
                my_queue.push(my_page);
                my_asked++;
            }
        }
        const the_ids = drain(my_queue);
        expect(the_ids.slice(0, the_last.length))
            .toEqual(the_last.map(my_page => my_page.id));
        // The pages passed long before are not read at all.
        expect(my_asked).toBeGreaterThan(240);
        expect(the_ids.length).toBeLessThan(25);
    });

    it('reads a small scroll down in the order asked for', () => {
        // Pages of a usual view and the ones just below it: the row now
        // on screen must not wait for the rows read ahead of it.
        for (const my_count of [1, WIDE_PAGE, 131, 200]) {
            const the_pages = view_pages(0, 50, my_count);
            const my_queue = new PageQueue<Read>();
            for (const my_page of the_pages) my_queue.push(my_page);
            expect(drain(my_queue)).toEqual(the_pages.map(my_p => my_p.id));
        }
    });

    it('never shows the end of a scroll down later than in order', () => {
        // Scroll some rows a turn, asking for pages as the webview does,
        // while a page read takes some turns. Returns the turn the last
        // view is whole, reading in the order `next` gives.
        const scroll = (
            my_rows: number,
            my_read_turns: number,
            push: (read: Read) => void,
            next: () => Read | null
        ): number => {
            const the_asked = new Set<number>();
            let the_view = new Set<number>();
            let my_free_at = 0;
            let my_shown_at = 0;
            for (let my_turn = 0; my_turn < 1000; my_turn++) {
                if (my_turn <= 60) {
                    const the_pages = view_pages(my_turn * my_rows, 50);
                    the_view = new Set(the_pages.map(my_p => my_p.id));
                    for (const my_page of the_pages) {
                        if (the_asked.has(my_page.id)) continue;
                        the_asked.add(my_page.id);
                        push(my_page);
                    }
                }
                if (my_turn < my_free_at) continue;
                const my_read = next();
                if (!my_read) continue;
                my_free_at = my_turn + my_read_turns;
                if (the_view.has(my_read.id)) my_shown_at = my_free_at;
            }
            return my_shown_at;
        };
        for (const my_rows of [1, 2, 3, 5, 8, 13, 20]) {
            for (const my_read_turns of [1, 2, 3, 4, 5, 6, 8, 10]) {
                const the_waiting: Read[] = [];
                const my_in_order = scroll(
                    my_rows, my_read_turns,
                    my_read => { the_waiting.push(my_read); },
                    () => the_waiting.shift() ?? null
                );
                const my_queue = new PageQueue<Read>();
                const my_newest_first = scroll(
                    my_rows, my_read_turns,
                    my_read => { my_queue.push(my_read); },
                    () => my_queue.next()
                );
                expect(my_newest_first).toBeLessThanOrEqual(my_in_order);
            }
        }
    });

    it('never drops a page of the view asked for last, however tall', () => {
        fc.assert(fc.property(
            fc.integer({ min: 1, max: 120_000 }),
            fc.integer({ min: 1, max: 256 }),
            fc.array(fc.nat(1_000_000), { maxLength: 30 }),
            fc.nat(1_000_000),
            (my_nvar, my_rows, the_passed, my_first) => {
                const my_count = page_size_for_column_count(my_nvar);
                const my_queue = new PageQueue<Read>();
                for (const my_start of the_passed) {
                    for (const my_page of view_pages(my_start, 50, my_count)) {
                        my_queue.push(my_page);
                    }
                }
                const the_view = view_pages(my_first, my_rows, my_count);
                const the_dropped = the_view
                    .map(my_page => my_queue.push(my_page))
                    .filter(my_read => my_read !== null);
                for (const my_page of the_view) {
                    expect(the_dropped).not.toContain(my_page);
                }
            }
        ));
    });

    it('keeps reads for a copy in their place, and reads every one', () => {
        // A copy, or a page, or a turn of the reader.
        fc.assert(fc.property(
            fc.array(fc.oneof(
                fc.constant('copy' as const),
                fc.constant('read' as const),
                fc.nat(2000).map(my_n => my_n * WIDE_PAGE)
            ), { maxLength: 200 }),
            the_events => {
                const my_queue = new PageQueue<Read>();
                const the_copies: number[] = [];
                const the_dropped: number[] = [];
                const the_read: number[] = [];
                the_events.forEach((my_event, id) => {
                    if (my_event === 'read') {
                        const my_read = my_queue.next();
                        if (my_read) the_read.push(my_read.id);
                        return;
                    }
                    if (my_event === 'copy') the_copies.push(id);
                    const my_dropped = my_queue.push(my_event === 'copy'
                        ? { id }
                        : { id, grid: { start: my_event, count: WIDE_PAGE } });
                    if (my_dropped) the_dropped.push(my_dropped.id);
                });
                the_read.push(...drain(my_queue));

                // Every request is answered once: read or dropped.
                const my_asked = the_events
                    .flatMap((my_event, id) => my_event === 'read' ? [] : [id]);
                expect([...the_read, ...the_dropped].sort((a, b) => a - b))
                    .toEqual(my_asked);
                // A copy waits for nothing asked for after it, and
                // nothing asked for before it is left for later.
                const the_copy_set = new Set(the_copies);
                the_read.forEach((id, i) => {
                    if (!the_copy_set.has(id)) return;
                    for (const my_before of the_read.slice(0, i)) {
                        expect(my_before).toBeLessThan(id);
                    }
                    for (const my_after of the_read.slice(i + 1)) {
                        expect(my_after).toBeGreaterThan(id);
                    }
                });
                expect(the_dropped.some(id => the_copy_set.has(id)))
                    .toBe(false);
            }
        ));
    });

    it('settles when the webview asks again for pages on screen', () => {
        // A view taller than any screen, so that pages on it are
        // dropped: the webview asks for each again (rowsStale).
        const my_queue = new PageQueue<Read>();
        const the_view = view_pages(0, 2000, 1);
        let the_asks = the_view;
        let my_ask_count = 0;
        const the_shown = new Set<number>();
        while (the_shown.size < the_view.length) {
            const the_dropped: Read[] = [];
            for (const my_page of the_asks) {
                my_ask_count++;
                const my_dropped = my_queue.push(my_page);
                if (my_dropped) the_dropped.push(my_dropped);
            }
            the_asks = the_dropped;
            const my_read = my_queue.next();
            // Each round shows one more page, so the rounds end.
            expect(my_read).not.toBeNull();
            expect(the_shown.has(my_read!.id)).toBe(false);
            the_shown.add(my_read!.id);
        }
        expect(the_asks).toEqual([]);
        expect(my_ask_count).toBeGreaterThan(the_view.length);
    });
});
