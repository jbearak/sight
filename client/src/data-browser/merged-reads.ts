/**
 * The file reads behind a {@link DtaSource}, with nearby rows of a page
 * read together.
 *
 * dta-parser reads a page of listed rows one run of consecutive rows at
 * a time. A filter that keeps a tenth to nine tenths of the rows leaves
 * small gaps between runs, so a 200-row page takes up to 200 reads, each
 * a round trip on a network drive. {@link MergedReads.read} is the
 * function dta-parser reads the file through: given a plan of the
 * stretches a page's runs fall in, it reads each stretch once and
 * answers the runs from it.
 *
 * A read is only ever answered with the bytes at the offset it asked
 * for, so a plan that does not match what dta-parser asks for costs
 * reads, never a wrong value.
 *
 * Nothing here imports `vscode`.
 */

import * as fs from 'fs';

/** Rows `start` to `start + len`, consecutive in the file. */
export interface RowRun {
    start: number;
    len: number;
}

/** Where the rows are in the file. */
export interface RowLayout {
    /** Offset of row 0. */
    offset: number;
    /** Bytes per row. */
    width: number;
}

/** A stretch of the file that covers two or more runs of a page. */
export interface ReadSpan {
    offset: number;
    length: number;
}

/** The most bytes between two runs that are read rather than skipped. */
export const MAX_GAP_BYTES = 16 * 1024;

/**
 * The most bytes read between runs for each call saved, on average over
 * a merged read. A file in the operating system's cache takes about as
 * long to read 10 KB more as to make another call, so below that a local
 * file is read no slower. It also bounds what a page reads: at most
 * about 1.6 MB more for 200 rows.
 */
export const MAX_MEAN_GAP_BYTES = 8 * 1024;

/**
 * The most bytes one merged read covers, and so the most held at once.
 * Network filesystems split longer reads anyway.
 */
export const MAX_SPAN_BYTES = 1024 * 1024;

/** The largest single `readSync`, as dta-parser's own reader has it. */
const MAX_READ_BYTES = 2 ** 30;

/**
 * The stretches to read for `runs`, in the order given. Runs are joined
 * while the gaps between them are within {@link MAX_GAP_BYTES} and
 * {@link MAX_MEAN_GAP_BYTES}. A run with no near neighbor is left out
 * and read on its own, as are most runs of a page in a sorted order.
 */
export function plan_spans(
    runs: readonly RowRun[],
    layout: RowLayout
): ReadSpan[] {
    const the_spans: ReadSpan[] = [];
    let i = 0;
    while (i < runs.length) {
        const my_start = runs[i].start;
        let my_end = my_start + runs[i].len;
        let my_gaps_bytes = 0;
        let my_next = i + 1;
        for (; my_next < runs.length; my_next++) {
            const my_run = runs[my_next];
            const my_gap_bytes = (my_run.start - my_end) * layout.width;
            const my_run_end = my_run.start + my_run.len;
            const my_calls_saved = my_next - i;
            if (
                my_gap_bytes < 0
                || my_gap_bytes > MAX_GAP_BYTES
                || my_gaps_bytes + my_gap_bytes
                    > my_calls_saved * MAX_MEAN_GAP_BYTES
                || (my_run_end - my_start) * layout.width > MAX_SPAN_BYTES
            ) {
                break;
            }
            my_gaps_bytes += my_gap_bytes;
            my_end = my_run_end;
        }
        if (my_next > i + 1) {
            the_spans.push({
                offset: layout.offset + my_start * layout.width,
                length: (my_end - my_start) * layout.width,
            });
        }
        i = my_next;
    }
    return the_spans;
}

export class MergedReads {
    /** Stretches still to come, for the read under way. */
    private spans: readonly ReadSpan[] = [];
    private next = 0;
    /** The stretch that answers reads now; it is in {@link buffer}. */
    private held: ReadSpan | null = null;
    /** The stretch whose bytes {@link buffer} has, if any. */
    private buffered: ReadSpan | null = null;
    /**
     * Kept from page to page and never past {@link MAX_SPAN_BYTES}: a new
     * one for each read costs more than the calls saved on a local disk.
     */
    private buffer = new Uint8Array(0);
    /** The reads asked for since {@link observe} began, if it runs. */
    private observed: ReadSpan[] | null = null;

    constructor(private readonly fd: number) {}

    /** Fill `into` from the file at `offset`: dta-parser's `ReadAt`. */
    readonly read = (into: Uint8Array, offset: number): void => {
        this.observed?.push({ offset, length: into.length });
        const my_held = this.held_for(offset, into.length);
        if (my_held) {
            const my_from = offset - my_held.offset;
            into.set(this.buffer.subarray(my_from, my_from + into.length));
        } else {
            this.read_file(into, offset);
        }
    };

    /**
     * Answer reads from `spans` where they cover them, until {@link end}.
     * A second pass over the same page's spans may use the stretch the
     * first one read last. A page has its own span objects, so no bytes
     * are used again for another one: the file may have changed.
     */
    begin(spans: readonly ReadSpan[]): void {
        this.spans = spans;
        this.next = 0;
        this.held = null;
    }

    /** Read everything from the file again. */
    end(): void {
        this.begin([]);
    }

    /** Run `action` and return the reads dta-parser asked for in it. */
    observe(action: () => void): ReadSpan[] {
        const the_reads: ReadSpan[] = [];
        this.observed = the_reads;
        try {
            action();
        } finally {
            this.observed = null;
        }
        return the_reads;
    }

    /** The stretch that covers a read, read now if it is the next one. */
    private held_for(offset: number, length: number): ReadSpan | null {
        if (this.held && covers(this.held, offset, length)) return this.held;
        if (this.next === this.spans.length) return null;
        const my_span = this.spans[this.next];
        if (!covers(my_span, offset, length)) return null;
        this.next++;
        this.held = null;
        if (this.buffered !== my_span && !this.fill_buffer(my_span)) {
            // The bytes between the rows may be what cannot be read.
            // Read the rest of the page run by run, so it fails only if
            // a row on it does.
            this.end();
            return null;
        }
        this.held = my_span;
        return my_span;
    }

    /** Read `span` into {@link buffer}; false if it cannot be read. */
    private fill_buffer(span: ReadSpan): boolean {
        this.buffered = null;
        if (this.buffer.length < span.length) {
            this.buffer = new Uint8Array(span.length);
        }
        try {
            this.read_file(this.buffer.subarray(0, span.length), span.offset);
        } catch {
            return false;
        }
        this.buffered = span;
        return true;
    }

    private read_file(into: Uint8Array, offset: number): void {
        let my_done = 0;
        while (my_done < into.length) {
            const my_count = fs.readSync(
                this.fd,
                into,
                my_done,
                Math.min(into.length - my_done, MAX_READ_BYTES),
                offset + my_done
            );
            if (my_count === 0) throw new RangeError('unexpected end of file');
            my_done += my_count;
        }
    }
}

function covers(span: ReadSpan, offset: number, length: number): boolean {
    return offset >= span.offset
        && offset + length <= span.offset + span.length;
}
