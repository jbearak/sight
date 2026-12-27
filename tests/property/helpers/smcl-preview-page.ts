/**
 * Runs the script the SMCL preview ships against a small page model.
 *
 * There is no DOM library in the repo, and jsdom-like libraries do no
 * layout anyway. The model parses the HTML the renderer really emits
 * and lays it out just well enough to put line elements where a browser
 * does, including the cases where they are not in document order: table
 * cells side by side, a late table header drawn above earlier rows, and
 * taller fonts that rise above their neighbours on one line.
 */

import {
    smcl_to_html,
    type SmclToHtmlOptions,
} from '../../../client/src/smcl-preview/smcl-to-html';
import { build_webview_html } from '../../../client/src/smcl-preview/webview-html';

const LINE_HEIGHT_PX = 18;
const BLOCK_MARGIN_PX = 5;
const CELL_PADDING_PX = 2;

const VOID_TAGS = new Set(['br', 'hr']);
const BLOCK_TAGS = new Set([
    'div', 'h1', 'h2', 'h3', 'h4', 'header', 'hr', 'nav', 'p', 'pre',
    'table',
]);
const CELL_TAGS = new Set(['td', 'th']);
const TABLE_PART_TAGS = new Set(['table', 'tbody', 'thead', 'tr']);
const TALL_FONT_TAGS = new Set(['strong', 'code']);

export interface PageElement {
    tag: string;
    line: number | null;
    parent: PageElement | null;
    children: (PageElement | string)[];
    /** Distance from the top of the document, set by layout. */
    top_px: number;
}

export interface PageOptions {
    columns?: number;
    viewport_px?: number;
    /** How far bold and code text rises above plain text on its line. */
    tall_font_px?: number;
    render_options?: SmclToHtmlOptions;
}

function create_element(
    tag: string,
    line: number | null,
    parent: PageElement | null
): PageElement {
    return { tag, line, parent, children: [], top_px: 0 };
}

/** Builds the tree a browser would, for the tags the renderer emits. */
function parse_html(html: string): PageElement {
    const root = create_element('body', null, null);
    // Open elements, innermost last.
    const the_open: PageElement[] = [root];
    const innermost = () => the_open[the_open.length - 1];

    // Closes elements down to the nearest match, unless a boundary tag
    // is in the way. Returns false if there was nothing to close.
    const close_to = (
        tags: ReadonlySet<string>,
        boundaries: ReadonlySet<string>,
        keep_match: boolean
    ): boolean => {
        for (let i = the_open.length - 1; i > 0; i--) {
            if (tags.has(the_open[i].tag)) {
                the_open.length = keep_match ? i + 1 : i;
                return true;
            }
            if (boundaries.has(the_open[i].tag)) return false;
        }
        return false;
    };
    const NONE = new Set<string>();
    const CELL_BOUNDARIES = new Set(['td', 'th', 'table']);

    const append = (child: PageElement | string) => {
        const my_parent = innermost();
        const is_part = typeof child !== 'string'
            && (TABLE_PART_TAGS.has(child.tag) || CELL_TAGS.has(child.tag))
            && child.tag !== 'table';
        if (TABLE_PART_TAGS.has(my_parent.tag) && !is_part) {
            // Content that is in a table but not in a cell moves in
            // front of the table ("foster parenting").
            let i = the_open.length - 1;
            while (the_open[i].tag !== 'table') i--;
            const my_table = the_open[i];
            const my_target = my_table.parent!;
            my_target.children.splice(
                my_target.children.indexOf(my_table), 0, child
            );
            if (typeof child !== 'string') child.parent = my_target;
            return;
        }
        my_parent.children.push(child);
        if (typeof child !== 'string') child.parent = my_parent;
    };

    for (const my_match of html.matchAll(/<(\/?)(\w+)([^>]*)>|[^<]+/g)) {
        const [my_text, my_slash, my_tag, my_attributes] = my_match;
        if (my_tag === undefined) {
            append(my_text.replace(/&#?\w+;/g, '?'));
            continue;
        }
        if (my_slash) {
            close_to(
                new Set([my_tag]),
                TABLE_PART_TAGS.has(my_tag) || CELL_TAGS.has(my_tag)
                    ? NONE : CELL_BOUNDARIES,
                false
            );
            continue;
        }
        if (my_tag === 'thead' || my_tag === 'tbody') {
            if (!close_to(new Set(['table']), NONE, true)) continue;
        } else if (my_tag === 'tr') {
            const the_sections = new Set(['table', 'tbody', 'thead']);
            if (!close_to(the_sections, NONE, true)) continue;
        } else if (CELL_TAGS.has(my_tag)) {
            if (!close_to(new Set(['tr']), new Set(['table']), true)) {
                continue;
            }
        } else if (BLOCK_TAGS.has(my_tag)) {
            close_to(new Set(['p']), CELL_BOUNDARIES, false);
        }
        const my_line = my_attributes.match(/data-line="(\d+)"/);
        const my_element = create_element(
            my_tag, my_line ? Number(my_line[1]) : null, null
        );
        append(my_element);
        if (!VOID_TAGS.has(my_tag)) the_open.push(my_element);
    }
    return root;
}

/** Sets `top_px` on every element and returns the document height. */
function lay_out(
    root: PageElement,
    columns: number,
    tall_font_px: number
): number {
    let y_px = 0;
    let column = 0;

    const end_line = () => {
        if (column > 0) y_px += LINE_HEIGHT_PX;
        column = 0;
    };

    const place_text = (text: string, width: number, in_cell: boolean) => {
        for (const my_char of text) {
            if (my_char === '\n' && !in_cell) {
                y_px += LINE_HEIGHT_PX;
                column = 0;
                continue;
            }
            // Cells collapse whitespace; none is left at a line start.
            if (in_cell && column === 0 && /\s/.test(my_char)) continue;
            if (column >= width) end_line();
            column++;
        }
    };

    const place_table = (table: PageElement, width: number) => {
        // The first header group is drawn first, wherever it stands.
        const is_element = (
            my_child: PageElement | string
        ): my_child is PageElement => typeof my_child !== 'string';
        const the_parts = table.children.filter(is_element);
        const my_header = the_parts.find(part => part.tag === 'thead');
        const the_ordered = my_header
            ? [my_header, ...the_parts.filter(part => part !== my_header)]
            : the_parts;
        for (const my_part of the_ordered) {
            my_part.top_px = y_px;
            const the_rows = my_part.tag === 'tr'
                ? [my_part] : my_part.children.filter(is_element);
            for (const my_row of the_rows) {
                const row_top_px = y_px;
                let row_bottom_px = y_px + 2 * CELL_PADDING_PX;
                my_row.top_px = row_top_px;
                my_row.children.filter(is_element).forEach((cell, i) => {
                    y_px = row_top_px + CELL_PADDING_PX;
                    column = 0;
                    cell.top_px = row_top_px;
                    const share = i === 0 ? 0.3 : 0.7;
                    place_children(
                        cell, Math.max(1, Math.floor(width * share)),
                        true, 0
                    );
                    end_line();
                    row_bottom_px = Math.max(
                        row_bottom_px, y_px + CELL_PADDING_PX
                    );
                });
                y_px = row_bottom_px;
                column = 0;
            }
        }
    };

    const place_children = (
        parent: PageElement,
        width: number,
        in_cell: boolean,
        rise_px: number
    ) => {
        for (const my_child of parent.children) {
            if (typeof my_child === 'string') {
                place_text(my_child, width, in_cell);
            } else if (my_child.tag === 'br') {
                y_px += LINE_HEIGHT_PX;
                column = 0;
            } else if (BLOCK_TAGS.has(my_child.tag)) {
                end_line();
                y_px += BLOCK_MARGIN_PX;
                my_child.top_px = y_px;
                if (my_child.tag === 'table') {
                    place_table(my_child, width);
                } else {
                    place_children(my_child, width, in_cell, rise_px);
                }
                end_line();
                y_px += BLOCK_MARGIN_PX;
            } else {
                const my_rise_px = TALL_FONT_TAGS.has(my_child.tag)
                    ? tall_font_px : rise_px;
                my_child.top_px = y_px - my_rise_px;
                place_children(my_child, width, in_cell, my_rise_px);
            }
        }
    };

    place_children(root, columns, false, 0);
    end_line();
    return y_px;
}

function is_in_cell(element: PageElement): boolean {
    for (let my_up = element.parent; my_up; my_up = my_up.parent) {
        if (CELL_TAGS.has(my_up.tag)) return true;
    }
    return false;
}

/** One rendered preview document with the shipped script running in it. */
export class PreviewPage {
    /** Elements with a data-line, in document order. */
    readonly elements: PageElement[] = [];
    /** Every message the page posted to the extension. */
    readonly posted: { type: string; line?: number }[] = [];
    height_px = 0;
    scroll_y_px = 0;
    viewport_px: number;
    /** Element reads the script has made so far, by kind. */
    position_reads = 0;
    cell_checks = 0;
    line_reads = 0;

    private root: PageElement;
    private tall_font_px: number;
    private listeners = new Map<string, (event: unknown) => void>();
    private the_frames: (() => void)[] = [];
    private the_timers: (() => void)[] = [];

    constructor(smcl: string, options: PageOptions = {}) {
        const my_document = build_webview_html(
            smcl_to_html(smcl, options.render_options), 'nonce', 'log'
        );
        const my_body = my_document.match(/<body>([\s\S]*?)<script/)![1];
        this.root = parse_html(my_body);
        this.tall_font_px = options.tall_font_px ?? 0;
        this.viewport_px = options.viewport_px ?? 600;
        this.resize(options.columns ?? 80);
        const visit = (element: PageElement) => {
            if (element.line !== null) this.elements.push(element);
            for (const my_child of element.children) {
                if (typeof my_child !== 'string') visit(my_child);
            }
        };
        visit(this.root);
        this.run_script(
            my_document.match(/<script nonce="nonce">([\s\S]*)<\/script>/)![1]
        );
    }

    /** Lays the page out again, as dragging the panel's edge does. */
    resize(columns: number, viewport_px = this.viewport_px): void {
        this.viewport_px = viewport_px;
        this.height_px = lay_out(this.root, columns, this.tall_font_px);
    }

    /** Position of an element relative to the top of the viewport. */
    top_of(element: PageElement): number {
        return element.top_px - this.scroll_y_px;
    }

    /** Scrolls and runs the frame; returns the line sent to the editor. */
    scroll_to(y_px: number): number | null {
        this.start_scroll(y_px);
        const posted_before = this.posted.length;
        this.run_frame();
        return this.posted.length === posted_before
            ? null : this.posted[this.posted.length - 1].line!;
    }

    /** Fires the scroll event but leaves the frame pending. */
    start_scroll(y_px: number): void {
        this.scroll_y_px = y_px;
        this.listeners.get('scroll')!({});
    }

    run_frame(): void {
        for (const my_callback of this.the_frames.splice(0)) my_callback();
    }

    /** Sends the editor's top line; returns the resulting position. */
    sync_to_line(line: number): number {
        this.listeners.get('message')!({
            data: { type: 'scrollToLine', line },
        });
        // Let the page accept scroll events again.
        for (const my_timer of this.the_timers.splice(0)) my_timer();
        return this.scroll_y_px;
    }

    private run_script(script: string): void {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        const page = this;
        const the_nodes = new Map(this.elements.map(element => [element, {
            getBoundingClientRect: () => {
                page.position_reads++;
                return { top: page.top_of(element) };
            },
            closest: (selector: string) => {
                if (selector !== 'td, th') {
                    throw new Error(`Unmodelled selector: ${selector}`);
                }
                page.cell_checks++;
                return is_in_cell(element) ? {} : null;
            },
            getAttribute: () => {
                page.line_reads++;
                return String(element.line);
            },
        }]));
        const my_document = {
            readyState: 'complete',
            addEventListener: () => {},
            getElementById: () => null,
            querySelectorAll: (selector: string) => {
                if (selector === '[data-line]') {
                    return [...the_nodes.values()];
                }
                throw new Error(`Unmodelled selector: ${selector}`);
            },
        };
        const my_window = {
            addEventListener: (
                type: string, listener: (event: unknown) => void
            ) => this.listeners.set(type, listener),
            get innerHeight() { return page.viewport_px; },
            get scrollY() { return page.scroll_y_px; },
            scrollTo: (_x: number, y_px: number) => {
                page.scroll_y_px = y_px;
            },
        };
        new Function(
            'window', 'document', 'acquireVsCodeApi',
            'requestAnimationFrame', 'setTimeout', 'clearTimeout', script
        )(
            my_window,
            my_document,
            () => ({
                postMessage: (message: { type: string; line?: number }) =>
                    this.posted.push(message),
            }),
            (callback: () => void) => this.the_frames.push(callback),
            (callback: () => void) => this.the_timers.push(callback),
            () => { this.the_timers.length = 0; }
        );
    }
}

// ---------------------------------------------------------------------------
// Reference answers: the full scans the preview used before it searched.
// ---------------------------------------------------------------------------

export function full_scan_top_line(page: PreviewPage): number | null {
    let best_line: number | null = null;
    let best_distance_px = Infinity;
    for (const my_element of page.elements) {
        const top_px = page.top_of(my_element);
        if (Math.abs(top_px) < best_distance_px) {
            best_distance_px = Math.abs(top_px);
            best_line = my_element.line;
        }
        if (top_px > page.viewport_px) break;
    }
    return best_line;
}

export function full_scan_line_position(
    page: PreviewPage,
    target_line: number
): number {
    let best_element: PageElement | null = null;
    let best_line = -1;
    for (const my_element of page.elements) {
        const my_line = my_element.line!;
        if (my_line <= target_line && my_line > best_line) {
            best_line = my_line;
            best_element = my_element;
        }
        if (my_line > target_line) break;
    }
    return best_element ? best_element.top_px : 0;
}
