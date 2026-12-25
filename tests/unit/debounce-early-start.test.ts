/**
 * Unit tests for updates started early by a waiting request.
 *
 * `wait_for_debounce` may start a pending update before its debounce window
 * ends. The windows here are far longer than any test, so an update that
 * runs at all was started early, and one that must wait never runs.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { CancellationTokenSource } from 'vscode-languageserver/node';
import { DocumentDebounceManager } from '../../src/utils/debounce-manager';
import { wait_until } from '../wait-until';

const URI = 'file:///early.do';
const LONG_WINDOW_MS = 60_000;

let manager: DocumentDebounceManager;
let steps: string[];

/** Let promise callbacks and setImmediate work run. */
async function drain(): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

function schedule(version: number, uri = URI): void {
    manager.schedule_validation(uri, version, async (parsed) => {
        steps.push(`parse ${version}`);
        await parsed();
        steps.push(`resume ${version}`);
    });
}

/** Run a first update to its diagnostics, so the next may start early. */
async function run_first_update(): Promise<void> {
    manager.set_debounce_ms(0);
    schedule(1);
    await manager.wait_for_debounce(URI);
    await drain();
    manager.set_debounce_ms(LONG_WINDOW_MS);
    steps = [];
}

/** Supersede an early start, as fast typing does. Leaves edit 3 pending. */
async function begin_burst(): Promise<void> {
    await run_first_update();
    schedule(2);
    await manager.wait_for_debounce(URI);
    schedule(3);
    await drain();
    expect(steps).toEqual(['parse 2', 'resume 2']);
    steps = [];
}

function waiter_count(): number {
    const internals = manager as unknown as {
        pending_updates: Map<string, { waiters: Set<unknown> }>;
    };
    return internals.pending_updates.get(URI)?.waiters.size ?? 0;
}

beforeEach(() => {
    manager = new DocumentDebounceManager({ max_concurrent_parses: 1 });
    steps = [];
});

afterEach(() => {
    manager.dispose();
});

describe('Updates started early by a waiting request', () => {
    it('releases the request at the parse and holds the diagnostics', async () => {
        await run_first_update();
        schedule(2);
        await manager.wait_for_debounce(URI);
        await drain();
        expect(steps).toEqual(['parse 2']);
    });

    it('keeps the window when no request waits', async () => {
        await run_first_update();
        schedule(2);
        await drain();
        expect(steps).toEqual([]);
        expect(manager.is_pending(URI)).toBe(true);
    });

    it('keeps the window for the first update after opening', async () => {
        manager.set_debounce_ms(LONG_WINDOW_MS);
        schedule(1);
        void manager.wait_for_debounce(URI);
        await drain();
        expect(steps).toEqual([]);

        // A reopened document starts over
        await run_first_update();
        manager.on_close(URI);
        schedule(1);
        void manager.wait_for_debounce(URI);
        await drain();
        expect(steps).toEqual([]);
    });

    it('starts one update early in a burst, then again after a pause', async () => {
        await run_first_update();
        for (let version = 2; version <= 20; version++) {
            schedule(version);
            void manager.wait_for_debounce(URI);
            await drain();
        }
        expect(steps).toEqual(['parse 2', 'resume 2']);

        // The pause lets the last update run on its timer
        manager.set_debounce_ms(0);
        schedule(21);
        await manager.wait_for_debounce(URI);
        await drain();
        expect(steps.slice(2)).toEqual(['parse 21', 'resume 21']);
        manager.set_debounce_ms(LONG_WINDOW_MS);
        schedule(22);
        await manager.wait_for_debounce(URI);
        expect(steps.at(-1)).toBe('parse 22');
    });

    it('starts a slow parse early only after a pause', async () => {
        const window_ms = 60;
        const schedule_slow = (version: number): void =>
            manager.schedule_validation(URI, version, async (parsed) => {
                await new Promise((resolve) => setTimeout(resolve, 30));
                await parsed();
                steps.push(`resume ${version}`);
            });
        manager.set_debounce_ms(0);
        schedule_slow(1);
        await wait_until(() => steps.length === 1, 'the first diagnostics');
        manager.set_debounce_ms(window_ms);
        schedule_slow(2);
        await wait_until(() => steps.length === 2, 'the second diagnostics');

        // Right after diagnostics, as in steady typing
        schedule_slow(3);
        void manager.wait_for_debounce(URI);
        expect(manager.is_pending(URI)).toBe(true);
        await wait_until(() => steps.length === 3, 'the third diagnostics');

        await new Promise((resolve) => setTimeout(resolve, window_ms * 2));
        schedule_slow(4);
        void manager.wait_for_debounce(URI);
        expect(manager.is_pending(URI)).toBe(false);
    });

    it('forgets a document closed while its diagnostics wait', async () => {
        await run_first_update();
        let finish = (): void => {};
        const request = manager.run_request(URI, () =>
            new Promise<void>((resolve) => { finish = resolve; }));
        manager.set_debounce_ms(0);
        schedule(2);
        await wait_until(() => steps.includes('parse 2'), 'edit 2 to parse');
        manager.on_close(URI);
        finish();
        await request;
        await drain();
        for (const field of ['pending_updates', 'early_from_ms',
            'held_diagnostics', 'running_requests', 'current_versions']) {
            const internals = manager as unknown as
                Record<string, Map<string, unknown>>;
            expect([field, internals[field].size]).toEqual([field, 0]);
        }
    });

    it('starts every edit early when each reaches its diagnostics', async () => {
        await run_first_update();
        manager.set_debounce_ms(15);
        for (let version = 2; version <= 4; version++) {
            schedule(version);
            const waited = manager.wait_for_debounce(URI);
            expect(manager.is_pending(URI)).toBe(false);
            await waited;
            await wait_until(
                () => steps.at(-1) === `resume ${version}`,
                `the diagnostics of edit ${version}`
            );
        }
    });

    it('moves waiting requests to the edit that supersedes theirs', async () => {
        await begin_burst();
        let is_answered = false;
        const answer = manager.run_request(URI, async () => {
            await manager.wait_for_debounce(URI);
            is_answered = true;
            steps.push('answer');
        });
        schedule(4);
        await drain();
        expect(is_answered).toBe(false);

        manager.set_debounce_ms(0);
        schedule(5);
        await answer;
        await drain();
        expect(steps).toEqual(['parse 5', 'answer', 'resume 5']);
    });

    it('answers the newest request first, the rest after it', async () => {
        await begin_burst();
        const the_steps: string[] = [];
        const ask = (request: number) => manager.run_request(URI, async () => {
            await manager.wait_for_debounce(URI);
            the_steps.push(`start ${request}`);
            await drain();
            the_steps.push(`end ${request}`);
        });
        const the_requests = [ask(1), ask(2), ask(3)];
        manager.set_debounce_ms(0);
        schedule(4);
        await Promise.all(the_requests);
        expect(the_steps).toEqual([
            'start 3', 'end 3', 'start 1', 'start 2', 'end 1', 'end 2',
        ]);
    });

    it('releases the rest when the newest was not a run_request', async () => {
        await begin_burst();
        const the_older = [1, 2].map(() => manager.run_request(
            URI, () => manager.wait_for_debounce(URI)
        ));
        // Released first, but nothing records when it has finished
        const newest = manager.wait_for_debounce(URI);
        manager.set_debounce_ms(0);
        schedule(4);
        await Promise.all([newest, ...the_older]);
    });

    it('ends the hold when a newer edit arrives', async () => {
        await run_first_update();
        schedule(2);
        await manager.wait_for_debounce(URI);
        schedule(3);
        await drain();
        // The callback resumes to find its document has changed
        expect(steps).toEqual(['parse 2', 'resume 2']);
        expect(manager.is_pending(URI)).toBe(true);
    });

    it('starts diagnostics after the requests already running', async () => {
        await run_first_update();
        manager.set_debounce_ms(10);
        let finish = (): void => {};
        const request = manager.run_request(URI, async () => {
            await manager.wait_for_debounce(URI);
            steps.push('request');
            await new Promise<void>((resolve) => { finish = resolve; });
            throw new Error('a failed request must not block diagnostics');
        }).catch(() => steps.push('request ends'));
        schedule(2);
        // The request arrived before the edit, so it waits for nothing
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(steps).toEqual(['request', 'parse 2']);
        finish();
        await request;
        await drain();
        expect(steps).toEqual(
            ['request', 'parse 2', 'request ends', 'resume 2']);
    });

    it('lets an answer be written before diagnostics start', async () => {
        manager.set_debounce_ms(0);
        const request = manager.run_request(URI, async () => {
            await manager.wait_for_debounce(URI);
        });
        schedule(1);
        const answered = manager.run_request(URI, () =>
            manager.wait_for_debounce(URI)
        ).then(() => setImmediate(() => steps.push('written')));
        await Promise.all([request, answered]);
        await drain();
        expect(steps).toEqual(['parse 1', 'written', 'resume 1']);
    });

    it('makes a request that arrives during diagnostics wait for them', async () => {
        await run_first_update();
        manager.set_debounce_ms(0);
        let finish_diagnostics = (): void => {};
        manager.schedule_validation(URI, 2, async (parsed) => {
            await parsed();
            steps.push('diagnostics start');
            await new Promise<void>((resolve) => {
                finish_diagnostics = resolve;
            });
            steps.push('diagnostics end');
        });
        await wait_until(() => steps.length > 0, 'diagnostics to start');
        const request = manager.wait_for_debounce(URI).then(() => {
            steps.push('request');
        });
        await drain();
        finish_diagnostics();
        await request;
        expect(steps).toEqual(
            ['diagnostics start', 'diagnostics end', 'request']);
    });

    it('does not deadlock when a running request waits for a newer edit', async () => {
        // One parse slot: the held update must not keep it from edit 3
        await run_first_update();
        manager.set_debounce_ms(0);
        let ask_again = (): void => {};
        const asked = new Promise<void>((resolve) => { ask_again = resolve; });
        const request = manager.run_request(URI, async () => {
            await asked;
            await manager.wait_for_debounce(URI);
            steps.push('request');
        });
        schedule(2);
        await wait_until(() => steps.includes('parse 2'), 'edit 2 to parse');
        schedule(3);
        ask_again();
        await request;
        await drain();
        expect(steps.indexOf('parse 3')).toBeLessThan(steps.indexOf('request'));
        expect(steps).toContain('resume 3');
    });

    it('keeps the parse slot through diagnostics when nothing waits', async () => {
        manager.set_debounce_ms(0);
        for (const version of [1, 2, 3]) {
            manager.schedule_validation(
                `file:///slot_${version}.do`, version, async (parsed) => {
                    steps.push(`parse ${version}`);
                    await parsed();
                    await drain();
                    steps.push(`diagnosed ${version}`);
                });
        }
        await wait_until(() => steps.length === 6, 'three updates to finish');
        expect(steps).toEqual([1, 2, 3].flatMap((version) =>
            [`parse ${version}`, `diagnosed ${version}`]));
    });

    it('leaves other documents their parse slot while holding', async () => {
        await run_first_update();
        schedule(2);
        await manager.wait_for_debounce(URI);
        manager.set_debounce_ms(0);
        schedule(7, 'file:///other.do');
        await manager.wait_for_debounce('file:///other.do');
        expect(steps).toEqual(['parse 2', 'parse 7', 'resume 7']);
    });

    it('does not start early into a full queue, which would drop it', async () => {
        await run_first_update();
        manager.set_debounce_ms(0);
        let unblock = (): void => {};
        manager.schedule_validation('file:///busy.do', 1, () =>
            new Promise((resolve) => { unblock = resolve; }));
        for (let i = 0; i < 20; i++) {
            schedule(1, `file:///queued_${i}.do`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        manager.set_debounce_ms(LONG_WINDOW_MS);
        schedule(2);
        void manager.wait_for_debounce(URI);
        expect(manager.is_pending(URI)).toBe(true);
        expect(manager.get_metrics().dropped_parses).toBe(0);
        unblock();
    });

    it('forgets a cancelled request and keeps the update', async () => {
        await begin_burst();
        const source = new CancellationTokenSource();
        const cancelled = manager.wait_for_debounce(URI, source.token);
        expect(waiter_count()).toBe(1);
        source.cancel();
        await cancelled;
        expect(waiter_count()).toBe(0);
        expect(manager.is_pending(URI)).toBe(true);
    });

    it('starts nothing for a request that arrives cancelled', async () => {
        await run_first_update();
        const source = new CancellationTokenSource();
        source.cancel();
        schedule(2);
        await manager.wait_for_debounce(URI, source.token);
        await drain();
        expect(steps).toEqual([]);
        await manager.wait_for_debounce(URI);
        expect(steps).toEqual(['parse 2']);
    });

    it('releases requests and holds on close and dispose', async () => {
        await begin_burst();
        const closed = manager.wait_for_debounce(URI);
        manager.on_close(URI);
        await closed;
        await drain();
        expect(steps).toEqual([]);

        await run_first_update();
        schedule(2);
        await manager.wait_for_debounce(URI);
        manager.dispose();
        await drain();
        expect(steps).toEqual(['parse 2', 'resume 2']);
    });
});
