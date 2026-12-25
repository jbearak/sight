import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import * as fc from 'fast-check';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { writeDta } from '@jbearak/dta-parser';
import { DtaSource } from '../../../client/src/data-browser/dta-source';
import {
    MAX_GAP_BYTES,
    MAX_MEAN_GAP_BYTES,
    MAX_SPAN_BYTES,
    plan_spans,
} from '../../../client/src/data-browser/merged-reads';
import { group_contiguous_runs } from '../../../client/src/data-browser/permuted-rows';

const FIXTURE_DIR = path.join(import.meta.dir, '../../fixtures/dta');

type ReadSync = (
    fd: number,
    into: Uint8Array,
    into_offset: number,
    length: number,
    position: number
) => number;

const real_read_sync = fs.readSync as unknown as ReadSync;

/**
 * Bun gives ES modules and CommonJS packages (dta-parser) separate `fs`
 * objects. Both are watched, so the tests do not depend on which of them
 * reads the file.
 */
const EACH_FS = [fs, createRequire(import.meta.url)('fs') as typeof fs];

/** Run `action` with every `readSync` answered by `read_sync`. */
function with_read_sync<T>(read_sync: ReadSync, action: () => T): T {
    const the_spies = EACH_FS.map(my_fs =>
        spyOn(my_fs, 'readSync').mockImplementation(
            read_sync as unknown as typeof fs.readSync
        )
    );
    try {
        return action();
    } finally {
        for (const my_spy of the_spies) my_spy.mockRestore();
    }
}

/** What `action` read, as [position, bytes] of each call. */
function reads_of(action: () => unknown): [number, number][] {
    const the_reads: [number, number][] = [];
    with_read_sync((fd, into, into_offset, length, position) => {
        const my_count = real_read_sync(
            fd, into, into_offset, length, position
        );
        the_reads.push([position, my_count]);
        return my_count;
    }, action);
    return the_reads;
}

const total_bytes = (reads: [number, number][]): number =>
    reads.reduce((my_sum, [, my_bytes]) => my_sum + my_bytes, 0);

const NOBS = 20_000;
/** id (8) + code (1) + name (str8) + note (strL pointer, 8). */
const ROW_BYTES = 25;
const NOTE = 3;

let the_dir = '';
let the_path = '';

function dataset(nobs: number, first_id = 0): Uint8Array {
    const column = <T>(cell: (row: number) => T): T[] =>
        Array.from({ length: nobs }, (_, i) => cell(i));
    return writeDta({
        valueLabels: { codes: new Map([[0, 'none'], [1, 'some']]) },
        variables: [
            { name: 'id', type: 'double', values: column(i => first_id + i) },
            {
                name: 'code',
                type: 'byte',
                values: column(i => i % 7 === 0 ? null : i % 3),
                valueLabels: 'codes',
            },
            {
                name: 'name',
                values: column(i => `n${String(i).padStart(7, '0')}`),
            },
            {
                name: 'note',
                type: 'strL',
                values: column(i => i % 5 === 0
                    ? `long ${i} `.repeat(60)
                    : `note ${i}`),
            },
        ],
    });
}

beforeAll(() => {
    the_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sight-merged-'));
    the_path = path.join(the_dir, 'data.dta');
    fs.writeFileSync(the_path, dataset(NOBS));
});

afterAll(() => {
    fs.rmSync(the_dir, { recursive: true, force: true });
});

/** A page of `count` rows, each `step` after the one before. */
const every = (step: number, count: number, first = 0): number[] =>
    Array.from({ length: count }, (_, i) => first + i * step);

describe('reads of a filtered page', () => {
    it('reads nearby rows together', () => {
        const my_source = DtaSource.open(the_path);
        try {
            const the_rows = every(3, 200, 600);
            let the_page: unknown[][] = [];
            const the_reads = reads_of(() => {
                the_page = my_source.read_page({ rows: the_rows }, [0, 1, 2]);
            });
            // One to find the rows, one for the page: a read per row
            // (200) without merging.
            expect(the_reads.length).toBe(2);
            expect(the_page.map(my_row => my_row[0])).toEqual(the_rows);
            // The layout is known from then on.
            expect(reads_of(() => {
                my_source.read_page({ rows: every(2, 200, 9000) }, [0, 1, 2]);
            }).length).toBe(1);
        } finally {
            my_source.close();
        }
    });

    it('reads the rows of strL columns together too', () => {
        const my_source = DtaSource.open(the_path);
        try {
            my_source.read_page({ start: 0, count: 1 }, [NOTE]);
            const the_rows = every(2, 200);
            const my_strls = fs.readFileSync(the_path).indexOf('<strls>');
            const the_reads = reads_of(() => {
                my_source.read_page({ rows: the_rows }, [0, NOTE]);
            });
            // One to find the rows, and one for them that serves both kinds
            // of column: 400 without merging. The text of each strL is
            // read as before.
            const the_row_reads = the_reads.filter(
                ([my_position]) => my_position < my_strls
            );
            expect(the_row_reads.length).toBe(2);
        } finally {
            my_source.close();
        }
    });

    it('does not read over wide gaps, or add reads to a sorted page', () => {
        const my_source = DtaSource.open(the_path);
        try {
            const my_step = Math.ceil(MAX_MEAN_GAP_BYTES / ROW_BYTES) + 2;
            const the_sparse = every(my_step, 25);
            // Finds the rows, which only the first page does.
            my_source.read_page({ rows: [0, 9] }, [0]);
            const the_reads = reads_of(() => {
                my_source.read_page({ rows: the_sparse }, [0]);
            });
            expect(the_reads.length).toBe(25);
            expect(total_bytes(the_reads)).toBe(25 * ROW_BYTES);

            // Descending, so no two rows are ahead of one another.
            const the_reversed = every(3, 100).reverse();
            const the_sorted = reads_of(() => {
                my_source.read_page({ rows: the_reversed }, [0]);
            });
            expect(the_sorted.length).toBe(100);
            expect(total_bytes(the_sorted)).toBe(100 * ROW_BYTES);
        } finally {
            my_source.close();
        }
    });

    it('leaves an unfiltered page as one read of its rows', () => {
        const my_source = DtaSource.open(the_path);
        try {
            const the_reads = reads_of(() => {
                my_source.read_page({ start: 100, count: 200 }, [0, 1, 2]);
            });
            expect(the_reads.map(my_read => my_read[1]))
                .toEqual([200 * ROW_BYTES]);
        } finally {
            my_source.close();
        }
    });
});

describe('plan_spans', () => {
    it('covers runs in order, within its limits', () => {
        fc.assert(fc.property(
            fc.array(fc.nat(5000), { maxLength: 300 }),
            fc.boolean(),
            fc.integer({ min: 1, max: 60_000 }),
            fc.nat(2 ** 40),
            (the_rows, my_filtered, width, offset) => {
                const the_page = my_filtered
                    ? [...new Set(the_rows)].sort((a, b) => a - b)
                    : the_rows;
                const the_runs = group_contiguous_runs(the_page);
                const the_spans = plan_spans(the_runs, { offset, width });
                let my_run = 0;
                for (const my_span of the_spans) {
                    const my_end = my_span.offset + my_span.length;
                    const at = (row: number): number => offset + row * width;
                    while (at(the_runs[my_run].start) !== my_span.offset) {
                        my_run++;
                    }
                    let my_covered = 0;
                    let my_gaps_bytes = 0;
                    let my_reached = my_span.offset;
                    while (
                        my_run < the_runs.length
                        && at(the_runs[my_run].start) >= my_reached
                        && at(the_runs[my_run].start) < my_end
                    ) {
                        const { start, len } = the_runs[my_run];
                        const my_gap_bytes = at(start) - my_reached;
                        expect(my_gap_bytes).toBeLessThanOrEqual(MAX_GAP_BYTES);
                        my_gaps_bytes += my_gap_bytes;
                        my_reached = at(start + len);
                        my_covered++;
                        my_run++;
                    }
                    expect(my_reached).toBe(my_end);
                    expect(my_covered).toBeGreaterThan(1);
                    expect(my_gaps_bytes).toBeLessThanOrEqual(
                        (my_covered - 1) * MAX_MEAN_GAP_BYTES
                    );
                    expect(my_span.length).toBeLessThanOrEqual(MAX_SPAN_BYTES);
                }
            }
        ));
    });

    it('splits a page that needs more than one merged read', () => {
        const my_layout = { offset: 7, width: 5000 };
        const the_runs = every(2, 200).map(start => ({ start, len: 1 }));
        const the_spans = plan_spans(the_runs, my_layout);
        expect(the_spans.length).toBe(2);
        const my_total = the_spans.reduce((a, my_s) => a + my_s.length, 0);
        expect(my_total).toBeLessThanOrEqual(399 * my_layout.width);
    });

    it('joins a wider gap only where nearer runs make up for it', () => {
        const my_layout = { offset: 0, width: 1024 };
        const runs = (...the_starts: number[]): { start: number; len: number }[] =>
            the_starts.map(start => ({ start, len: 1 }));
        // Alone, a 12 KB gap costs more than the call it saves.
        expect(plan_spans(runs(0, 13), my_layout)).toEqual([]);
        expect(plan_spans(runs(0, 2, 15), my_layout))
            .toEqual([{ offset: 0, length: 16 * 1024 }]);
        // Never one of more than 16 KB.
        expect(plan_spans(runs(0, 2, 4, 6, 24), my_layout))
            .toEqual([{ offset: 0, length: 7 * 1024 }]);
    });
});

describe('cells of merged pages', () => {
    // One file of each release the browser reads, with value labels,
    // missing codes and strLs.
    const FIXTURES = [
        'auto_v114.dta',
        'auto_v117.dta',
        'auto_v118.dta',
        'auto_v119.dta',
        'missing_values_v115.dta',
        'missing_values_v118.dta',
        'strl_test_v118.dta',
        'value_labels_v117.dta',
        'wide_v115.dta',
    ];

    it('are those of the rows read on their own', () => {
        for (const my_path of [
            the_path,
            ...FIXTURES.map(my_name => path.join(FIXTURE_DIR, my_name)),
        ]) {
            const my_source = DtaSource.open(my_path);
            try {
                const my_nobs = my_source.nobs;
                const the_columns = my_source.column_range();
                const the_all = my_source.read_page(
                    { start: 0, count: my_nobs },
                    the_columns
                );
                const my_last_page = Math.max(0, my_nobs - 300);
                fc.assert(fc.property(
                    fc.uniqueArray(
                        fc.oneof(
                            fc.nat(my_nobs - 1),
                            fc.integer({ min: my_last_page, max: my_nobs - 1 }),
                            fc.constant(my_nobs - 1)
                        ),
                        { minLength: 1, maxLength: 200 }
                    ),
                    fc.boolean(),
                    fc.shuffledSubarray(the_columns, { minLength: 1 }),
                    (the_rows, my_sorted, the_wanted) => {
                        if (!my_sorted) the_rows.sort((a, b) => a - b);
                        expect(
                            my_source.read_page({ rows: the_rows }, the_wanted)
                        ).toEqual(the_rows.map(my_row =>
                            the_wanted.map(my_col => the_all[my_row][my_col])
                        ));
                    }
                ), { numRuns: 30 });
            } finally {
                my_source.close();
            }
        }
    });

    it('come from the right place past 4 GB', () => {
        // A file of 6 GB, told by its row numbers: the header of a real
        // two-row file, rows made as they are read, and its end moved.
        const my_real = Buffer.from(writeDta({
            variables: [
                { name: 'id', type: 'double', values: [0, 1] },
                { name: 'pad', type: 'double', values: [0, 0] },
            ],
        }));
        const my_width = 16;
        const my_nobs = 6 * 2 ** 30 / my_width;
        const my_data = my_real.indexOf('<data>') + '<data>'.length;
        const my_moved = (my_nobs - 2) * my_width;
        const my_data_end = my_data + my_nobs * my_width;
        const my_n = my_real.indexOf('<N>') + '<N>'.length;
        my_real.writeBigUInt64LE(BigInt(my_nobs), my_n);
        const my_map = my_real.indexOf('<map>') + '<map>'.length;
        for (let i = 10; i < 14; i++) {
            const my_at = my_map + i * 8;
            my_real.writeBigUInt64LE(
                my_real.readBigUInt64LE(my_at) + BigInt(my_moved),
                my_at
            );
        }
        const my_fd = fs.openSync(the_path, 'r');
        const my_size = my_real.length + my_moved;
        const the_stats = EACH_FS.map(my_fs =>
            spyOn(my_fs, 'fstatSync').mockImplementation(
                (() => ({ size: my_size })) as unknown as typeof fs.fstatSync
            )
        );
        const the_reads: number[] = [];
        const read_sync: ReadSync = (_fd, into, into_offset, length, position) => {
            the_reads.push(position);
            const my_row_bytes = Buffer.alloc(my_width);
            for (let i = 0; i < length; i++) {
                const my_at = position + i;
                if (my_at < my_data || my_at >= my_data_end) {
                    into[into_offset + i] = my_real[
                        my_at < my_data ? my_at : my_at - my_moved
                    ];
                    continue;
                }
                const my_in_row = (my_at - my_data) % my_width;
                if (i === 0 || my_in_row === 0) {
                    my_row_bytes.writeDoubleLE(
                        Math.floor((my_at - my_data) / my_width)
                    );
                }
                into[into_offset + i] = my_row_bytes[my_in_row];
            }
            return length;
        };
        try {
            with_read_sync(read_sync, () => {
                const my_source = DtaSource.open(my_fd);
                try {
                    expect(my_source.nobs).toBe(my_nobs);
                    // Across 4 GB, and the last rows of the file.
                    for (const my_first of [
                        Math.floor(2 ** 32 / my_width) - 200,
                        my_nobs - 598,
                    ]) {
                        const the_rows = every(3, 200, my_first);
                        the_reads.length = 0;
                        expect(
                            my_source.read_page({ rows: the_rows }, [0])
                                .map(my_row => my_row[0])
                        ).toEqual(the_rows);
                        expect(the_reads.length).toBeLessThanOrEqual(2);
                        expect(the_reads.at(-1)).toBeGreaterThan(2 ** 31);
                    }
                } finally {
                    my_source.close();
                }
            });
        } finally {
            for (const my_spy of the_stats) my_spy.mockRestore();
            fs.closeSync(my_fd);
        }
    });
});

describe('a file that fails or changes', () => {
    const the_rows = every(3, 200, 600);

    it('fills a page from short reads', () => {
        const my_source = DtaSource.open(the_path);
        try {
            const the_page = with_read_sync(
                (fd, into, into_offset, length, position) => real_read_sync(
                    fd, into, into_offset, Math.min(length, 700), position
                ),
                () => my_source.read_page({ rows: the_rows }, [0])
            );
            expect(the_page.map(my_row => my_row[0])).toEqual(the_rows);
        } finally {
            my_source.close();
        }
    });

    it('reads row by row when only the bytes between rows cannot be read', () => {
        const my_source = DtaSource.open(the_path);
        try {
            let my_failures = 0;
            const the_page = with_read_sync(
                (fd, into, into_offset, length, position) => {
                    if (length > ROW_BYTES) {
                        my_failures++;
                        throw new Error('EIO: i/o error, read');
                    }
                    return real_read_sync(
                        fd, into, into_offset, length, position
                    );
                },
                () => my_source.read_page({ rows: the_rows }, [0])
            );
            expect(the_page.map(my_row => my_row[0])).toEqual(the_rows);
            expect(my_failures).toBe(1);
        } finally {
            my_source.close();
        }
    });

    it('fails the page, and not the next one, when reads fail', () => {
        const my_source = DtaSource.open(the_path);
        try {
            let my_calls = 0;
            const my_cause = new Error('EIO: i/o error, read');
            expect(() => with_read_sync(
                () => {
                    my_calls++;
                    throw my_cause;
                },
                () => my_source.read_page({ rows: the_rows }, [0])
            )).toThrow(expect.objectContaining({
                code: 'DTA_IO',
                cause: my_cause,
            }));
            expect(my_calls).toBeLessThanOrEqual(3);
            expect(
                my_source.read_page({ rows: the_rows }, [0])
                    .map(my_row => my_row[0])
            ).toEqual(the_rows);
        } finally {
            my_source.close();
        }
    });

    it('fails a page past the end of a file cut short', () => {
        const my_copy = path.join(the_dir, 'cut.dta');
        fs.copyFileSync(the_path, my_copy);
        const my_source = DtaSource.open(my_copy);
        try {
            my_source.read_page({ rows: the_rows }, [0]);
            fs.truncateSync(my_copy, 100_000);
            expect(() => my_source.read_page(
                { rows: every(3, 200, NOBS - 600) },
                [0]
            )).toThrow(expect.objectContaining({ code: 'DTA_IO' }));
            // Rows still in the file read as before.
            expect(
                my_source.read_page({ rows: the_rows }, [0])
                    .map(my_row => my_row[0])
            ).toEqual(the_rows);
        } finally {
            my_source.close();
        }
    });

    it('keeps no bytes from one page to the next', () => {
        const my_copy = path.join(the_dir, 'rewritten.dta');
        fs.writeFileSync(my_copy, dataset(NOBS));
        const my_source = DtaSource.open(my_copy);
        try {
            my_source.read_page({ rows: the_rows }, [0, NOTE]);
            fs.writeFileSync(my_copy, dataset(NOBS, 1_000_000));
            // A page of the same rows, and other reads of them.
            const the_new_ids = the_rows.map(my_row => 1_000_000 + my_row);
            const my_column = my_source.read_columns([0]).get(0);
            expect(the_rows.map(my_row => my_column?.values[my_row]))
                .toEqual(the_new_ids);
            expect(
                my_source.read_page({ rows: the_rows }, [0, NOTE])
                    .map(my_row => my_row[0])
            ).toEqual(the_new_ids);
        } finally {
            my_source.close();
        }
    });

    it('closes a file it opened that is not a dataset', () => {
        const my_junk = path.join(the_dir, 'junk.dta');
        fs.writeFileSync(my_junk, 'not a dataset');
        const the_closes = EACH_FS.map(my_fs => spyOn(my_fs, 'closeSync'));
        try {
            expect(() => DtaSource.open(my_junk)).toThrow();
            expect(the_closes.flatMap(my_spy => my_spy.mock.calls).length)
                .toBe(1);
        } finally {
            for (const my_spy of the_closes) my_spy.mockRestore();
        }
    });
});
