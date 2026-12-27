import { describe, expect, it, mock, beforeEach } from 'bun:test';

// vscode is mocked so browser-panel can be imported headless. Includes
// showWarningMessage (used by the real-error restore path).
let warnings: string[] = [];
let clipboard_writes: string[] = [];
mock.module('vscode', () => ({
    ...VSCODE_MOCK_SHARED_EXPORTS,
    env: {
        clipboard: {
            writeText: async (text: string) => {
                clipboard_writes.push(text);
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
        showWarningMessage: (msg: string) => {
            warnings.push(msg);
            return undefined;
        },
    },
}));

import {
    EMPTY_SORT,
    EMPTY_FILTER,
    type SortState,
    type FilterState,
} from '../../../client/src/data-browser/types';
import type { Cell, Column } from '../../../client/src/data-browser/dta-source';
import { VSCODE_MOCK_SHARED_EXPORTS } from '../../vscode-mock-shared-exports';
import { column_of, fake_source } from './cells';

// Mirror what dta-parser actually throws on abort (a DOMException, not a
// plain Error) so the tests exercise is_abort_error's real input type.
function abort_error(): unknown {
    return new DOMException('The read was aborted', 'AbortError');
}

function deferred<T = void>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
} {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>(my_resolve => {
        resolve = my_resolve;
    });
    return { promise, resolve };
}

interface RestoreHarness {
    panel_like: any;
    posted: any[];
    sort_set: SortState[];
    filter_set: FilterState[];
}

const STORED_SORT: SortState = {
    keys: [{ col_index: 0, direction: 'asc' }],
    labels_on_when_sorted: true,
};

const STORED_FILTER: FilterState = {
    entries: [{
        id: 'f1',
        col_index: 1,
        predicate: { kind: 'isNotEmpty' },
        enabled: true,
        include_missing: false,
    }],
    labels_on_when_filtered: true,
};

async function make_restore_panel(opts: {
    stored_sort?: SortState | undefined;
    stored_filter?: FilterState | undefined;
} = {}): Promise<RestoreHarness> {
    const { DataBrowserPanel } = await import(
        '../../../client/src/data-browser/browser-panel'
    );
    const posted: any[] = [];
    const sort_set: SortState[] = [];
    const filter_set: FilterState[] = [];
    const panel_like: any = Object.create(DataBrowserPanel.prototype);

    panel_like.dta_file = {
        nobs: 10,
        nvar: 2,
        variables: [
            { name: 'a', type: 'int', format: '%9.0g',
                label: '', value_label_name: '' },
            { name: 'b', type: 'str10', format: '%10s',
                label: '', value_label_name: '' },
        ],
        value_label_tables: new Map(),
    };
    panel_like.sidecar = { name: 'ds', subsetted: false };
    panel_like.copy_seq = 0;
    panel_like.webview_copy = null;
    panel_like.view_generation = 0;
    panel_like.dataset_key = 'k';
    panel_like.dataset_key_aliases = [];
    panel_like.generation = 0;
    panel_like.sort = EMPTY_SORT;
    panel_like.permutation = null;
    panel_like.sort_restored = false;
    panel_like.filter = EMPTY_FILTER;
    panel_like.filtered_indices = null;
    panel_like.filter_restored = false;
    panel_like.effective_perm = null;
    panel_like.restore_abort = null;
    panel_like.restoring = false;
    panel_like.restore_id = -1;
    panel_like.send_metadata_chain = Promise.resolve();
    panel_like.action_chain = Promise.resolve();
    panel_like.refresh_chain = Promise.resolve();
    panel_like.histogram_cache = new Map();
    panel_like.disposed = false;

    panel_like.panel = {
        webview: {
            postMessage: (m: any) => { posted.push(m); return true; },
        },
    };
    panel_like.sort_state_store = {
        get: () => opts.stored_sort,
        set: async (_k: string, _h: string, s: SortState) => {
            sort_set.push(s);
        },
    };
    panel_like.filter_state_store = {
        get: () => opts.stored_filter,
        set: async (_k: string, _h: string, f: FilterState) => {
            filter_set.push(f);
        },
    };
    panel_like.column_width_store = { get: () => undefined };
    panel_like.column_visibility_store = { get: () => undefined };

    return { panel_like, posted, sort_set, filter_set };
}

beforeEach(() => { warnings = []; });

describe('restore_applies / maybe_begin_restore', () => {
    it('maybe_begin_restore posts restorePending and arms the restore', async () => {
        const { panel_like, posted } = await make_restore_panel({
            stored_sort: STORED_SORT,
            stored_filter: STORED_FILTER,
        });

        const my_began = panel_like.maybe_begin_restore({
            sort: true, filter: true,
        });

        expect(my_began).toBe(true);
        expect(panel_like.restoring).toBe(true);
        expect(panel_like.restore_abort).not.toBeNull();
        expect(panel_like.restore_id).toBe(0);
        expect(posted[0]).toEqual({
            type: 'restorePending',
            restore_id: 0,
            sort: true,
            filter: true,
        });
    });

    it('maybe_begin_restore does not begin when nothing applies', async () => {
        const { panel_like, posted } = await make_restore_panel();
        expect(panel_like.maybe_begin_restore({
            sort: false, filter: false,
        })).toBe(false);
        expect(panel_like.restoring).toBe(false);
        expect(posted).toEqual([]);
    });

    it('restore_applies reports nothing once already restored', async () => {
        const { panel_like } = await make_restore_panel({
            stored_sort: STORED_SORT,
        });
        panel_like.sort_restored = true;
        panel_like.filter_restored = true;
        expect(panel_like.restore_applies('h')).toEqual({
            sort: false, filter: false,
        });
    });

    it('restore_applies flags sort-only vs filter-only correctly', async () => {
        const { panel_like, posted } = await make_restore_panel({
            stored_filter: STORED_FILTER,
        });
        const my_applies = panel_like.restore_applies('h');
        expect(my_applies).toEqual({ sort: false, filter: true });
        panel_like.maybe_begin_restore(my_applies);
        expect(posted[0].sort).toBe(false);
        expect(posted[0].filter).toBe(true);
    });
});

describe('send_metadata restore', () => {
    it('completed sort + cancelled filter ends in natural order (finding #1)', async () => {
        const { panel_like, posted, sort_set, filter_set } =
            await make_restore_panel({
                stored_sort: STORED_SORT,
                stored_filter: STORED_FILTER,
            });

        // Sort restore completes (applies sort + permutation)...
        panel_like.compute_sort_permutation = async () =>
            new Uint32Array(10);
        // ...then a cancel lands during the filter read: the controller
        // is aborted and the read rejects with AbortError.
        panel_like.compute_filter_indices = async () => {
            panel_like.restore_abort?.abort();
            throw abort_error();
        };

        await panel_like.send_metadata();

        // In-memory restore effects fully undone.
        expect(panel_like.sort.keys.length).toBe(0);
        expect(panel_like.permutation).toBeNull();
        expect(panel_like.filter.entries.length).toBe(0);
        expect(panel_like.filtered_indices).toBeNull();

        // Persisted prefs forgotten (set with empty state).
        expect(sort_set.length).toBe(1);
        expect(sort_set[0].keys.length).toBe(0);
        expect(filter_set.length).toBe(1);
        expect(filter_set[0].entries.length).toBe(0);

        // Paint-first: metadata is posted first (natural order, no chips),
        // then restorePending arms the banner.
        expect(posted[0].type).toBe('metadata');
        expect(posted[0].stored_sort).toBeUndefined();
        expect(posted[0].stored_filter).toBeUndefined();
        expect(posted[1].type).toBe('restorePending');

        // The cancelled restore settles to natural order (EMPTY), and
        // restore state is cleaned up.
        const my_settled = posted.find(m => m.type === 'restoreSettled');
        expect(my_settled).toBeDefined();
        expect(my_settled.sort.keys.length).toBe(0);
        expect(my_settled.filter.entries.length).toBe(0);
        expect(panel_like.restoring).toBe(false);
        expect(panel_like.restore_abort).toBeNull();
    });

    it('a Skip racing a successful settle is ignored, keeping prefs (code-review HIGH)', async () => {
        const { panel_like, posted, sort_set, filter_set } =
            await make_restore_panel({
                stored_sort: STORED_SORT,
                stored_filter: STORED_FILTER,
            });
        panel_like.compute_sort_permutation = async () =>
            new Uint32Array(10);
        panel_like.compute_filter_indices = async () =>
            new Uint32Array([0, 1, 2]);
        panel_like.current_schema_hash = () => 'h';

        await panel_like.send_metadata();

        // A successful settle consumes the handshake.
        expect(panel_like.restore_id).toBe(-1);
        expect(panel_like.sort.keys.length).toBe(1);
        expect(posted.some(m => m.type === 'restoreSettled')).toBe(true);

        // A Skip that raced the settle still carries the original id; it
        // must now be ignored rather than forgetting the restored prefs.
        await panel_like.handle_cancel_restore({
            type: 'cancelRestore', restore_id: 0,
        });
        expect(sort_set).toEqual([]);
        expect(filter_set).toEqual([]);
        expect(panel_like.sort.keys.length).toBe(1);
    });

    it('normal completion applies and ships the saved prefs', async () => {
        const { panel_like, posted, sort_set, filter_set } =
            await make_restore_panel({
                stored_sort: STORED_SORT,
                stored_filter: STORED_FILTER,
            });
        panel_like.compute_sort_permutation = async () =>
            new Uint32Array(10);
        panel_like.compute_filter_indices = async () =>
            new Uint32Array([0, 1, 2]);

        await panel_like.send_metadata();

        expect(panel_like.sort.keys.length).toBe(1);
        expect(panel_like.filter.entries.length).toBe(1);
        // Nothing forgotten.
        expect(sort_set).toEqual([]);
        expect(filter_set).toEqual([]);

        // Paint-first: metadata first (natural, no chips), then the
        // restored sort/filter (with chips) arrive via restoreSettled.
        expect(posted[0].type).toBe('metadata');
        expect(posted[0].stored_sort).toBeUndefined();
        expect(posted[0].stored_filter).toBeUndefined();
        expect(posted[1].type).toBe('restorePending');

        const my_settled = posted.find(m => m.type === 'restoreSettled');
        expect(my_settled).toBeDefined();
        expect(my_settled.restore_id).toBe(0);
        expect(my_settled.sort).toEqual(STORED_SORT);
        expect(my_settled.filter).toEqual(STORED_FILTER);
        // Active filter → effective (post-filter) count announced.
        expect(my_settled.nobs_effective).toBe(3);
    });

    it('pre-reads distinct restore sort/filter columns once', async () => {
        const my_sort: SortState = {
            keys: [
                { col_index: 0, direction: 'asc' },
                { col_index: 1, direction: 'desc' },
            ],
            labels_on_when_sorted: true,
        };
        const my_filter: FilterState = {
            entries: [{
                id: 'f3',
                col_index: 2,
                predicate: {
                    kind: 'strContains',
                    value: 'keep',
                    case_sensitive: true,
                    negate: false,
                },
                enabled: true,
                include_missing: false,
            }],
            labels_on_when_filtered: true,
        };
        const { panel_like, posted } =
            await make_restore_panel({
                stored_sort: my_sort,
                stored_filter: my_filter,
            });
        const the_values = new Map<number, unknown[]>([
            [0, [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]],
            [1, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']],
            [2, [
                'keep', 'drop', 'keep', 'drop', 'keep',
                'drop', 'keep', 'drop', 'keep', 'drop',
            ]],
        ]);
        const the_read_columns_calls: number[][] = [];
        let read_rows_calls = 0;
        panel_like.dta_file = {
            ...panel_like.dta_file,
            nvar: 3,
            variables: [
                { name: 'a', type: 'int', format: '%9.0g',
                    label: '', value_label_name: '' },
                { name: 'b', type: 'str10', format: '%10s',
                    label: '', value_label_name: '' },
                { name: 'c', type: 'str10', format: '%10s',
                    label: '', value_label_name: '' },
            ],
            read_columns: (col_indices: number[]) => {
                the_read_columns_calls.push([...col_indices]);
                const out = new Map<number, Column>();
                for (const my_col of col_indices) {
                    out.set(
                        my_col,
                        column_of((the_values.get(my_col) ?? []) as Cell[])
                    );
                }
                return out;
            },
            read_rows: async () => {
                read_rows_calls++;
                throw new Error('per-column fallback should not run');
            },
        };

        await panel_like.send_metadata();

        expect(the_read_columns_calls).toEqual([[0, 1, 2]]);
        expect(read_rows_calls).toBe(0);
        expect(panel_like.sort).toEqual(my_sort);
        expect(panel_like.filter).toEqual(my_filter);
        const my_settled = posted.find(
            m => m.type === 'restoreSettled'
        );
        expect(my_settled.nobs_effective).toBe(5);
    });

    it('a settle-phase throw still dismisses the banner and clears state (finding #3)', async () => {
        const { panel_like, posted } = await make_restore_panel({
            stored_sort: STORED_SORT,
        });
        panel_like.compute_sort_permutation = async () =>
            new Uint32Array(10);
        // Throw during the settle, before post_restore_settled runs.
        panel_like.recompute_effective = () => {
            throw new Error('boom');
        };

        await panel_like.send_metadata();

        // The inner finally releases the restore state...
        expect(panel_like.restoring).toBe(false);
        expect(panel_like.restore_abort).toBeNull();
        expect(panel_like.restore_id).toBe(-1);
        // ...and a best-effort EMPTY settle was still posted so the webview
        // banner can't stay stuck on "Applying…".
        const my_settled = posted.find(m => m.type === 'restoreSettled');
        expect(my_settled).toBeDefined();
        expect(my_settled.sort.keys.length).toBe(0);
        expect(my_settled.filter.entries.length).toBe(0);
    });

    it('serializes send_metadata so a reload cannot start a concurrent restore', async () => {
        const { panel_like, posted } = await make_restore_panel({
            stored_sort: STORED_SORT,
        });
        let release_first: (() => void) | null = null;
        const my_gate = new Promise<void>(r => { release_first = r; });
        let calls = 0;
        panel_like.compute_sort_permutation = async () => {
            if (calls++ === 0) await my_gate;
            return new Uint32Array(10);
        };

        const p1 = panel_like.send_metadata();
        const p2 = panel_like.send_metadata();
        // Let microtasks settle; without serialization p2 would begin its
        // own restore (and post a second restorePending) before p1 ends.
        await Promise.resolve();
        release_first!();
        await Promise.all([p1, p2]);

        const the_pendings = posted.filter(
            m => m.type === 'restorePending'
        );
        expect(the_pendings.length).toBe(1);
    });

    it('bails without posting or forgetting if generation changes mid-restore (round 4)', async () => {
        const { panel_like, posted, sort_set } = await make_restore_panel({
            stored_sort: STORED_SORT,
        });
        // Simulate a refresh / webview-reload bumping generation while
        // the restore column read is in flight.
        panel_like.compute_sort_permutation = async () => {
            panel_like.generation++;
            return new Uint32Array(10);
        };

        await panel_like.send_metadata();

        // Paint-first posts metadata up front, but a generation change
        // mid-restore makes the attempt bail before settling: no
        // restoreSettled, and prefs left intact.
        expect(posted.some(m => m.type === 'metadata')).toBe(true);
        expect(posted.some(m => m.type === 'restoreSettled')).toBe(false);
        expect(sort_set).toEqual([]);
    });

    it('suppresses the failure warning when the user cancels (round 9)', async () => {
        const { panel_like, sort_set, filter_set } =
            await make_restore_panel({
                stored_sort: STORED_SORT,
                stored_filter: STORED_FILTER,
            });
        // Sort read genuinely fails (non-abort)...
        panel_like.compute_sort_permutation = async () => {
            throw new Error('decode failed');
        };
        // ...then the user cancels during the filter read.
        panel_like.compute_filter_indices = async () => {
            panel_like.restore_abort?.abort();
            throw abort_error();
        };

        await panel_like.send_metadata();

        // Cancel wins: prefs forgotten, and NO confusing failure popup.
        expect(warnings).toEqual([]);
        expect(sort_set[0].keys.length).toBe(0);
        expect(filter_set[0].entries.length).toBe(0);
    });

    it('real read error keeps prefs and warns (finding #7)', async () => {
        const { panel_like, posted, sort_set, filter_set } =
            await make_restore_panel({ stored_sort: STORED_SORT });
        // A genuine (non-abort) failure during the sort column read.
        panel_like.compute_sort_permutation = async () => {
            throw new Error('decode failed');
        };

        await panel_like.send_metadata();

        // Natural order + an accurate warning (sort only), prefs kept.
        expect(warnings.length).toBe(1);
        expect(warnings[0]).toContain('sort');
        expect(warnings[0]).not.toContain('filter');
        expect(panel_like.sort.keys.length).toBe(0);
        expect(sort_set).toEqual([]);
        expect(filter_set).toEqual([]);
        const my_meta = posted.find(m => m.type === 'metadata');
        expect(my_meta.stored_sort).toBeUndefined();
    });

    it('a restore past its deadline settles once and warns', async () => {
        const { ComputeDeadlineError } = await import(
            '../../../client/src/data-browser/compute-runner'
        );
        const { panel_like, posted, sort_set, filter_set } =
            await make_restore_panel({ stored_filter: STORED_FILTER });
        // Every order job runs out its deadline.
        let my_job_count = 0;
        panel_like.run_order_job = async () => {
            my_job_count++;
            throw new ComputeDeadlineError();
        };

        await panel_like.send_metadata();

        // One attempt, not the combined job and then the filter's own.
        expect(my_job_count).toBe(1);
        expect(warnings.length).toBe(1);
        expect(warnings[0]).toContain('filter');
        expect(warnings[0]).toContain('10 minutes');
        const my_settled = posted.find(m => m.type === 'restoreSettled');
        expect(my_settled).toBeDefined();
        expect(my_settled.filter.entries.length).toBe(0);
        expect(panel_like.restoring).toBe(false);
        // The saved filter is kept for next time.
        expect(sort_set).toEqual([]);
        expect(filter_set).toEqual([]);
    });

    it('a settle to natural order does not bump generation (Codex round 4)', async () => {
        const { panel_like, posted } = await make_restore_panel({
            stored_sort: STORED_SORT,
        });
        // The sort restore is cancelled → the restore settles to natural.
        panel_like.compute_sort_permutation = async () => {
            panel_like.restore_abort?.abort();
            throw abort_error();
        };
        const my_gen_before = panel_like.generation;

        await panel_like.send_metadata();

        // Natural order: do NOT invalidate, so natural-order pages and any
        // row read in flight during restore stay valid (no stranded blanks).
        expect(panel_like.effective_perm).toBeNull();
        expect(panel_like.generation).toBe(my_gen_before);
        const my_settled = posted.find(m => m.type === 'restoreSettled');
        expect(my_settled.sort.keys.length).toBe(0);
    });

    it('a settle that changes order bumps generation', async () => {
        const { panel_like } = await make_restore_panel({
            stored_sort: STORED_SORT,
        });
        panel_like.compute_sort_permutation = async () =>
            new Uint32Array(10);
        const my_gen_before = panel_like.generation;

        await panel_like.send_metadata();

        // Order changed: invalidate the natural-order reads in flight.
        expect(panel_like.effective_perm).not.toBeNull();
        expect(panel_like.generation).toBeGreaterThan(my_gen_before);
    });
});

describe('handle_cancel_restore', () => {
    it('ignores a stale restore_id', async () => {
        const { panel_like } = await make_restore_panel();
        panel_like.restore_id = 5;
        panel_like.restoring = true;
        let aborted = false;
        panel_like.restore_abort = { abort: () => { aborted = true; } };

        await panel_like.handle_cancel_restore({
            type: 'cancelRestore', restore_id: 4,
        });

        expect(aborted).toBe(false);
    });

    it('aborts an in-flight restore on a matching id', async () => {
        const { panel_like } = await make_restore_panel();
        panel_like.restore_id = 7;
        panel_like.restoring = true;
        let aborted = false;
        panel_like.restore_abort = { abort: () => { aborted = true; } };

        await panel_like.handle_cancel_restore({
            type: 'cancelRestore', restore_id: 7,
        });

        expect(aborted).toBe(true);
    });

    it('honors a late cancel as clear-and-forget (finding #5)', async () => {
        const { panel_like, posted, sort_set, filter_set } =
            await make_restore_panel({
                stored_sort: STORED_SORT,
                stored_filter: STORED_FILTER,
            });
        // Restore already completed: not restoring, sort applied.
        panel_like.restore_id = 3;
        panel_like.restoring = false;
        panel_like.sort = STORED_SORT;
        panel_like.permutation = new Uint32Array(10);
        panel_like.current_schema_hash = () => 'h';
        panel_like.recompute_effective = () => undefined;
        panel_like.post_sort_applied = () =>
            posted.push({ type: 'sortApplied' });
        panel_like.post_filter_applied = () =>
            posted.push({ type: 'filterApplied' });

        await panel_like.handle_cancel_restore({
            type: 'cancelRestore', restore_id: 3,
        });

        expect(panel_like.sort.keys.length).toBe(0);
        expect(panel_like.permutation).toBeNull();
        expect(sort_set[0].keys.length).toBe(0);
        expect(filter_set[0].entries.length).toBe(0);
        expect(panel_like.restore_id).toBe(-1); // consumed
        expect(posted.some(m => m.type === 'sortApplied')).toBe(true);
        expect(posted.some(m => m.type === 'filterApplied')).toBe(true);

        // A duplicate late cancel is now ignored (id consumed).
        const my_before = sort_set.length;
        await panel_like.handle_cancel_restore({
            type: 'cancelRestore', restore_id: 3,
        });
        expect(sort_set.length).toBe(my_before);
    });
});

describe('webview reload during restore (PullFrog finding)', () => {
    it('aborts the in-flight restore so the serialized chain can advance', async () => {
        const { panel_like } = await make_restore_panel();
        panel_like.restoring = true;
        const my_ctrl = new AbortController();
        panel_like.restore_abort = my_ctrl;
        // Stub the queued re-send so the test isolates reload handling.
        let resend = false;
        panel_like.send_metadata = async () => { resend = true; };

        await panel_like.handle_message({ type: 'ready' });

        expect(my_ctrl.signal.aborted).toBe(true);
        expect(panel_like.restoring).toBe(false);
        expect(panel_like.restore_id).toBe(-1);
        expect(resend).toBe(true);
    });
});

describe('refresh during restore (PullFrog finding)', () => {
    it('aborts the in-flight restore before discarding the controller', async () => {
        const { panel_like } = await make_restore_panel();
        panel_like.restoring = true;
        panel_like.restore_id = 0;
        const my_ctrl = new AbortController();
        panel_like.restore_abort = my_ctrl;
        panel_like.histogram_cache = { clear: () => undefined };
        // The restore must already be aborted by the time the file is
        // closed, so an in-flight chunked read never races a closed fd.
        let aborted_at_close = false;
        panel_like.dta_file = {
            close: () => { aborted_at_close = my_ctrl.signal.aborted; },
        };
        // Isolate refresh handling from the full re-open.
        let reinit = false;
        panel_like.initialize = async () => { reinit = true; };

        await panel_like.refresh(
            { name: 'ds2', subsetted: false },
            '/tmp/ds2.dta'
        );

        // The old read must be aborted (not just dropped) so the queued
        // send_metadata for the new dataset is not stuck behind it...
        expect(my_ctrl.signal.aborted).toBe(true);
        // ...and the abort must precede the close (finding: close-before-abort).
        expect(aborted_at_close).toBe(true);
        expect(panel_like.restore_abort).toBeNull();
        expect(panel_like.restoring).toBe(false);
        expect(panel_like.restore_id).toBe(-1);
        expect(reinit).toBe(true);
    });
});

describe('restore_id consumed on user pref change (PullFrog finding)', () => {
    it('handle_set_sort consumes restore_id so a stale late cancel cannot clear it', async () => {
        const { panel_like, sort_set } = await make_restore_panel({
            stored_sort: STORED_SORT,
        });
        // Restore already completed; the user now applies a new sort.
        panel_like.restoring = false;
        panel_like.restore_id = 4;
        panel_like.current_schema_hash = () => 'h';
        panel_like.recompute_effective = () => undefined;
        panel_like.post_sort_status = () => undefined;
        panel_like.post_sort_applied = () => undefined;
        panel_like.compute_sort_permutation =
            async () => new Uint32Array(10);

        await panel_like.handle_set_sort({
            type: 'setSort',
            keys: [{ col_index: 1, direction: 'desc' }],
            labels_on: true,
        });

        // The handshake id is consumed: a delayed cancelRestore carrying
        // the old id must no longer reach the clear-and-forget branch.
        expect(panel_like.restore_id).toBe(-1);

        const my_writes_before = sort_set.length;
        panel_like.generation++;
        await panel_like.handle_cancel_restore({
            type: 'cancelRestore', restore_id: 4,
        });
        expect(sort_set.length).toBe(my_writes_before);
    });

    it('handle_set_filters consumes restore_id so a stale late cancel cannot clear it', async () => {
        const { panel_like, filter_set } = await make_restore_panel({
            stored_filter: STORED_FILTER,
        });
        panel_like.restoring = false;
        panel_like.restore_id = 9;
        panel_like.current_schema_hash = () => 'h';
        panel_like.recompute_effective = () => undefined;
        panel_like.post_filter_status = () => undefined;
        panel_like.post_filter_applied = () => undefined;
        panel_like.compute_filter_indices =
            async () => new Uint32Array(10);

        await panel_like.handle_set_filters({
            type: 'setFilters',
            entries: [{
                id: 'f2',
                col_index: 0,
                predicate: { kind: 'isNotEmpty' },
                enabled: true,
                include_missing: false,
            }],
            labels_on: true,
        });

        expect(panel_like.restore_id).toBe(-1);

        const my_writes_before = filter_set.length;
        panel_like.generation++;
        await panel_like.handle_cancel_restore({
            type: 'cancelRestore', restore_id: 9,
        });
        expect(filter_set.length).toBe(my_writes_before);
    });
});

describe('user sort/filter supersedes an in-flight restore (paint-first)', () => {
    it('handle_set_sort aborts the restore and applies the user sort', async () => {
        const { panel_like, posted, sort_set } = await make_restore_panel({
            stored_sort: STORED_SORT,
            stored_filter: STORED_FILTER,
        });
        // A background restore is in flight (grid is live under paint-first).
        panel_like.restoring = true;
        panel_like.restore_id = 0;
        const my_ctrl = new AbortController();
        panel_like.restore_abort = my_ctrl;
        panel_like.current_schema_hash = () => 'h';
        panel_like.post_sort_status = (s: string) =>
            posted.push({ type: 'sortStatus', state: s });
        panel_like.post_sort_applied = () =>
            posted.push({ type: 'sortApplied' });
        panel_like.compute_sort_permutation =
            async () => new Uint32Array(10);
        const my_gen_before = panel_like.generation;

        await panel_like.handle_set_sort({
            type: 'setSort',
            keys: [{ col_index: 1, direction: 'desc' }],
            labels_on: true,
        });

        // The restore is aborted and its handshake consumed; the user's
        // sort is applied and persisted.
        expect(my_ctrl.signal.aborted).toBe(true);
        expect(panel_like.restoring).toBe(false);
        expect(panel_like.restore_abort).toBeNull();
        expect(panel_like.restore_id).toBe(-1);
        // Once when the action starts (superseding the restore) and once
        // when its order commits (dropping page reads still in flight).
        expect(panel_like.generation).toBe(my_gen_before + 2);
        expect(panel_like.sort.keys[0].direction).toBe('desc');
        expect(sort_set.length).toBe(1);
        // Superseding does NOT forget the saved filter (no filter write).
        expect(posted.some(m => m.type === 'sortApplied')).toBe(true);
        // The restore attempt is marked consumed so a later reload cannot
        // resurrect the not-yet-applied saved filter.
        expect(panel_like.sort_restored).toBe(true);
        expect(panel_like.filter_restored).toBe(true);
    });

    it('a reload after superseding does not resurrect the skipped saved filter (Codex round 2)', async () => {
        const { panel_like, posted } = await make_restore_panel({
            stored_sort: STORED_SORT,
            stored_filter: STORED_FILTER,
        });
        // State mid-restore: the saved-sort read set sort_restored, but the
        // saved filter has not been fetched yet (filter_restored false).
        panel_like.restoring = true;
        panel_like.restore_id = 0;
        panel_like.sort_restored = true;
        panel_like.filter_restored = false;
        panel_like.restore_abort = new AbortController();
        panel_like.current_schema_hash = () => 'h';
        panel_like.post_sort_status = () => undefined;
        panel_like.post_sort_applied = () =>
            posted.push({ type: 'sortApplied' });
        panel_like.compute_sort_permutation =
            async () => new Uint32Array(10);

        // The user sorts, superseding the restore during the saved-sort read.
        await panel_like.handle_set_sort({
            type: 'setSort',
            keys: [{ col_index: 1, direction: 'desc' }],
            labels_on: true,
        });

        // Both one-shot flags are now consumed, so a subsequent reload sees
        // nothing to restore (it would otherwise refetch the saved filter
        // that the user never applied and apply it over their sort).
        expect(panel_like.filter_restored).toBe(true);
        expect(panel_like.restore_applies('h')).toEqual({
            sort: false, filter: false,
        });
    });

    it('handle_set_filters aborts the restore and applies the user filter', async () => {
        const { panel_like, posted, filter_set } = await make_restore_panel({
            stored_sort: STORED_SORT,
            stored_filter: STORED_FILTER,
        });
        panel_like.restoring = true;
        panel_like.restore_id = 0;
        const my_ctrl = new AbortController();
        panel_like.restore_abort = my_ctrl;
        panel_like.current_schema_hash = () => 'h';
        panel_like.post_filter_status = (s: string) =>
            posted.push({ type: 'filterStatus', state: s });
        panel_like.post_filter_applied = () =>
            posted.push({ type: 'filterApplied' });
        panel_like.compute_filter_indices =
            async () => new Uint32Array([0, 1]);
        const my_gen_before = panel_like.generation;

        await panel_like.handle_set_filters({
            type: 'setFilters',
            entries: [{
                id: 'f9',
                col_index: 0,
                predicate: { kind: 'isNotEmpty' },
                enabled: true,
                include_missing: false,
            }],
            labels_on: true,
        });

        expect(my_ctrl.signal.aborted).toBe(true);
        expect(panel_like.restoring).toBe(false);
        expect(panel_like.restore_abort).toBeNull();
        expect(panel_like.restore_id).toBe(-1);
        // Once when the action starts (superseding the restore) and once
        // when its order commits (dropping page reads still in flight).
        expect(panel_like.generation).toBe(my_gen_before + 2);
        expect(panel_like.filter.entries.length).toBe(1);
        expect(filter_set.length).toBe(1);
        expect(posted.some(m => m.type === 'filterApplied')).toBe(true);
    });
});

describe('interactive row ordering', () => {
    it('fresh user sort maps the next row request through the new permutation', async () => {
        const { panel_like, posted } = await make_restore_panel();
        const the_rows = [
            [3, 'c'],
            [1, 'a'],
            [2, 'b'],
        ];
        panel_like.dta_file = fake_source({
            variables: [
                { name: 'x', type: 'int', format: '%9.0g',
                    label: '', value_label_name: '' },
                { name: 'name', type: 'str10', format: '%10s',
                    label: '', value_label_name: '' },
            ],
            rows: the_rows,
        });
        const my_gen_before = panel_like.generation;

        await panel_like.handle_set_sort({
            type: 'setSort',
            keys: [{ col_index: 0, direction: 'asc' }],
            labels_on: true,
        });
        await panel_like.handle_row_request({
            type: 'requestRows',
            start: 0,
            count: 3,
            request_id: 'req_1',
        });

        expect([...panel_like.permutation]).toEqual([1, 2, 0]);
        expect([...panel_like.effective_perm]).toEqual([1, 2, 0]);
        expect(panel_like.generation).toBeGreaterThan(my_gen_before);
        const my_response = posted[posted.length - 1];
        expect(my_response.type).toBe('rowData');
        expect(my_response.rows.map((my_row: any[]) => my_row[0].raw))
            .toEqual([1, 2, 3]);
    });

    it('fresh user sort reads the sort column through read_columns', async () => {
        const { panel_like } = await make_restore_panel();
        const the_sort_values = [3, 1, 2];
        const the_reads: number[][] = [];
        panel_like.dta_file = fake_source({
            variables: [
                { name: 'x', type: 'int', format: '%9.0g',
                    label: '', value_label_name: '' },
            ],
            rows: the_sort_values.map(my_v => [my_v]),
            on_read_columns: my_cols => the_reads.push([...my_cols]),
        });

        await panel_like.handle_set_sort({
            type: 'setSort',
            keys: [{ col_index: 0, direction: 'asc' }],
            labels_on: true,
        });

        expect([...panel_like.permutation]).toEqual([1, 2, 0]);
        expect([...panel_like.effective_perm]).toEqual([1, 2, 0]);
        expect(the_reads).toEqual([[0]]);
    });

    it('fresh user filter reads filter columns through read_columns', async () => {
        const { panel_like } = await make_restore_panel();
        const the_filter_values = ['', 'a', 'b'];
        const the_reads: number[][] = [];
        panel_like.dta_file = fake_source({
            variables: [
                { name: 'name', type: 'str10', format: '%10s',
                    label: '', value_label_name: '' },
            ],
            rows: the_filter_values.map(my_v => [my_v]),
            on_read_columns: my_cols => the_reads.push([...my_cols]),
        });

        await panel_like.handle_set_filters({
            type: 'setFilters',
            entries: [{
                id: 'f1',
                col_index: 0,
                predicate: { kind: 'isNotEmpty' },
                enabled: true,
                include_missing: false,
            }],
            labels_on: true,
        });

        expect([...panel_like.filtered_indices]).toEqual([1, 2]);
        expect([...panel_like.effective_perm]).toEqual([1, 2]);
        expect(the_reads).toEqual([[0]]);
    });
});

describe('interactive action queue', () => {
    it('serializes filter then sort so neither pending state is stranded', async () => {
        const { panel_like, posted } = await make_restore_panel();
        panel_like.current_schema_hash = () => 'h';
        const my_gen_before = panel_like.generation;

        const filter_started = deferred();
        const release_filter = deferred();
        panel_like.compute_filter_indices = async () => {
            filter_started.resolve();
            await release_filter.promise;
            return new Uint32Array([1, 2]);
        };
        panel_like.compute_sort_permutation = async () =>
            new Uint32Array([2, 1, 0]);

        const my_filter_promise = panel_like.handle_message({
            type: 'setFilters',
            entries: [{
                id: 'f1',
                col_index: 1,
                predicate: { kind: 'isNotEmpty' },
                enabled: true,
                include_missing: false,
            }],
            labels_on: true,
        });
        await filter_started.promise;

        const my_sort_promise = panel_like.handle_message({
            type: 'setSort',
            keys: [{ col_index: 0, direction: 'asc' }],
            labels_on: true,
        });

        await Promise.resolve();
        expect(posted.filter(m => m.type === 'sortStatus'))
            .toEqual([]);

        release_filter.resolve();
        await Promise.all([my_filter_promise, my_sort_promise]);

        expect(posted
            .filter(m =>
                m.type === 'filterStatus'
                || m.type === 'sortStatus'
            )
            .map(m => `${m.type}:${m.state}`))
            .toEqual([
                'filterStatus:pending',
                'filterStatus:idle',
                'sortStatus:pending',
                'sortStatus:idle',
            ]);
        expect([...panel_like.filtered_indices]).toEqual([1, 2]);
        expect([...panel_like.permutation]).toEqual([2, 1, 0]);
        expect([...panel_like.effective_perm]).toEqual([2, 1]);
        // Each committed order invalidates the reads before it.
        expect(panel_like.generation).toBeGreaterThanOrEqual(my_gen_before + 2);
    });

    it('serializes sort then filter so neither pending state is stranded', async () => {
        const { panel_like, posted } = await make_restore_panel();
        panel_like.current_schema_hash = () => 'h';
        const my_gen_before = panel_like.generation;

        const sort_started = deferred();
        const release_sort = deferred();
        panel_like.compute_sort_permutation = async () => {
            sort_started.resolve();
            await release_sort.promise;
            return new Uint32Array([2, 1, 0]);
        };
        panel_like.compute_filter_indices = async () =>
            new Uint32Array([1, 2]);

        const my_sort_promise = panel_like.handle_message({
            type: 'setSort',
            keys: [{ col_index: 0, direction: 'asc' }],
            labels_on: true,
        });
        await sort_started.promise;

        const my_filter_promise = panel_like.handle_message({
            type: 'setFilters',
            entries: [{
                id: 'f1',
                col_index: 1,
                predicate: { kind: 'isNotEmpty' },
                enabled: true,
                include_missing: false,
            }],
            labels_on: true,
        });

        await Promise.resolve();
        expect(posted.filter(m => m.type === 'filterStatus'))
            .toEqual([]);

        release_sort.resolve();
        await Promise.all([my_sort_promise, my_filter_promise]);

        expect(posted
            .filter(m =>
                m.type === 'filterStatus'
                || m.type === 'sortStatus'
            )
            .map(m => `${m.type}:${m.state}`))
            .toEqual([
                'sortStatus:pending',
                'sortStatus:idle',
                'filterStatus:pending',
                'filterStatus:idle',
            ]);
        expect([...panel_like.permutation]).toEqual([2, 1, 0]);
        expect([...panel_like.filtered_indices]).toEqual([1, 2]);
        expect([...panel_like.effective_perm]).toEqual([2, 1]);
        // Each committed order invalidates the reads before it.
        expect(panel_like.generation).toBeGreaterThanOrEqual(my_gen_before + 2);
    });

    it('drops a queued sort if the dataset changes before it starts', async () => {
        const { panel_like, posted, sort_set } =
            await make_restore_panel();
        panel_like.current_schema_hash = () => 'h';

        const filter_started = deferred();
        const release_filter = deferred();
        panel_like.compute_filter_indices = async () => {
            filter_started.resolve();
            await release_filter.promise;
            return new Uint32Array([1, 2]);
        };
        let sort_calls = 0;
        panel_like.compute_sort_permutation = async () => {
            sort_calls++;
            return new Uint32Array([2, 1, 0]);
        };

        const my_filter_promise = panel_like.handle_message({
            type: 'setFilters',
            entries: [{
                id: 'f1',
                col_index: 1,
                predicate: { kind: 'isNotEmpty' },
                enabled: true,
                include_missing: false,
            }],
            labels_on: true,
        });
        await filter_started.promise;

        const my_sort_promise = panel_like.handle_message({
            type: 'setSort',
            keys: [{ col_index: 0, direction: 'asc' }],
            labels_on: true,
        });

        // Simulate refresh() switching the panel to a new dataset while
        // the sort is still queued behind the old filter.
        panel_like.generation++;
        panel_like.dta_file = {
            ...panel_like.dta_file,
            nobs: 3,
            variables: [
                { name: 'new_x', type: 'int', format: '%9.0g',
                    label: '', value_label_name: '' },
                { name: 'new_name', type: 'str10', format: '%10s',
                    label: '', value_label_name: '' },
            ],
        };
        panel_like.dataset_key = 'new_dataset';
        panel_like.sort = EMPTY_SORT;
        panel_like.permutation = null;
        panel_like.filter = EMPTY_FILTER;
        panel_like.filtered_indices = null;
        panel_like.effective_perm = null;

        release_filter.resolve();
        await Promise.all([my_filter_promise, my_sort_promise]);

        expect(sort_calls).toBe(0);
        expect(posted.filter(m => m.type === 'sortStatus'))
            .toEqual([]);
        expect(panel_like.sort.keys).toEqual([]);
        expect(sort_set).toEqual([]);
    });

    it('drops a queued filter if the dataset changes before it starts', async () => {
        const { panel_like, posted, filter_set } =
            await make_restore_panel();
        panel_like.current_schema_hash = () => 'h';

        const sort_started = deferred();
        const release_sort = deferred();
        panel_like.compute_sort_permutation = async () => {
            sort_started.resolve();
            await release_sort.promise;
            return new Uint32Array([2, 1, 0]);
        };
        let filter_calls = 0;
        panel_like.compute_filter_indices = async () => {
            filter_calls++;
            return new Uint32Array([1, 2]);
        };

        const my_sort_promise = panel_like.handle_message({
            type: 'setSort',
            keys: [{ col_index: 0, direction: 'asc' }],
            labels_on: true,
        });
        await sort_started.promise;

        const my_filter_promise = panel_like.handle_message({
            type: 'setFilters',
            entries: [{
                id: 'f1',
                col_index: 1,
                predicate: { kind: 'isNotEmpty' },
                enabled: true,
                include_missing: false,
            }],
            labels_on: true,
        });

        // Simulate refresh() switching the panel to a new dataset while
        // the filter is still queued behind the old sort.
        panel_like.generation++;
        panel_like.dta_file = {
            ...panel_like.dta_file,
            nobs: 3,
            variables: [
                { name: 'new_x', type: 'int', format: '%9.0g',
                    label: '', value_label_name: '' },
                { name: 'new_name', type: 'str10', format: '%10s',
                    label: '', value_label_name: '' },
            ],
        };
        panel_like.dataset_key = 'new_dataset';
        panel_like.sort = EMPTY_SORT;
        panel_like.permutation = null;
        panel_like.filter = EMPTY_FILTER;
        panel_like.filtered_indices = null;
        panel_like.effective_perm = null;

        release_sort.resolve();
        await Promise.all([my_sort_promise, my_filter_promise]);

        expect(filter_calls).toBe(0);
        expect(posted.filter(m => m.type === 'filterStatus'))
            .toEqual([]);
        expect(panel_like.filter.entries).toEqual([]);
        expect(filter_set).toEqual([]);
    });
});

describe('dataset-scoped webview messages', () => {
    it('ignores stale column width messages from a previous dataset', async () => {
        const { panel_like } = await make_restore_panel();
        const the_writes: any[] = [];
        panel_like.dataset_key = 'current_dataset';
        panel_like.dataset_key_aliases = [];
        panel_like.column_width_store = {
            set: async (...args: any[]) => { the_writes.push(args); },
        };

        await panel_like.handle_message({
            type: 'columnWidthsChanged',
            dataset_key: 'previous_dataset',
            widths: { x: 120 },
        });

        expect(the_writes).toEqual([]);
    });

    it('ignores stale column visibility messages from a previous dataset', async () => {
        const { panel_like } = await make_restore_panel();
        const the_writes: any[] = [];
        panel_like.dataset_key = 'current_dataset';
        panel_like.dataset_key_aliases = [];
        panel_like.column_visibility_store = {
            set: async (...args: any[]) => { the_writes.push(args); },
        };

        await panel_like.handle_message({
            type: 'columnVisibilityChanged',
            dataset_key: 'previous_dataset',
            hidden_columns: ['x'],
        });

        expect(the_writes).toEqual([]);
    });
});

describe('reset_restored_prefs / forget_persisted_prefs', () => {
    it('reset clears memory and consumes the id synchronously', async () => {
        const { panel_like, sort_set, filter_set } =
            await make_restore_panel();
        panel_like.sort = STORED_SORT;
        panel_like.permutation = new Uint32Array(3);
        panel_like.filter = STORED_FILTER;
        panel_like.filtered_indices = new Uint32Array(2);
        panel_like.restore_id = 9;

        panel_like.reset_restored_prefs();

        expect(panel_like.sort.keys.length).toBe(0);
        expect(panel_like.permutation).toBeNull();
        expect(panel_like.filter.entries.length).toBe(0);
        expect(panel_like.filtered_indices).toBeNull();
        expect(panel_like.restore_id).toBe(-1);
        // No persistence writes from the synchronous reset.
        expect(sort_set).toEqual([]);
        expect(filter_set).toEqual([]);
    });

    it('forget writes empty state to both stores', async () => {
        const { panel_like, sort_set, filter_set } =
            await make_restore_panel();
        await panel_like.forget_persisted_prefs('h');
        expect(sort_set[0].keys.length).toBe(0);
        expect(filter_set[0].entries.length).toBe(0);
    });
});

describe('late-cancel invalidation ordering (finding C-2)', () => {
    it('bumps generation before awaiting persistence', async () => {
        const { panel_like } = await make_restore_panel({
            stored_sort: STORED_SORT,
        });
        panel_like.restore_id = 2;
        panel_like.restoring = false;
        panel_like.sort = STORED_SORT;
        panel_like.permutation = new Uint32Array(10);
        panel_like.current_schema_hash = () => 'h';
        panel_like.recompute_effective = () => undefined;
        panel_like.post_sort_applied = () => undefined;
        panel_like.post_filter_applied = () => undefined;

        // A slow store write: the generation must already be bumped
        // (invalidating reads in flight) by the time this is awaited.
        const my_gen_before = panel_like.generation;
        let my_gen_at_persist: number | null = null;
        panel_like.sort_state_store.set = async () => {
            my_gen_at_persist = panel_like.generation;
        };

        await panel_like.handle_cancel_restore({
            type: 'cancelRestore', restore_id: 2,
        });

        expect(panel_like.generation).toBe(my_gen_before + 1);
        expect(my_gen_at_persist).toBe(my_gen_before + 1);
    });
});

describe('stale restore state does not leak across opens (code-review root cause)', () => {
    it('a later send_metadata without a restore does not forget manual prefs', async () => {
        const { panel_like, sort_set, filter_set } =
            await make_restore_panel({ stored_sort: STORED_SORT });
        // Simulate: a prior restore was cancelled (its aborted
        // controller lingers), the user then manually applied a sort,
        // and the webview re-sends 'ready'. The new send_metadata begins
        // no restore (already restored), so it must read no cancel.
        const my_stale = new AbortController();
        my_stale.abort();
        panel_like.restore_abort = my_stale;
        panel_like.sort_restored = true;
        panel_like.filter_restored = true;
        panel_like.sort = STORED_SORT;
        panel_like.permutation = new Uint32Array(10);

        await panel_like.send_metadata();

        // The manually-applied sort survives; nothing forgotten.
        expect(panel_like.sort.keys.length).toBe(1);
        expect(sort_set).toEqual([]);
        expect(filter_set).toEqual([]);
    });

    it('a reload after a consumed restore re-announces the effective filter count (code-review round 3)', async () => {
        const { panel_like, posted } = await make_restore_panel({
            stored_filter: STORED_FILTER,
        });
        // Webview reload after the saved filter was already restored: the
        // one-shot flags are consumed and the filter is active in memory.
        panel_like.sort_restored = true;
        panel_like.filter_restored = true;
        panel_like.filter = STORED_FILTER;
        panel_like.filtered_indices = new Uint32Array([0, 1, 2]);
        panel_like.effective_perm = new Uint32Array([0, 1, 2]);

        await panel_like.send_metadata();

        // No fresh restore begins, but the effective (post-filter) count is
        // re-announced so the grid does not size for the full dataset.
        expect(posted.some(m => m.type === 'restorePending')).toBe(false);
        const my_applied = posted.find(m => m.type === 'filterApplied');
        expect(my_applied).toBeDefined();
        expect(my_applied.nobs_filtered).toBe(3);
    });
});

describe('user action mid-restore supersedes (paint-first race)', () => {
    it('a user sort during the restore read: no settle, no forget', async () => {
        const { panel_like, posted, sort_set, filter_set } =
            await make_restore_panel({
                stored_sort: STORED_SORT,
                stored_filter: STORED_FILTER,
            });
        let release: (() => void) | null = null;
        const my_gate = new Promise<void>(r => { release = r; });
        let calls = 0;
        // Gate only the restore's read; the user's later sort runs at once.
        panel_like.compute_sort_permutation = async () => {
            if (calls++ === 0) await my_gate;
            return new Uint32Array(10);
        };
        panel_like.current_schema_hash = () => 'h';
        panel_like.post_sort_status = () => undefined;
        panel_like.post_sort_applied = () =>
            posted.push({ type: 'sortApplied' });

        const p = panel_like.send_metadata();
        // Let the restore begin and park at the gated column read.
        await new Promise(r => setTimeout(r, 0));
        expect(panel_like.restoring).toBe(true);

        // The user applies their own sort over the live (natural) grid.
        await panel_like.handle_set_sort({
            type: 'setSort',
            keys: [{ col_index: 1, direction: 'desc' }],
            labels_on: true,
        });

        release!();
        await p;

        // User's sort applied + persisted; the superseded restore neither
        // settled nor forgot the saved filter.
        expect(panel_like.sort.keys[0].direction).toBe('desc');
        expect(sort_set.length).toBe(1);
        expect(filter_set).toEqual([]);
        expect(posted.some(m => m.type === 'restoreSettled')).toBe(false);
    });

    it('a user filter does not inherit the restore\'s committed sort (Codex HIGH)', async () => {
        const { panel_like, posted, filter_set } =
            await make_restore_panel({
                stored_sort: STORED_SORT,
                stored_filter: STORED_FILTER,
            });
        // The restore commits the saved sort, then parks in the filter
        // read (this is the window the bug lived in).
        panel_like.compute_sort_permutation =
            async () => new Uint32Array(10);
        let release: (() => void) | null = null;
        const my_gate = new Promise<void>(r => { release = r; });
        let filter_calls = 0;
        panel_like.compute_filter_indices = async () => {
            if (filter_calls++ === 0) await my_gate;
            return new Uint32Array([0, 1]);
        };
        panel_like.current_schema_hash = () => 'h';
        panel_like.post_filter_status = () => undefined;
        panel_like.post_filter_applied = () =>
            posted.push({ type: 'filterApplied' });

        const p = panel_like.send_metadata();
        await new Promise(r => setTimeout(r, 0));
        // Precondition: the restore has committed the sort in memory.
        expect(panel_like.sort.keys.length).toBe(1);
        expect(panel_like.permutation).not.toBeNull();

        // The user applies their own filter, superseding the restore.
        await panel_like.handle_set_filters({
            type: 'setFilters',
            entries: [{
                id: 'u1',
                col_index: 0,
                predicate: { kind: 'isNotEmpty' },
                enabled: true,
                include_missing: false,
            }],
            labels_on: true,
        });

        release!();
        await p;

        // The committed restored sort is discarded — no hidden sort under
        // the filter-only chip — and the restore does not settle.
        expect(panel_like.sort.keys.length).toBe(0);
        expect(panel_like.permutation).toBeNull();
        expect(panel_like.filter.entries.length).toBe(1);
        expect(filter_set.length).toBe(1);
        expect(posted.some(m => m.type === 'restoreSettled')).toBe(false);
    });
});

describe('dispose during restore (paint-first, finding #5)', () => {
    it('aborts the in-flight restore reads before closing the file', async () => {
        const { panel_like } = await make_restore_panel();
        panel_like.restoring = true;
        panel_like.restore_id = 0;
        const my_ctrl = new AbortController();
        panel_like.restore_abort = my_ctrl;
        panel_like.disposables = [];
        panel_like.dta_file = { close: () => undefined };
        panel_like.panel = {
            ...panel_like.panel,
            dispose: () => undefined,
        };
        const my_gen_before = panel_like.generation;

        panel_like.dispose();

        expect(my_ctrl.signal.aborted).toBe(true);
        expect(panel_like.restoring).toBe(false);
        expect(panel_like.restore_abort).toBeNull();
        expect(panel_like.generation).toBe(my_gen_before + 1);
        expect(panel_like.disposed).toBe(true);
    });
});

describe('running sorts and filters off the host (Phase 1a)', () => {
    const SORT_MSG = {
        type: 'setSort',
        keys: [{ col_index: 0, direction: 'asc' }],
        labels_on: true,
    };
    const FILTER_MSG = {
        type: 'setFilters',
        entries: [{
            id: 'f1',
            col_index: 1,
            predicate: { kind: 'isNotEmpty' },
            enabled: true,
            include_missing: false,
        }],
        labels_on: true,
    };

    /** A compute that runs until its signal aborts. */
    function stuck_compute(started: { resolve: () => void }) {
        return (_spec: unknown, signal?: AbortSignal) =>
            new Promise<Uint32Array>((_resolve, reject) => {
                started.resolve();
                signal?.addEventListener('abort', () => reject(
                    new DOMException('cancelled', 'AbortError')
                ));
            });
    }

    it('Cancel stops the running filter, drops a queued sort and keeps the applied order', async () => {
        const { panel_like, posted } = await make_restore_panel();
        panel_like.cancel_seq = 0;
        panel_like.current_schema_hash = () => 'h';
        const my_started = deferred();
        panel_like.compute_filter_indices = stuck_compute(my_started);
        let my_sorts = 0;
        panel_like.compute_sort_permutation = async () => {
            my_sorts++;
            return new Uint32Array(10);
        };

        const my_filter = panel_like.handle_message(FILTER_MSG);
        await my_started.promise;
        const my_sort = panel_like.handle_message(SORT_MSG);
        await panel_like.handle_message({ type: 'cancelCompute' });
        await Promise.all([my_filter, my_sort]);

        expect(my_sorts).toBe(0);
        expect(panel_like.filter).toEqual(EMPTY_FILTER);
        expect(panel_like.sort).toEqual(EMPTY_SORT);
        expect(panel_like.effective_perm).toBeNull();
        const my_cancelled = posted.filter(
            m => m.type === 'computeCancelled'
        );
        expect(my_cancelled).toEqual([{
            type: 'computeCancelled',
            sort: EMPTY_SORT,
            filter: EMPTY_FILTER,
            nobs_effective: 10,
        }]);
        expect(posted.some(m => m.type === 'filterApplied')).toBe(false);
        expect(posted.some(m => m.type === 'sortApplied')).toBe(false);
    });

    it('a newer sort stops the running one instead of waiting for it', async () => {
        const { panel_like, posted } = await make_restore_panel();
        panel_like.cancel_seq = 0;
        panel_like.current_schema_hash = () => 'h';
        const my_started = deferred();
        let my_calls = 0;
        panel_like.compute_sort_permutation = (
            spec: unknown,
            signal?: AbortSignal
        ) => {
            my_calls++;
            if (my_calls === 1) {
                return stuck_compute(my_started)(spec, signal);
            }
            return Promise.resolve(new Uint32Array([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]));
        };

        const my_first = panel_like.handle_message(SORT_MSG);
        await my_started.promise;
        const my_second = panel_like.handle_message({
            ...SORT_MSG,
            keys: [{ col_index: 0, direction: 'desc' }],
        });
        await Promise.all([my_first, my_second]);

        expect(my_calls).toBe(2);
        expect(panel_like.sort.keys[0].direction).toBe('desc');
        expect(posted.filter(m => m.type === 'sortApplied').length)
            .toBe(1);
        expect(posted.some(m => m.type === 'computeCancelled'))
            .toBe(false);
    });

    it('posts a page\'s pending strL cells even after the order generation moved', async () => {
        // A sort that starts, then is cancelled, bumps the generation but
        // leaves the webview's pages in place; their strLs must arrive.
        const { panel_like, posted } = await make_restore_panel();
        const my_rest = deferred<{ columns: number[]; rows: any[][] }>();
        panel_like.reader = {
            read_page: async () => ({
                rows: [[{ raw: 1 }, { raw: null, pending: true }]],
                rest: my_rest.promise,
            }),
        };
        const my_read = panel_like.handle_row_request({
            type: 'requestRows', start: 0, count: 1, request_id: 'req_9',
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        panel_like.commit_order_change();
        my_rest.resolve({ columns: [1], rows: [[{ raw: 'whole' }]] });
        await my_read;
        expect(posted[posted.length - 1]).toEqual({
            type: 'rowCells',
            start: 0,
            request_id: 'req_9',
            columns: [1],
            rows: [[{ raw: 'whole' }]],
        });
    });

    it('posts unreadable cells rather than leave strLs pending', async () => {
        const { panel_like, posted } = await make_restore_panel();
        panel_like.reader = {
            read_page: async () => ({
                rows: [[{ raw: 1 }, { raw: null, pending: true }]],
                rest: Promise.reject(new Error('disk gone')),
            }),
        };
        await panel_like.handle_row_request({
            type: 'requestRows', start: 0, count: 1, request_id: 'req_10',
        });
        const my_patch = posted[posted.length - 1];
        expect(my_patch.type).toBe('rowCells');
        expect(my_patch.columns).toEqual([1]);
        expect(my_patch.rows[0][0].formatted_display).toBe('(unreadable)');
    });

    it('stops serving a file a step worker found rewritten', async () => {
        const { FileChangedError } = await import(
            '../../../client/src/data-browser/compute-runner'
        );
        const { panel_like, posted } = await make_restore_panel();
        panel_like.compute = {
            run: async () => { throw new FileChangedError('changed'); },
        };
        await panel_like.handle_request_histogram({
            type: 'requestHistogram', col_index: 0,
        });
        expect(panel_like.file_changed).toBe(true);
        expect(posted.some(m => m.type === 'fileChanged')).toBe(true);
        // Pages are no longer read.
        let my_reads = 0;
        panel_like.reader = { read_page: async () => { my_reads++; } };
        await panel_like.handle_row_request({
            type: 'requestRows', start: 0, count: 1, request_id: 'req_11',
        });
        expect(my_reads).toBe(0);
    });

    it('does not open the old file on ready while a refresh runs', async () => {
        const { panel_like } = await make_restore_panel();
        const my_release = deferred();
        let my_opens = 0;
        panel_like.dta_file = null;
        panel_like.initialize = async () => { my_opens++; };
        panel_like.refresh_now = async () => {
            await my_release.promise;
            panel_like.dta_file = { close: () => undefined };
        };
        panel_like.send_metadata = async () => undefined;
        const my_refresh = panel_like.refresh({}, 'new.dta');
        const my_ready = panel_like.handle_message({ type: 'ready' });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(my_opens).toBe(0);
        my_release.resolve();
        await Promise.all([my_refresh, my_ready]);
        // The refresh opened the new file; ready only re-sends metadata.
        expect(my_opens).toBe(0);
    });

    it('runs refreshes one at a time', async () => {
        const { panel_like } = await make_restore_panel();
        const the_events: string[] = [];
        const my_first = deferred();
        panel_like.refresh_now = async (_sidecar: unknown, my_path: string) => {
            the_events.push(`start ${my_path}`);
            if (my_path === 'a.dta') await my_first.promise;
            the_events.push(`end ${my_path}`);
        };
        const my_a = panel_like.refresh({}, 'a.dta');
        const my_b = panel_like.refresh({}, 'b.dta');
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(the_events).toEqual(['start a.dta']);
        my_first.resolve();
        await Promise.all([my_a, my_b]);
        expect(the_events).toEqual([
            'start a.dta', 'end a.dta', 'start b.dta', 'end b.dta',
        ]);
    });

    it('answers a page read discarded by an order change with rowsStale', async () => {
        const { panel_like, posted } = await make_restore_panel();
        const my_read_started = deferred();
        const my_release = deferred();
        panel_like.reader = {
            read_page: async () => {
                my_read_started.resolve();
                await my_release.promise;
                return [[{ raw: 1 }, { raw: 'a' }]];
            },
        };

        const my_read = panel_like.handle_row_request({
            type: 'requestRows',
            start: 0,
            count: 1,
            request_id: 'req_7',
        });
        await my_read_started.promise;
        panel_like.commit_order_change();
        my_release.resolve();
        await my_read;

        expect(posted[posted.length - 1]).toEqual({
            type: 'rowsStale',
            start: 0,
            request_id: 'req_7',
        });
    });

    it('answers a page dropped for newer ones with rowsStale', async () => {
        const { PageDroppedError } = await import(
            '../../../client/src/data-browser/row-reader'
        );
        const { panel_like, posted } = await make_restore_panel();
        const the_grids: unknown[] = [];
        panel_like.effective_perm = new Uint32Array([5, 4, 3, 2, 1, 0]);
        panel_like.reader = {
            read_page: async (
                _rows: unknown, _start: number, _end: number, grid?: unknown
            ) => {
                the_grids.push(grid);
                if (grid) throw new PageDroppedError();
                return { rows: [[{ raw: 1 }]], rest: null };
            },
        };

        await panel_like.handle_row_request({
            type: 'requestRows', start: 2, count: 3, request_id: 'req_8',
        });
        expect(posted).toEqual([{
            type: 'rowsStale', start: 2, request_id: 'req_8',
        }]);
        // It is not a failed read: nothing is reported.
        expect(panel_like.page_error_reported).toBeFalsy();

        // Rows for a copy are asked for as rows that must be read.
        await panel_like.handle_copy_rows({
            type: 'requestCopyRows', request_id: 'copy-0',
            start: 0, count: 1, col_start: 0, col_end: 1,
        });
        expect(the_grids).toEqual([{ start: 2, count: 3 }, undefined]);
        expect(posted[1].rows).toEqual([[{ raw: 1 }]]);
    });

    it('copies in the order on screen when Copy was clicked', async () => {
        const { panel_like } = await make_restore_panel();
        const the_jobs: any[] = [];
        panel_like.effective_perm = new Uint32Array([2, 0, 1]);
        panel_like.compute = {
            run: async (job: any) => {
                the_jobs.push(job);
                // A sort commits while the copy runs.
                panel_like.effective_perm = new Uint32Array([0, 1, 2]);
                return { kind: 'copy', text: 'a\n3\n1\n2' };
            },
            dispose: async () => undefined,
        };
        clipboard_writes = [];

        await panel_like.handle_copy_column(0, false, false);

        expect([...the_jobs[0].order]).toEqual([2, 0, 1]);
        expect(the_jobs[0].kind).toBe('copy');
        expect(clipboard_writes).toEqual(['a\n3\n1\n2']);
    });
});

describe('closing during a refresh (Phase 1a)', () => {
    it('does not reopen after the panel closed while workers stopped', async () => {
        const { panel_like } = await make_restore_panel();
        const my_workers_stopped = deferred();
        let my_initialized = 0;
        panel_like.cancel_seq = 0;
        panel_like.histogram_cache = new Map();
        panel_like.disposables = [];
        panel_like.dta_path = '/data/old.dta';
        panel_like.compute = {
            run: async () => { throw new Error('unused'); },
            dispose: () => my_workers_stopped.promise,
        };
        panel_like.dta_file.close = () => undefined;
        panel_like.initialize = async () => { my_initialized++; };
        panel_like.begin_debug_timing = () => null;
        const the_unlinked: string[] = [];
        panel_like.unlink_kept_temp_file = (file_path: string) => {
            the_unlinked.push(file_path);
        };

        const my_refresh = panel_like.refresh(
            { name: 'ds', subsetted: false },
            '/data/new.dta'
        );
        panel_like.dispose_core(false);
        my_workers_stopped.resolve();
        await my_refresh;

        expect(panel_like.disposed).toBe(true);
        expect(my_initialized).toBe(0);
        expect(panel_like.dta_path).toBe('/data/old.dta');
        // The incoming temp file has no panel left to own it.
        expect(the_unlinked).toEqual(['/data/new.dta']);
    });
});

describe('copied text from the webview', () => {
    it('goes on the clipboard, with a warning if it is a preview', async () => {
        const { panel_like } = await make_restore_panel();
        clipboard_writes = [];

        await panel_like.handle_message({ type: 'copyStarted', copy_id: 1 });
        await panel_like.handle_message({
            type: 'copyText', copy_id: 1, text: 'whole', is_whole: true,
        });
        expect(clipboard_writes).toEqual(['whole']);
        expect(warnings).toEqual([]);

        await panel_like.handle_message({ type: 'copyStarted', copy_id: 2 });
        await panel_like.handle_message({
            type: 'copyText', copy_id: 2, text: 'preview', is_whole: false,
        });
        expect(clipboard_writes).toEqual(['whole', 'preview']);
        expect(warnings.length).toBe(1);
        expect(warnings[0]).toContain('could not be read');
    });
});
