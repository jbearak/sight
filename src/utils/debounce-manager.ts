/**
 * Debounce Manager for batching rapid document changes.
 * Prevents excessive re-parsing by coalescing multiple edits within a
 * configurable window, with backpressure handling and metrics tracking.
 */

import type { CancellationToken, Disposable } from 'vscode-languageserver';
import { logger } from './logger';

/**
 * Work scheduled for one document. The callback calls `parsed()` once the
 * document is parsed, which releases waiting requests, and awaits the result
 * before running diagnostics. The document may have changed again by then,
 * so the callback must check. Requests are also released when the callback
 * ends without calling it.
 */
export type ValidationCallback = (
    parsed: () => Promise<void>
) => Promise<void>;

/**
 * Interface for debounce manager operations.
 */
export interface DebounceManager {
    /**
     * Schedule a document validation after debounce window.
     * Cancels any pending validation for the same URI.
     */
    schedule_validation(
        uri: string,
        version: number,
        callback: ValidationCallback
    ): void;

    /**
     * Cancel pending validation for a document.
     */
    cancel(uri: string): void;

    /**
     * Clean up when document is closed.
     */
    on_close(uri: string): void;

    /**
     * Get debounce window in milliseconds.
     */
    get_debounce_ms(): number;

    /**
     * Set debounce window in milliseconds.
     */
    set_debounce_ms(ms: number): void;

    /**
     * Check if a document has a pending parse (in debounce or queue).
     * Used to determine if diagnostics request should wait or use cached.
     */
    is_pending(uri: string): boolean;

    /**
     * Get current metrics.
     */
    get_metrics(): DebounceMetrics;

    /**
     * Wait until the newest scheduled update for the URI is parsed, starting
     * it early unless edits are arriving in a fast burst. An edit that arrives meanwhile
     * extends the wait to that edit's update. Resolves immediately if no
     * update is pending, and as soon as `token` is cancelled.
     */
    wait_for_debounce(uri: string, token?: CancellationToken): Promise<void>;

    /**
     * Dispose the debounce manager: cancel all pending timers,
     * clear the parse queue, and reject further schedule_validation calls.
     */
    dispose(): void;
}

/**
 * Metrics tracked by the debounce manager.
 */
export interface DebounceMetrics {
    merged_parses: number;      // Parses avoided due to debounce
    dropped_parses: number;     // Parses dropped due to queue full
    stale_parses: number;       // Parses skipped due to version staleness
}

/**
 * Internal queue item for pending parses.
 */
interface ParseQueueItem {
    uri: string;
    version: number;
    callback: () => Promise<void>;
}

/**
 * The newest scheduled update of a document, from schedule_validation until
 * it is parsed, and again while its diagnostics run.
 */
interface PendingUpdate {
    /** When the debounce window ends, on the performance.now() clock. */
    due_ms: number;
    /** Whether a waiting request may start the update early. */
    can_start_early: boolean;
    is_started_early: boolean;
    /** Begin the update now instead of when its timer fires. */
    start: () => void;
    /** Requests waiting for this update, including any it superseded. */
    waiters: Set<() => void>;
}

/**
 * A document that takes longer than this to parse starts an update early only
 * after a pause in typing. About 1,000 lines parse in half this time. At 120
 * ms between keys, a 5,000-line file is often edited again before its
 * diagnostics are due, and each such early start is an extra parse.
 */
const SLOW_PARSE_MS = 20;

/** The longest that older requests wait for the newest one to finish first. */
const NEWEST_FIRST_LIMIT_MS = 100;

/**
 * DocumentDebounceManager implements debouncing for document validation.
 *
 * Features:
 * - Batches rapid document changes within a configurable window
 * - Manages concurrent parse operations with backpressure
 * - Tracks version staleness to skip obsolete parses
 * - Auto-scales max_concurrent_parses based on CPU cores
 * - Provides metrics for monitoring and debugging
 */
export class DocumentDebounceManager implements DebounceManager {
    private pending_timers: Map<string, NodeJS.Timeout> = new Map();
    // Spec compliance: debounce window defaults to 100ms.
    private debounce_ms: number = 100;
    private active_parses: number = 0;
    private max_concurrent_parses: number;
    private readonly MAX_QUEUE_LENGTH = 20;
    private parse_queue: ParseQueueItem[] = [];
    private current_versions: Map<string, number> = new Map();

    // Dispose flag — when true, schedule_validation is a no-op
    private disposed: boolean = false;

    // Updates that requests must wait for
    private pending_updates: Map<string, PendingUpdate> = new Map();

    // Updates parsed early whose diagnostics wait for the debounce window.
    // Calling the function ends that wait.
    private held_diagnostics: Map<string, () => void> = new Map();

    // When each document's next update may start early, on the
    // performance.now() clock. Set only once its last update got as far as
    // its diagnostics: when edits come faster than that, an early start is
    // an extra parse, because the next edit would have replaced the update
    // before its timer fired. A burst of fast edits therefore costs at most
    // one extra parse.
    private early_from_ms: Map<string, number> = new Map();

    // Requests being answered, by document
    private running_requests: Map<string, Set<Promise<unknown>>> = new Map();

    // Metrics
    private metrics: DebounceMetrics = {
        merged_parses: 0,      // Parses avoided due to debounce
        dropped_parses: 0,     // Parses dropped due to queue full
        stale_parses: 0,       // Parses skipped due to version staleness
    };

    /**
     * Create a new DocumentDebounceManager.
     *
     * @param config Optional configuration
     * @param config.max_concurrent_parses Maximum concurrent parses
     *        (default: auto-scaled based on CPU cores)
     */
    constructor(config?: { max_concurrent_parses?: number }) {
        // Default to min(2, cores/2), prefer os.cpus() for Node.js LSP
        let cpu_count = 2;
        try {
            // Node.js environment
            cpu_count = require('os').cpus().length;
        } catch {
            // Browser environment (unlikely for LSP, but safe fallback)
            const nav = (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator;
            if (nav?.hardwareConcurrency) {
                cpu_count = nav.hardwareConcurrency;
            }
        }
        this.max_concurrent_parses =
            config?.max_concurrent_parses ??
            Math.max(1, Math.min(2, Math.floor(cpu_count / 2)));
    }

    /**
     * Schedule a document validation after debounce window.
     * Cancels any pending validation for the same URI.
     */
    schedule_validation(
        uri: string,
        version: number,
        callback: ValidationCallback
    ): void {
        if (this.disposed) return;

        this.current_versions.set(uri, version);

        // If we're replacing a pending timer, count as merged
        if (this.pending_timers.has(uri)) {
            this.metrics.merged_parses++;
        }

        // Replace any older update. Its waiters carry over: answering them
        // now would answer from text older than they asked about.
        const waiters = this.pending_updates.get(uri)?.waiters ?? new Set();
        this.drop_scheduled_work(uri);

        const start = (): void => {
            clearTimeout(this.pending_timers.get(uri));
            this.pending_timers.delete(uri);
            this.enqueue_parse(uri, version, () =>
                this.run_update(uri, my_update, callback)
            );
        };
        const now_ms = performance.now();
        const early_from_ms = this.early_from_ms.get(uri) ?? Infinity;
        this.early_from_ms.delete(uri);
        const my_update: PendingUpdate = {
            due_ms: now_ms + this.debounce_ms,
            can_start_early: now_ms >= early_from_ms,
            is_started_early: false,
            start,
            waiters,
        };
        this.pending_updates.set(uri, my_update);
        this.pending_timers.set(uri, setTimeout(start, this.debounce_ms));
    }

    /**
     * Internal: Run one update. Its waiters continue when it is parsed. Its
     * diagnostics start no sooner than they would have without an early
     * start, so an early start never causes an extra diagnostics run.
     *
     * Requests and diagnostics of one document take turns. Both resolve its
     * cross-file scope; run together, each does the work and slows the
     * other, while in turn the second reuses what the first cached.
     */
    private async run_update(
        uri: string,
        my_update: PendingUpdate,
        callback: ValidationCallback
    ): Promise<void> {
        const start_ms = performance.now();
        const early_by_ms = my_update.is_started_early
            ? my_update.due_ms - start_ms
            : 0;
        let is_slow = false;
        const release_waiters = (): boolean => {
            // A newer update owns the waiters, or the document was closed
            if (this.pending_updates.get(uri) !== my_update) return false;
            this.resolve_waiters(uri);
            return true;
        };

        try {
            await callback(async () => {
                if (!release_waiters()) return;
                is_slow = performance.now() - start_ms > SLOW_PARSE_MS;
                let is_due = true;
                if (early_by_ms > 0 || this.running_requests.has(uri)) {
                    // Give up the parse slot while only waiting. A running
                    // request may itself wait for a newer update to get one.
                    this.active_parses--;
                    this.process_queue();
                    if (early_by_ms > 0) {
                        is_due = await this.hold_diagnostics(uri, early_by_ms);
                    }
                    if (is_due && !is_slow) {
                        this.early_from_ms.set(uri, performance.now());
                    }
                    await Promise.allSettled(
                        this.running_requests.get(uri) ?? []
                    );
                    // Diagnostics can block the event loop, so let the
                    // answers go out first
                    await new Promise((resolve) => setImmediate(resolve));
                    this.active_parses++;
                } else if (!is_slow) {
                    this.early_from_ms.set(uri, start_ms);
                }
                // Requests that arrive while diagnostics run wait for them
                if (is_due && !this.pending_updates.has(uri) &&
                    this.current_versions.has(uri)) {
                    this.pending_updates.set(uri, my_update);
                }
            });
        } finally {
            if (release_waiters() && is_slow) {
                this.early_from_ms.set(
                    uri, performance.now() + this.debounce_ms
                );
            }
        }
    }

    /**
     * Internal: Resolve to true after `delay_ms`, or to false as soon as the
     * document changes again, is closed, or the manager is disposed.
     */
    private hold_diagnostics(uri: string, delay_ms: number): Promise<boolean> {
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.held_diagnostics.delete(uri);
                resolve(true);
            }, delay_ms);
            this.held_diagnostics.set(uri, () => {
                clearTimeout(timer);
                this.held_diagnostics.delete(uri);
                resolve(false);
            });
        });
    }

    /**
     * Internal: Let every request waiting on the URI continue. The newest
     * goes first: after a burst of edits, it is the one the user still sees.
     * The rest follow once a request has finished and cached the scope.
     */
    private resolve_waiters(uri: string): void {
        const pending = this.pending_updates.get(uri);
        if (!pending) return;
        this.pending_updates.delete(uri);

        const the_waiters = [...pending.waiters];
        the_waiters.pop()?.();
        const release_rest = (): void => {
            for (const my_waiter of the_waiters) {
                my_waiter();
            }
        };
        if (the_waiters.length === 0) return;
        const requests = this.running_requests.get(uri);
        if (!requests) {
            release_rest();
            return;
        }
        // The request just released may not have come through run_request.
        // Then the running ones can all be among the rest, and none would
        // ever finish, so do not wait for them longer than this.
        const timer = setTimeout(release_rest, NEWEST_FIRST_LIMIT_MS);
        const release_now = (): void => {
            clearTimeout(timer);
            release_rest();
        };
        void Promise.race(requests).then(release_now, release_now);
    }

    /**
     * Internal: Stop work scheduled for the URI, without releasing waiters.
     */
    private drop_scheduled_work(uri: string): void {
        clearTimeout(this.pending_timers.get(uri));
        this.pending_timers.delete(uri);
        this.held_diagnostics.get(uri)?.();
        this.parse_queue = this.parse_queue.filter(
            (item) => item.uri !== uri
        );
    }

    /**
     * Internal: Enqueue a parse for execution.
     * Executes immediately if capacity available, otherwise queues.
     */
    private enqueue_parse(
        uri: string,
        version: number,
        callback: () => Promise<void>
    ): void {
        // Drop if queue is full (backpressure)
        if (this.parse_queue.length >= this.MAX_QUEUE_LENGTH) {
            logger.warn(
                `Parse queue full, dropping ${uri} v${version}`
            );
            this.metrics.dropped_parses++;
            // Release waiters so they are not left hanging
            this.resolve_waiters(uri);
            return;
        }

        if (this.active_parses < this.max_concurrent_parses) {
            // Fire and forget, but handle errors
            this.execute_parse(uri, version, callback).catch((err) => {
                logger.error(`Parse failed for ${uri}: ${err}`);
            });
        } else {
            // Queue for later execution (backpressure)
            this.parse_queue.push({ uri, version, callback });
        }
    }

    /**
     * Internal: Execute a parse operation.
     * Handles version staleness checks and error handling.
     */
    private async execute_parse(
        uri: string,
        version: number,
        callback: () => Promise<void>
    ): Promise<void> {
        // Version guard: skip if stale
        const current = this.current_versions.get(uri);
        if (current !== undefined && version < current) {
            logger.debug(
                `Skipping stale parse for ${uri} v${version} ` +
                    `(current: v${current})`
            );
            this.metrics.stale_parses++;
            return;
        }

        this.active_parses++;
        try {
            // Yield to event loop before starting parse
            await new Promise((resolve) => setImmediate(resolve));
            await callback();
        } catch (error) {
            // Log but don't rethrow - parse failures shouldn't crash server
            logger.error(`Parse error for ${uri}: ${error}`);
        } finally {
            this.active_parses--;
            this.process_queue();
        }
    }

    /**
     * Internal: Process queued parses.
     * Removes stale items and executes next item if capacity available.
     */
    private process_queue(): void {
        // Remove stale items from queue
        const before_length = this.parse_queue.length;
        this.parse_queue = this.parse_queue.filter((item) => {
            const current = this.current_versions.get(item.uri);
            return current === undefined || item.version >= current;
        });
        this.metrics.stale_parses += before_length - this.parse_queue.length;

        if (
            this.parse_queue.length > 0 &&
            this.active_parses < this.max_concurrent_parses
        ) {
            const next = this.parse_queue.shift()!;
            // Fire and forget with error handling
            this.execute_parse(next.uri, next.version, next.callback).catch(
                (err) => {
                    logger.error(
                        `Queued parse failed for ${next.uri}: ${err}`
                    );
                }
            );
        }
    }

    /**
     * Check if a document has a pending parse (in debounce or queue).
     * Used to determine if diagnostics request should wait or use cached.
     */
    is_pending(uri: string): boolean {
        return (
            this.pending_timers.has(uri) ||
            this.parse_queue.some((item) => item.uri === uri)
        );
    }

    /**
     * Cancel pending validation for a document.
     * Resolves any pending wait_for_debounce promises so
     * waiters are not left hanging.
     */
    cancel(uri: string): void {
        this.drop_scheduled_work(uri);
        this.resolve_waiters(uri);
    }

    /**
     * Call when document is closed to clean up tracking.
     */
    on_close(uri: string): void {
        this.cancel(uri);
        this.current_versions.delete(uri);
        this.early_from_ms.delete(uri);
    }

    /**
     * Get debounce window in milliseconds.
     */
    get_debounce_ms(): number {
        return this.debounce_ms;
    }

    /**
     * Set debounce window in milliseconds.
     */
    set_debounce_ms(ms: number): void {
        this.debounce_ms = ms;
    }

    /**
     * Get current metrics.
     */
    get_metrics(): DebounceMetrics {
        return { ...this.metrics };
    }

    /**
     * Wait until the newest scheduled update for the URI is parsed.
     * Resolves immediately if no update is pending (Req 10.3).
     */
    async wait_for_debounce(
        uri: string,
        token?: CancellationToken
    ): Promise<void> {
        const pending = this.pending_updates.get(uri);
        if (!pending || token?.isCancellationRequested) return;

        // A full queue would drop an update now that its timer may still save
        if (pending.can_start_early && this.pending_timers.has(uri) &&
            this.parse_queue.length < this.MAX_QUEUE_LENGTH) {
            pending.is_started_early = true;
            pending.start();
        }
        await new Promise<void>((resolve) => {
            let cancellation: Disposable | undefined = undefined;
            const finish = (): void => {
                // A newer update shares this set, so a cancelled request
                // leaves nothing behind there either
                pending.waiters.delete(finish);
                cancellation?.dispose();
                resolve();
            };
            pending.waiters.add(finish);
            cancellation = token?.onCancellationRequested(finish);
        });
    }

    /**
     * Run a request on a document. Diagnostics that become due meanwhile
     * start after it.
     */
    async run_request<T>(uri: string, answer: () => Promise<T>): Promise<T> {
        const my_answer = answer();
        const requests = this.running_requests.get(uri) ?? new Set();
        this.running_requests.set(uri, requests);
        requests.add(my_answer);
        try {
            return await my_answer;
        } finally {
            requests.delete(my_answer);
            if (requests.size === 0) {
                this.running_requests.delete(uri);
            }
        }
    }

    /**
     * Dispose the debounce manager: set disposed flag, cancel all
     * pending timers, empty the parse queue, clear version tracking,
     * and resolve any pending debounce promises (Req 1.2, 1.5).
     * Idempotent — second call is a no-op.
     */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;

        // Clear all pending timers
        for (const my_timer of this.pending_timers.values()) {
            clearTimeout(my_timer);
        }
        this.pending_timers.clear();

        // Clear parse queue
        this.parse_queue = [];

        // Clear version tracking
        this.current_versions.clear();

        // Release waiting requests and held updates so none is left hanging
        for (const my_uri of [...this.pending_updates.keys()]) {
            this.resolve_waiters(my_uri);
        }
        for (const my_end_hold of [...this.held_diagnostics.values()]) {
            my_end_hold();
        }
        this.early_from_ms.clear();
    }
}
