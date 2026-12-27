/**
 * The data browser's webview `App` mounted on a fake DOM and connected
 * to the real host panel, for tests of the two together.
 *
 * The app is bundled with a stand-in for the grid component, which
 * needs a canvas. A bundle, not `mock.module`: that has no effect once
 * another test in the process has loaded the real grid.
 */

import { wait_until } from '../../../wait-until';
import type { Rectangle } from '@glideapps/glide-data-grid';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { install_fake_dom, type FakeDom, type FakeElement } from './fake-dom';

type Bundle = typeof import('./bundle-entry');

let the_bundle: Promise<Bundle> | null = null;

async function build_bundle(): Promise<Bundle> {
    const my_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sight-app-'));
    const my_build = await Bun.build({
        entrypoints: [path.join(import.meta.dir, 'bundle-entry.ts')],
        outdir: my_dir,
        target: 'bun',
        define: { 'process.env.NODE_ENV': '"production"' },
        plugins: [{
            name: 'grid-stand-in',
            setup(build) {
                const my_stand_in = path.join(
                    import.meta.dir, 'grid-stand-in.ts'
                );
                build.onResolve(
                    { filter: /^@glideapps\/glide-data-grid$/ },
                    my_args => path.basename(my_args.importer)
                        === path.basename(my_stand_in)
                        ? undefined
                        : { path: my_stand_in }
                );
                build.onLoad({ filter: /\.css$/ }, () => ({
                    contents: '', loader: 'js',
                }));
            },
        }],
    });
    if (!my_build.success) throw new AggregateError(my_build.logs);
    const my_bundle = await import(
        pathToFileURL(path.join(my_dir, 'bundle-entry.js')).href
    );
    fs.rmSync(my_dir, { recursive: true, force: true });
    return my_bundle as Bundle;
}

export interface AppOptions {
    path: string;
    /** Give the webview whole rows, as before column tiles. */
    whole_rows?: boolean;
    /** Read in the reader thread (this script), not in process. */
    reader_worker_path?: string;
    /** Hold back or change a message between host and webview. */
    to_webview?: (message: any, deliver: (message: any) => void) => void;
    /** The text an earlier test's `vscode` mock puts on the clipboard. */
    clipboard: string[];
}

export interface AppHarness {
    /** Every message the webview sent, in order. */
    sent: any[];
    /** Every message it got. */
    received: any[];
    /** Messages the host posted once its panel was closed. */
    posted_after_close: any[];
    panel: any;
    scroll_to(position: { row?: number; x_px?: number }): Promise<void>;
    /** Size the grid. */
    resize(size: { width_px?: number; rows?: number }): Promise<void>;
    /** Drag the border of the column with this name, and let go. */
    resize_column(name: string, width_px: number): Promise<void>;
    /** Click the toolbar button or popover item with this text. */
    click(text: string): Promise<void>;
    select(rect: Rectangle): Promise<void>;
    select_rows(first: number, count: number): Promise<void>;
    press(code: string): Promise<void>;
    /** Copy the selection: the text put on the clipboard. */
    copy(): Promise<string>;
    /** Send the host a message, as if from the webview. */
    host(message: any): Promise<void>;
    /** Wait until nothing more is on its way. */
    settle(): Promise<void>;
    /** Text and style of the cells on screen, and every column's width. */
    screen(): {
        region: Rectangle | null;
        rows: number;
        cells: string[][];
        widths: Record<string, number>;
    };
    /** Cells the app has had repainted, in order. */
    damage: readonly [col: number, row: number][];
    close(): Promise<void>;
}

const sleep = (time_ms: number): Promise<void> =>
    new Promise(resolve => setTimeout(resolve, time_ms));

export async function open_app(options: AppOptions): Promise<AppHarness> {
    const {
        App,
        CompactSelection,
        createElement,
        createRoot,
        flushSync,
        getCopyBufferContents,
        GridCellKind,
        report_region,
        the_grid,
    } = await (the_bundle ??= build_bundle());
    const my_dom: FakeDom = install_fake_dom();
    const real_set_timeout = globalThis.setTimeout;
    const real_clear_timeout = globalThis.clearTimeout;
    // The webview's waits (a rest before measuring widths again) are not
    // what these tests time: they are cut short, and `settle` sits out
    // those still running.
    const the_waits = new Set<unknown>();
    globalThis.setTimeout = ((
        callback: (...args: unknown[]) => void,
        time_ms = 0,
        ...the_args: unknown[]
    ) => {
        const my_timer = real_set_timeout(() => {
            the_waits.delete(my_timer);
            callback(...the_args);
        }, Math.min(time_ms, 5));
        if (time_ms >= 100) the_waits.add(my_timer);
        return my_timer;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((my_timer: any) => {
        the_waits.delete(my_timer);
        real_clear_timeout(my_timer);
    }) as typeof clearTimeout;
    const sent: any[] = [];
    const received: any[] = [];
    const posted_after_close: any[] = [];
    let is_disposed = false;
    let message_count = 0;
    let in_flight = 0;
    let is_open = true;
    let receive: (message: any) => Promise<void> = async () => undefined;

    const deliver = (message: any): void => {
        if (!is_open) return;
        message_count++;
        received.push(message);
        my_dom.dispatch_window('message', { data: message });
    };
    const { DataBrowserPanel } = await import(
        '../../../../client/src/data-browser/browser-panel'
    );
    const no_store: any = { get: () => undefined, set: async () => undefined };
    let on_dispose: () => void = () => undefined;
    const my_panel = new DataBrowserPanel(
        {
            webview: {
                html: '',
                postMessage: (message: any) => {
                    if (is_disposed) posted_after_close.push(message);
                    const my_message = structuredClone(message);
                    if (options.whole_rows && message.type === 'metadata') {
                        delete my_message.tile_columns;
                    }
                    // A real message arrives in a later task.
                    in_flight++;
                    setImmediate(() => {
                        in_flight--;
                        if (options.to_webview) {
                            options.to_webview(my_message, deliver);
                        } else {
                            deliver(my_message);
                        }
                    });
                    return Promise.resolve(true);
                },
                onDidReceiveMessage: (callback: any) => {
                    receive = callback;
                    return { dispose: () => undefined };
                },
            },
            onDidDispose: (callback: () => void) => {
                on_dispose = callback;
                return { dispose: () => undefined };
            },
            reveal: () => undefined,
            dispose: () => undefined,
        } as any,
        {
            version: 1, uuid: 'app', name: 'app', dtapath: options.path,
            N: 0, k: 0, replace: false, subsetted: false,
        },
        options.path, '', no_store, no_store, no_store, no_store,
        { reader_worker_path: options.reader_worker_path }
    );
    (globalThis as any).acquireVsCodeApi = () => ({
        postMessage: (message: any) => {
            message_count++;
            sent.push(message);
            in_flight++;
            setImmediate(() => {
                const my_work = is_open
                    ? receive(structuredClone(message))
                    : Promise.resolve();
                void my_work.finally(() => {
                    message_count++;
                    in_flight--;
                });
            });
        },
    });

    Object.assign(the_grid, {
        props: null,
        scroll: { x_px: 0, row: 0 },
        size: { width_px: 1200, rows: 30 },
        region: null,
        damage: [],
    });
    const my_container = my_dom.create_root_element();
    const my_root = createRoot(my_container as unknown as Element);
    my_root.render(createElement(App));

    /**
     * Turns of the event loop, not time: on a busy machine one render
     * can take longer than any wait worth having.
     */
    const settle = async (): Promise<void> => {
        const QUIET_TURNS = 6;
        let my_quiet = 0;
        let my_seen = message_count;
        while (my_quiet < QUIET_TURNS) {
            await sleep(1);
            await new Promise(resolve => setImmediate(resolve));
            const is_quiet = in_flight === 0
                && the_waits.size === 0
                && message_count === my_seen;
            my_seen = message_count;
            my_quiet = is_quiet ? my_quiet + 1 : 0;
        }
    };
    const react_props = (element: FakeElement): any => {
        const my_key = Object.keys(element)
            .find(my_name => my_name.startsWith('__reactProps$'));
        return my_key ? (element as any)[my_key] : {};
    };
    const text_of = (cell: any): string => cell.kind === GridCellKind.Text
        ? cell.displayData + (cell.themeOverride ? ' [missing]' : '')
        : `<${cell.kind}>`;

    /**
     * Select, and wait until the app has rendered it: a copy before that
     * takes the selection there was, however long the machine needs.
     */
    const change_selection = async (selection: any): Promise<void> => {
        the_grid.props?.onGridSelectionChange(selection);
        await wait_until(
            () => the_grid.props?.gridSelection === selection,
            'the grid to show its selection',
            20_000
        );
    };

    const my_harness: AppHarness = {
        sent,
        received,
        posted_after_close,
        damage: the_grid.damage,
        panel: my_panel,
        async scroll_to({ row, x_px }) {
            the_grid.scroll = {
                row: row ?? the_grid.scroll.row,
                x_px: x_px ?? the_grid.scroll.x_px,
            };
            report_region();
            await sleep(0);
        },
        async resize({ width_px, rows }) {
            the_grid.size = {
                width_px: width_px ?? the_grid.size.width_px,
                rows: rows ?? the_grid.size.rows,
            };
            report_region();
            await sleep(0);
        },
        async resize_column(name, width_px) {
            const my_props = the_grid.props;
            const my_index = my_props?.columns.findIndex(
                my_column => my_column.title === name) ?? -1;
            if (!my_props || my_index < 0) throw new Error(`no ${name}`);
            flushSync(() => my_props.onColumnResizeEnd(
                my_props.columns[my_index], width_px, my_index, width_px
            ));
            await sleep(0);
        },
        async click(text) {
            // The Columns button ends in the number hidden; a variable's
            // name is followed by its label.
            const label_of = (element: FakeElement): string =>
                element.tagName === 'BUTTON'
                    ? element.textContent.replace(/\d+$/, '')
                    : element.textContent.split(' ')[0];
            const find = (): FakeElement | undefined =>
                my_dom.elements(my_container).find(my_el =>
                    typeof react_props(my_el).onClick === 'function'
                    && label_of(my_el) === text);
            // A popover opened by the last click may not be rendered yet.
            await wait_until(
                () => find() !== undefined, `${text} to click`, 20_000
            );
            // As in a browser, where React renders what a click changed
            // before the next one: a handler uses the last render's state.
            flushSync(() => react_props(find()!).onClick({
                preventDefault: () => undefined,
                stopPropagation: () => undefined,
            }));
            await sleep(2);
        },
        async select(rect) {
            await change_selection({
                columns: CompactSelection.empty(),
                rows: CompactSelection.empty(),
                current: {
                    cell: [rect.x, rect.y], range: rect, rangeStack: [],
                },
            });
        },
        async select_rows(first, count) {
            await change_selection({
                columns: CompactSelection.empty(),
                rows: CompactSelection.fromSingleSelection(
                    [first, first + count]
                ),
            });
        },
        async press(code) {
            my_dom.dispatch_document('keydown', {
                code, shiftKey: true, altKey: true, target: null,
                preventDefault: () => undefined,
            });
            await sleep(2);
        },
        async copy() {
            const my_props = the_grid.props;
            if (!my_props) throw new Error('no grid');
            options.clipboard.length = 0;
            let is_taken = false;
            my_dom.dispatch_window('copy', {
                preventDefault: () => { is_taken = true; },
                stopImmediatePropagation: () => { is_taken = true; },
            });
            if (is_taken) {
                await settle();
                const my_failure = sent.findLast(my_m =>
                    my_m.type === 'copyFailed' || my_m.type === 'copyText');
                return my_failure?.type === 'copyFailed'
                    ? `failed: ${my_failure.message}`
                    : options.clipboard[0] ?? '';
            }
            // Glide copies by itself, from the cells it is given.
            const my_range = my_props.gridSelection.current?.range;
            const the_cells = my_range
                ? my_props.getCellsForSelection(my_range)
                : [...my_props.gridSelection.rows].flatMap(my_row =>
                    my_props.getCellsForSelection({
                        x: 0, y: my_row, height: 1,
                        width: my_props.columns.length,
                    }));
            return getCopyBufferContents(
                the_cells, my_props.columns.map((_, i) => i)
            ).textPlain;
        },
        async host(message) {
            await receive(message);
            await sleep(0);
        },
        settle,
        screen() {
            const my_props = the_grid.props;
            const my_region = the_grid.region;
            const the_cells: string[][] = [];
            if (my_props && my_region) {
                const my_last_row = Math.min(
                    my_region.y + my_region.height, my_props.rows
                );
                const my_last_col = Math.min(
                    my_region.x + my_region.width, my_props.columns.length
                );
                for (let r = my_region.y; r < my_last_row; r++) {
                    const the_row: string[] = [];
                    for (
                        let c = Math.max(0, my_region.x); c < my_last_col; c++
                    ) {
                        the_row.push(text_of(my_props.getCellContent([c, r])));
                    }
                    the_cells.push(the_row);
                }
            }
            return {
                region: my_region,
                rows: my_props?.rows ?? 0,
                cells: the_cells,
                widths: Object.fromEntries((my_props?.columns ?? []).map(
                    my_column => [my_column.title, my_column.width]
                )),
            };
        },
        async close() {
            // At once, with whatever the host is reading still unread.
            is_open = false;
            on_dispose();
            my_panel.dispose();
            is_disposed = true;
            my_root.unmount();
            await sleep(50);
            globalThis.setTimeout = real_set_timeout;
            globalThis.clearTimeout = real_clear_timeout;
            delete (globalThis as any).acquireVsCodeApi;
            my_dom.uninstall();
        },
    };
    await my_harness.settle();
    return my_harness;
}
