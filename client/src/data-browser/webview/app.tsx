import {
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactElement,
} from 'react';
import {
    DataEditor,
    type CellArray,
    type DataEditorRef,
    type DrawHeaderCallback,
    type GetCellsThunk,
    GridCellKind,
    getCopyBufferContents,
    type GridCell,
    type GridSelection,
    type GridMouseEventArgs,
    type Item,
    type Rectangle,
    type Theme,
} from '@glideapps/glide-data-grid';
import '@glideapps/glide-data-grid/dist/index.css';
import './styles.css';
import {
    build_grid_columns,
    clamp_column_width,
    collect_sampled_value_width_hints,
    type BrowserGridColumn,
    describe_browser_row_count,
    describe_restore_message,
    describe_subset,
    get_cell_display_value,
    get_variable_header_tooltip,
    merge_persisted_and_default_widths,
    width_of,
} from './grid-model.js';
import {
    build_visible_column_map,
    build_visible_grid_columns,
    hide_all_columns,
    show_all_columns,
    toggle_column_hidden,
} from './column-visibility-model.js';
import {
    create_empty_grid_selection,
    create_single_column_selection,
} from './selection-model.js';
import { use_row_loader } from './use-row-loader.js';
import {
    create_copy_handler,
    type CopyGrid,
    type CopySelection,
    type GetCopyCells,
} from './copy-selection.js';
import { use_toolbar_wrap } from './use-toolbar-wrap.js';
import { ColumnContextMenu } from './column-context-menu.js';
import { ColumnVisibilityPopover } from './column-visibility-popover.js';
import { ToolbarSortStrip } from './sort-strip.js';
import { ToolbarFilterStrip } from './filter-strip.js';
import { FilterPopover } from './filter-popover.js';
import { col_kind } from './filter-column-kind.js';
import {
    active_direction,
    apply_sort_pick,
    sort_priority_map,
} from './sort-actions.js';
import { visible_cell_damage } from './visible-cell-damage.js';
import {
    size_unmeasured_columns,
    tiles_on_screen,
    width_hints_from_lengths,
} from './column-tiles.js';
import type { CellValue, FilterEntry, SortKey } from '../types.js';

const HEADER_HEIGHT_PX = 40;
// How long a sort/filter runs before its progress line offers Cancel.
const COMPUTE_CANCEL_DELAY_MS = 500;
/** Most cells one request for a copy's unloaded rows asks for. */
const COPY_FETCH_CELLS = 50_000;

/** Rows read for a copy, by row shown; cells indexed by variable. */
type CopyRows = ReadonlyMap<number, CellValue[]>;

function is_editable_target(el: EventTarget | null): boolean {
    const my_el = el as HTMLElement | null;
    if (!my_el) return false;
    const my_tag = my_el.tagName;
    return (
        my_tag === 'INPUT'
        || my_tag === 'TEXTAREA'
        || my_tag === 'SELECT'
        || my_el.isContentEditable === true
    );
}

function read_css_var(style: CSSStyleDeclaration, name: string): string {
    return style.getPropertyValue(name).trim();
}

function read_css_var_or(
    style: CSSStyleDeclaration,
    name: string,
    fallback: string
): string {
    return read_css_var(style, name) || fallback;
}

function build_grid_theme(
    style: CSSStyleDeclaration
): Partial<Theme> {
    const fg = read_css_var_or(
        style,
        '--vscode-foreground',
        '#cccccc'
    );
    const editor_fg = read_css_var_or(
        style,
        '--vscode-editor-foreground',
        fg
    );
    const editor_bg = read_css_var_or(
        style,
        '--vscode-editor-background',
        '#1e1e1e'
    );
    const header_bg = read_css_var_or(
        style,
        '--vscode-editorGroupHeader-tabsBackground',
        editor_bg
    );
    const border = read_css_var_or(
        style,
        '--vscode-panel-border',
        'rgba(128,128,128,0.35)'
    );
    const selection_bg = read_css_var_or(
        style,
        '--vscode-list-activeSelectionBackground',
        '#094771'
    );
    const selection_fg = read_css_var_or(
        style,
        '--vscode-list-activeSelectionForeground',
        '#ffffff'
    );
    const hover_bg = read_css_var_or(
        style,
        '--vscode-list-hoverBackground',
        'rgba(128,128,128,0.1)'
    );
    const focus_border = read_css_var_or(
        style,
        '--vscode-focusBorder',
        '#007fd4'
    );
    const font_family = read_css_var_or(
        style,
        '--vscode-editor-font-family',
        'monospace'
    );
    const link_color = read_css_var_or(
        style,
        '--vscode-textLink-foreground',
        focus_border
    );

    return {
        bgCell: editor_bg,
        bgCellMedium: editor_bg,
        bgHeader: header_bg,
        bgHeaderHasFocus: selection_bg,
        bgHeaderHovered: hover_bg,
        textDark: editor_fg,
        textMedium: fg,
        textLight: fg,
        textHeader: fg,
        textHeaderSelected: selection_fg,
        textBubble: editor_fg,
        bgBubble: header_bg,
        bgBubbleSelected: editor_bg,
        bgSearchResult: read_css_var_or(
            style,
            '--vscode-editor-findMatchHighlightBackground',
            '#ea5c0055'
        ),
        borderColor: border,
        horizontalBorderColor: border,
        headerBottomBorderColor: border,
        accentColor: focus_border,
        accentFg: selection_fg,
        accentLight: selection_bg,
        linkColor: link_color,
        fontFamily: font_family,
    };
}

type VscodeGridTheme = {
    grid: Partial<Theme>;
    missing_fg: Partial<Theme>;
    missing_bg: Partial<Theme>;
};

function build_missing_themes(
    style: CSSStyleDeclaration
): { fg: Partial<Theme>; bg: Partial<Theme> } {
    // Foreground: use a muted red that echoes Stata's display
    // of missing values.  Fall back to the theme's error
    // foreground, which is red-ish on virtually every theme.
    const text_color = read_css_var_or(
        style,
        '--vscode-editorError-foreground',
        '#f14c4c'
    );

    // Background: diff-editor "removed" tint — a subtle
    // "something is absent" cue.
    const bg_tint = read_css_var_or(
        style,
        '--vscode-diffEditor-removedTextBackground',
        'rgba(255, 0, 0, 0.06)'
    );

    return {
        fg: { textDark: text_color },
        bg: { bgCell: bg_tint },
    };
}

function use_vscode_theme(): VscodeGridTheme {
    const [revision, set_revision] = useState(0);

    useEffect(() => {
        const my_observer = new MutationObserver(() => {
            set_revision(r => r + 1);
        });
        my_observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['style', 'class'],
        });
        my_observer.observe(document.body, {
            attributes: true,
            attributeFilter: ['style', 'class',
                'data-vscode-theme-kind',
                'data-vscode-theme-name'],
        });
        return () => my_observer.disconnect();
    }, []);

    return useMemo(
        () => {
            const my_style =
                getComputedStyle(document.documentElement);
            const my_missing = build_missing_themes(my_style);
            return {
                grid: build_grid_theme(my_style),
                missing_fg: my_missing.fg,
                missing_bg: my_missing.bg,
            };
        },
        [revision]
    );
}

type HeaderTooltipState = {
    text: string;
    left_px: number;
    top_px: number;
};

type ContextMenuState = {
    variable_name: string;
    left_px: number;
    top_px: number;
};

type FilterEditorState = {
    col_index: number;
    // The existing entry being edited, or null when adding a new filter.
    entry: FilterEntry | null;
    left_px: number;
    top_px: number;
};

export function App(): ReactElement {
    const { grid: vscode_theme, missing_fg, missing_bg } =
        use_vscode_theme();
    const {
        metadata,
        ensure_rows,
        get_cell,
        pages,
        tile_grid,
        text_lengths,
        vscode_api,
        sort,
        sort_pending,
        filter,
        filter_pending,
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
    } = use_row_loader();
    const [show_labels, set_show_labels] = useState(true);
    const [show_formats, set_show_formats] = useState(true);
    const [first_visible_row, set_first_visible_row] = useState(0);
    const [visible_row_count, set_visible_row_count] = useState(0);
    // Holds no width for a column until it is known: resizing one column
    // saves them all, and a saved width is never measured again.
    const [column_widths_by_name, set_column_widths_by_name] =
        useState<Record<string, number>>({});
    const [user_resized_columns, set_user_resized_columns] =
        useState<Set<string>>(new Set());
    const column_widths_ref = useRef<Record<string, number>>({});
    const persist_resize_timeout_ref = useRef<number | null>(null);
    const [header_tooltip, set_header_tooltip] =
        useState<HeaderTooltipState | null>(null);
    const [grid_selection, set_grid_selection] =
        useState<GridSelection>(
            create_empty_grid_selection
        );
    const [hidden_columns, set_hidden_columns] =
        useState<Set<string>>(new Set());
    const [columns_popover_open, set_columns_popover_open] =
        useState(false);
    const [context_menu, set_context_menu] =
        useState<ContextMenuState | null>(null);
    const [filter_editor, set_filter_editor] =
        useState<FilterEditorState | null>(null);
    // Grid columns on screen, for a file read in column tiles.
    const visible_columns_ref = useRef<{ first: number; count: number }>({
        first: 0,
        count: 0,
    });
    const data_editor_ref = useRef<DataEditorRef>(null);
    const grid_shell_ref = useRef<HTMLDivElement>(null);
    const copy_state_ref = useRef<{
        selection: CopySelection;
        grid: CopyGrid<CopyRows>;
    } | null>(null);
    const toolbar_ref = useRef<HTMLDivElement>(null);
    const row_count_ref = useRef<HTMLSpanElement>(null);
    const toolbar_chips_ref = useRef<HTMLDivElement>(null);
    const toolbar_actions_ref = useRef<HTMLDivElement>(null);
    const last_mouse_ref = useRef<{
        x: number;
        y: number;
    }>({ x: 0, y: 0 });
    // Viewport-relative mouse coords (the filter popover renders
    // position: fixed, so it anchors in viewport space, not grid-shell
    // space like the context menu/tooltip).
    const viewport_mouse_ref = useRef<{ x: number; y: number }>({
        x: 0,
        y: 0,
    });

    // A copy Glide can't make at once (a long strL, rows not loaded,
    // too many cells; see copy-selection.ts). This listener runs
    // first, in the capture phase, and has the host put the text on
    // the clipboard; the most recent copy wins.
    useEffect(() => {
        const on_copy = create_copy_handler<CopyRows>({
            get_state: () => copy_state_ref.current,
            is_grid_focused: () => {
                const my_active = document.activeElement;
                return my_active instanceof Element
                    && grid_shell_ref.current?.contains(my_active) === true
                    && my_active.closest(
                        '.dvn-scroller, [data-testid="data-grid-canvas"]'
                    ) !== null;
            },
            post: my_message => vscode_api.postMessage(my_message),
        });
        window.addEventListener('copy', on_copy, true);
        return () => window.removeEventListener('copy', on_copy, true);
    }, [vscode_api]);

    useEffect(() => {
        const update_viewport_mouse = (e: MouseEvent) => {
            viewport_mouse_ref.current = { x: e.clientX, y: e.clientY };
        };
        document.addEventListener('mousemove', update_viewport_mouse, true);
        document.addEventListener(
            'contextmenu',
            update_viewport_mouse,
            true
        );
        return () => {
            document.removeEventListener(
                'mousemove',
                update_viewport_mouse,
                true
            );
            document.removeEventListener(
                'contextmenu',
                update_viewport_mouse,
                true
            );
        };
    }, []);

    useEffect(() => {
        const my_el = grid_shell_ref.current;
        if (!my_el) {
            return;
        }

        const update_mouse = (e: MouseEvent) => {
            const my_rect =
                my_el.getBoundingClientRect();
            last_mouse_ref.current = {
                x: e.clientX - my_rect.left,
                y: e.clientY - my_rect.top,
            };
        };

        my_el.addEventListener(
            'mousemove',
            update_mouse,
            true
        );
        my_el.addEventListener(
            'contextmenu',
            update_mouse,
            true
        );
        return () => {
            my_el.removeEventListener(
                'mousemove',
                update_mouse,
                true
            );
            my_el.removeEventListener(
                'contextmenu',
                update_mouse,
                true
            );
        };
    }, []);

    useEffect(() => {
        column_widths_ref.current = column_widths_by_name;
    }, [column_widths_by_name]);

    useEffect(() => {
        return () => {
            if (persist_resize_timeout_ref.current !== null) {
                if (metadata) {
                    persist_column_widths(
                        column_widths_ref.current
                    );
                }
                window.clearTimeout(
                    persist_resize_timeout_ref.current
                );
            }
        };
    }, [metadata, vscode_api]);

    // Pages of a file read in column tiles lack most columns' cells, so
    // the host measures those for their default widths.
    const measured_width_hints = useMemo(
        () => metadata && tile_grid
            ? width_hints_from_lengths(
                metadata,
                text_lengths,
                show_labels,
                show_formats
            )
            : null,
        [metadata, tile_grid, text_lengths, show_labels, show_formats]
    );

    const sampled_width_hints = useMemo(
        () => metadata && tile_grid && measured_width_hints
            ? size_unmeasured_columns(
                measured_width_hints,
                text_lengths,
                metadata,
                tile_grid,
                pages,
                show_labels,
                show_formats
            )
            : collect_sampled_value_width_hints(
                metadata,
                pages,
                show_labels,
                show_formats
            ),
        [
            metadata,
            tile_grid,
            measured_width_hints,
            text_lengths,
            pages,
            show_labels,
            show_formats,
        ]
    );

    useEffect(() => {
        if (!metadata) {
            set_column_widths_by_name({});
            set_user_resized_columns(new Set());
            set_grid_selection(
                create_empty_grid_selection()
            );
            set_hidden_columns(new Set());
            return;
        }

        const my_stored_widths =
            metadata.stored_column_widths ?? {};
        set_column_widths_by_name(
            merge_persisted_and_default_widths(
                metadata,
                my_stored_widths,
                sampled_width_hints
            )
        );
        set_user_resized_columns(
            new Set(Object.keys(my_stored_widths))
        );
        set_grid_selection(
            create_empty_grid_selection()
        );
        set_hidden_columns(
            new Set(
                metadata.stored_hidden_columns ?? []
            )
        );
    }, [metadata?.dataset_key]);

    useEffect(() => {
        if (!metadata) {
            return;
        }

        set_column_widths_by_name(my_previous => {
            const my_next: Record<string, number> = {};
            const my_stored_widths =
                metadata.stored_column_widths ?? {};

            for (const my_variable of metadata.variables) {
                const my_name = my_variable.name;
                const my_stored_width = width_of(my_stored_widths, my_name);
                const my_kept_width = width_of(my_previous, my_name)
                    ?? my_stored_width;
                // With another file in the panel, the resized columns are
                // the last file's until the next render.
                if (
                    my_kept_width !== undefined
                    && (
                        user_resized_columns.has(my_name)
                        || my_stored_width !== undefined
                    )
                ) {
                    my_next[my_name] = clamp_column_width(my_kept_width);
                    continue;
                }

                // Until a column's width is known it keeps the one it has,
                // so that a sort or filter doesn't shrink it.
                const my_width = width_of(sampled_width_hints, my_name)
                    ?? my_kept_width;
                if (my_width !== undefined) {
                    my_next[my_name] = clamp_column_width(my_width);
                }
            }

            return my_next;
        });
    }, [
        metadata,
        sampled_width_hints,
        user_resized_columns,
    ]);

    // Clear selection when hidden columns change
    useEffect(() => {
        set_grid_selection(
            create_empty_grid_selection()
        );
        set_context_menu(null);
    }, [hidden_columns]);

    // Co-derive visible column map and grid columns
    const { visible_col_map, the_columns } = useMemo(
        () => {
            const my_all_columns = build_grid_columns(
                metadata,
                column_widths_by_name
            );
            const my_map = build_visible_column_map(
                metadata?.variables ?? [],
                hidden_columns
            );
            return {
                visible_col_map: my_map,
                the_columns: build_visible_grid_columns(
                    my_all_columns,
                    my_map
                ),
            };
        },
        [metadata, column_widths_by_name, hidden_columns]
    );

    // Hiding or showing columns can put others on screen without the
    // grid reporting a new visible region.
    useEffect(() => {
        if (!tile_grid) return;
        const { first, count } = visible_columns_ref.current;
        show_tiles(tiles_on_screen(tile_grid, visible_col_map, first, count));
    }, [tile_grid, visible_col_map, show_tiles]);

    const column_names = useMemo(
        () => metadata?.variables.map(my_v => my_v.name) ?? [],
        [metadata]
    );

    useEffect(() => {
        const { first, count } = visible_columns_ref.current;
        const my_damage = visible_cell_damage({
            // All columns, or those on screen of a file with thousands.
            ...(tile_grid
                ? {
                    first_column: first,
                    column_count: Math.min(count, the_columns.length - first),
                }
                : { column_count: the_columns.length }),
            first_row: first_visible_row,
            row_count: visible_row_count,
            total_rows: nobs_effective ?? metadata?.nobs ?? 0,
        });
        if (my_damage.length === 0) return;
        data_editor_ref.current?.updateCells(my_damage);
    }, [
        pages,
        tile_grid,
        the_columns.length,
        first_visible_row,
        visible_row_count,
        nobs_effective,
        metadata?.nobs,
    ]);

    const sort_info = useMemo(
        () => sort_priority_map(sort.keys),
        [sort.keys]
    );

    const do_apply_sort = (keys: SortKey[]) => {
        apply_sort(keys, show_labels);
    };

    const do_apply_filter = (entries: FilterEntry[]) => {
        apply_filter(entries, show_labels);
    };

    const toggle_filter_enabled = (id: string) => {
        do_apply_filter(
            filter.entries.map(my_entry =>
                my_entry.id === id
                    ? { ...my_entry, enabled: !my_entry.enabled }
                    : my_entry
            )
        );
    };

    const remove_filter_entry = (id: string) => {
        do_apply_filter(
            filter.entries.filter(my_entry => my_entry.id !== id)
        );
    };

    // Open the filter editor for a column, seeding from any existing entry
    // and pre-fetching the histogram for the numeric brush.
    const open_filter_editor = (col_index: number) => {
        if (!metadata) return;
        const my_var = metadata.variables[col_index];
        if (!my_var) return;
        const my_kind = col_kind(my_var);
        if (my_kind === 'numeric' || my_kind === 'labelledNumeric') {
            request_histogram(col_index);
        }
        const my_existing =
            filter.entries.find(
                my_entry => my_entry.col_index === col_index
            ) ?? null;
        set_filter_editor({
            col_index,
            entry: my_existing,
            left_px: viewport_mouse_ref.current.x,
            top_px: viewport_mouse_ref.current.y,
        });
    };

    // One filter per column: applying drops any existing entry for this
    // column (by id when editing, and by col_index for safety), then
    // appends the new one.
    const apply_filter_entry = (entry: FilterEntry) => {
        const the_rest = filter.entries.filter(
            my_entry =>
                my_entry.id !== entry.id
                && my_entry.col_index !== entry.col_index
        );
        do_apply_filter([...the_rest, entry]);
        set_filter_editor(null);
    };

    const clear_filter_on_column = (col_index: number) => {
        do_apply_filter(
            filter.entries.filter(
                my_entry => my_entry.col_index !== col_index
            )
        );
    };

    const has_filter_on_column = (col_index: number): boolean =>
        filter.entries.some(
            my_entry => my_entry.col_index === col_index
        );

    // The "focused" variable index for keyboard sort shortcuts: the
    // focused cell's column if any, else the selected column header,
    // mapped back through the visibility map.
    const focused_var_index = (() => {
        const my_visible =
            grid_selection.current?.cell[0]
            ?? grid_selection.columns.first();
        if (my_visible === undefined) return undefined;
        const my_var_index = visible_col_map[my_visible];
        return my_var_index === undefined ? undefined : my_var_index;
    })();

    const menu_var_index =
        context_menu && metadata
            ? metadata.variables.findIndex(
                my_v => my_v.name === context_menu.variable_name
            )
            : -1;

    // Toggling Labels re-sorts a labelled column WYSIWYG. (The host's
    // sortApplied sets labels_on_when_sorted to the new value, which
    // re-satisfies the guard below, so there is no re-sort loop.)
    useEffect(() => {
        if (sort.keys.length === 0) return;
        if (sort.labels_on_when_sorted === show_labels) return;
        const my_touches_labelled = sort.keys.some(my_key => {
            const my_var = metadata?.variables[my_key.col_index];
            return my_var?.has_value_labels === true;
        });
        if (!my_touches_labelled) return;
        apply_sort(sort.keys, show_labels);
    }, [show_labels, sort, metadata, apply_sort]);

    // Toggling Labels re-filters a labelled column so the stored
    // labels_on_when_filtered stays in sync. Labelled-numeric set matching
    // is code-based, so this is effectively a no-op for Stata data, but the
    // guard is kept faithful (and prevents a re-filter loop: the host's
    // filterApplied sets labels_on_when_filtered to the new value, which
    // re-satisfies the guard).
    useEffect(() => {
        if (filter.entries.length === 0) return;
        if (filter.labels_on_when_filtered === show_labels) return;
        const my_touches_labelled = filter.entries.some(my_entry => {
            const my_var = metadata?.variables[my_entry.col_index];
            return my_var?.has_value_labels === true;
        });
        if (!my_touches_labelled) return;
        apply_filter(filter.entries, show_labels);
    }, [show_labels, filter, metadata, apply_filter]);

    // Keyboard sort shortcuts: Shift+Alt+A/D sort the focused column
    // ascending/descending (replace); Shift+Alt+0 clears all sorts.
    useEffect(() => {
        const handle_keydown = (e: KeyboardEvent) => {
            if (!metadata) return;
            if (
                !e.shiftKey
                || !e.altKey
                || e.metaKey
                || e.ctrlKey
            ) {
                return;
            }
            if (is_editable_target(e.target)) return;

            if (e.code === 'KeyA' || e.code === 'KeyD') {
                if (focused_var_index === undefined) return;
                e.preventDefault();
                const my_direction =
                    e.code === 'KeyA' ? 'asc' : 'desc';
                do_apply_sort(
                    apply_sort_pick(
                        sort.keys,
                        focused_var_index,
                        my_direction,
                        false
                    )
                );
            } else if (e.code === 'Digit0') {
                if (sort.keys.length === 0) return;
                e.preventDefault();
                do_apply_sort([]);
            }
        };
        document.addEventListener('keydown', handle_keydown, true);
        return () => {
            document.removeEventListener(
                'keydown',
                handle_keydown,
                true
            );
        };
    }, [metadata, focused_var_index, sort, show_labels]);

    // Keyboard filter shortcuts: Shift+Alt+F opens the filter editor for
    // the focused column; Shift+Alt+X clears that column's filter;
    // Shift+Alt+9 clears all filters.
    useEffect(() => {
        const handle_keydown = (e: KeyboardEvent) => {
            if (!metadata) return;
            if (
                !e.shiftKey
                || !e.altKey
                || e.metaKey
                || e.ctrlKey
            ) {
                return;
            }
            if (is_editable_target(e.target)) return;

            if (e.code === 'KeyF') {
                if (focused_var_index === undefined) return;
                e.preventDefault();
                open_filter_editor(focused_var_index);
            } else if (e.code === 'KeyX') {
                if (focused_var_index === undefined) return;
                if (!has_filter_on_column(focused_var_index)) return;
                e.preventDefault();
                clear_filter_on_column(focused_var_index);
            } else if (e.code === 'Digit9') {
                if (filter.entries.length === 0) return;
                e.preventDefault();
                do_apply_filter([]);
            }
        };
        document.addEventListener('keydown', handle_keydown, true);
        return () => {
            document.removeEventListener(
                'keydown',
                handle_keydown,
                true
            );
        };
    }, [metadata, focused_var_index, filter, show_labels]);

    const draw_sort_glyph = (
        ctx: CanvasRenderingContext2D,
        rect: { x: number; y: number; width: number; height: number },
        theme: Theme,
        info: { direction: 'asc' | 'desc'; priority: number },
        show_priority: boolean,
        selected: boolean
    ) => {
        const my_color = selected
            ? theme.textHeaderSelected
            : theme.textHeader;
        const my_right = rect.x + rect.width - 8;
        const my_cy = rect.y + rect.height / 2;
        ctx.save();
        ctx.beginPath();
        ctx.rect(rect.x, rect.y, rect.width, rect.height);
        ctx.clip();
        ctx.fillStyle = my_color;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'right';
        ctx.globalAlpha = info.priority === 1 ? 0.85 : 0.55;
        ctx.font = `9px ${theme.fontFamily}`;
        ctx.fillText(
            info.direction === 'asc' ? '▲' : '▼',
            my_right,
            my_cy
        );
        if (show_priority) {
            ctx.font = `bold 9px ${theme.fontFamily}`;
            ctx.fillText(String(info.priority), my_right - 10, my_cy);
        }
        ctx.restore();
    };

    const draw_header: DrawHeaderCallback = ({
        ctx,
        column,
        theme,
        rect,
        isSelected,
        hasSelectedCell,
    }, draw_content) => {
        const my_column = column as BrowserGridColumn;
        const my_variable_label = my_column.variable_label;
        const my_selected = isSelected || hasSelectedCell;
        const my_sort = sort_info.get(Number(my_column.id));

        if (!my_variable_label) {
            draw_content();
        } else {
            const my_text_color = my_selected
                ? theme.textHeaderSelected
                : theme.textHeader;
            const my_left = rect.x + 12;
            const my_title_y = rect.y + 14;
            const my_subtitle_y = rect.y + rect.height - 9;

            ctx.save();
            ctx.beginPath();
            ctx.rect(rect.x, rect.y, rect.width, rect.height);
            ctx.clip();

            ctx.fillStyle = my_text_color;
            ctx.font = `${theme.headerFontStyle} ${theme.fontFamily}`;
            ctx.textBaseline = 'middle';
            ctx.fillText(my_column.title, my_left, my_title_y);

            ctx.fillStyle = my_text_color;
            ctx.globalAlpha = 0.68;
            ctx.font = `400 11px ${theme.fontFamily}`;
            ctx.fillText(my_variable_label, my_left, my_subtitle_y);

            ctx.restore();
        }

        if (my_sort) {
            draw_sort_glyph(
                ctx,
                rect,
                theme,
                my_sort,
                sort.keys.length > 1,
                my_selected
            );
        }
    };

    // Offer Cancel once a sort/filter has been pending for half a second,
    // so a quick one never flashes the link.
    const [show_compute_cancel, set_show_compute_cancel] = useState(false);
    const compute_pending = sort_pending || filter_pending;
    useEffect(() => {
        if (!compute_pending) {
            set_show_compute_cancel(false);
            return;
        }
        const my_timer = setTimeout(
            () => set_show_compute_cancel(true),
            COMPUTE_CANCEL_DELAY_MS
        );
        return () => clearTimeout(my_timer);
    }, [compute_pending]);

    // While saved sort/filter preferences are reapplied, the grid already
    // shows the data in natural order (paint-first), so the banner just
    // explains the in-progress reordering and offers Cancel.
    const restore_message = restore_pending
        ? (restore_cancelling
            ? 'Cancelling…'
            : describe_restore_message(
                restore_pending.sort,
                restore_pending.filter
            ))
        : null;

    // Paint-first: the grid shows natural-order data while a saved
    // sort/filter is reapplied in the background, so show the real row
    // count alongside the restore banner rather than suppressing it.
    const row_count_text = describe_browser_row_count(
        metadata,
        nobs_effective,
        first_visible_row,
        visible_row_count
    );

    const subset_text = describe_subset(metadata);
    // Sort and filter are usually mutually exclusive, but both can be
    // in flight at once; show every pending operation rather than
    // letting one mask the other.
    const the_progress_parts: string[] = [];
    if (sort_pending) the_progress_parts.push('Sorting…');
    if (filter_pending) the_progress_parts.push('Filtering…');
    const sort_filter_progress_text = the_progress_parts.join(' · ');

    // Drop the sort/filter chips onto their own row when they would
    // otherwise crowd the action buttons off the toolbar. `hidden_columns.size`
    // is a dependency because it drives the Columns button's count badge,
    // which changes the action buttons' width.
    const toolbar_chips_wrapped = use_toolbar_wrap(
        {
            toolbar: toolbar_ref,
            lead: row_count_ref,
            chips: toolbar_chips_ref,
            actions: toolbar_actions_ref,
        },
        [sort.keys, filter.entries, row_count_text, hidden_columns.size]
    );

    const clamp_position = (
        left: number,
        top: number,
        el_width: number,
        el_height: number
    ): { left: number; top: number } => {
        const my_shell = grid_shell_ref.current;
        if (!my_shell) {
            return { left, top };
        }
        const my_pw = my_shell.clientWidth;
        const my_ph = my_shell.clientHeight;
        let my_left = left;
        let my_top = top;

        if (my_left + el_width > my_pw - 4) {
            my_left = my_pw - el_width - 4;
        }
        if (my_top + el_height > my_ph - 4) {
            my_top = my_ph - el_height - 4;
        }
        my_left = Math.max(4, my_left);
        my_top = Math.max(4, my_top);

        return { left: my_left, top: my_top };
    };

    const tooltip_ref = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const my_el = tooltip_ref.current;
        if (!my_el || !header_tooltip) {
            return;
        }
        const my_clamped = clamp_position(
            header_tooltip.left_px,
            header_tooltip.top_px,
            my_el.offsetWidth,
            my_el.offsetHeight
        );
        my_el.style.left = `${my_clamped.left}px`;
        my_el.style.top = `${my_clamped.top}px`;
    });

    const on_item_hovered = (args: GridMouseEventArgs) => {
        if (!metadata || args.kind !== 'header') {
            set_header_tooltip(null);
            return;
        }

        const my_var_index =
            visible_col_map[args.location[0]];
        const my_variable =
            metadata.variables[my_var_index];
        if (!my_variable) {
            set_header_tooltip(null);
            return;
        }

        const my_tooltip = get_variable_header_tooltip(my_variable);
        if (!my_tooltip) {
            set_header_tooltip(null);
            return;
        }

        set_header_tooltip({
            text: my_tooltip,
            left_px: last_mouse_ref.current.x,
            top_px: last_mouse_ref.current.y + 16,
        });
    };

    const persist_column_widths = (
        next_widths: Record<string, number>
    ) => {
        if (!metadata) {
            return;
        }

        vscode_api.postMessage({
            type: 'columnWidthsChanged',
            dataset_key: metadata.dataset_key,
            widths: next_widths,
        });
    };

    const persist_hidden_columns = (
        next_hidden: Set<string>
    ) => {
        if (!metadata) {
            return;
        }

        vscode_api.postMessage({
            type: 'columnVisibilityChanged',
            dataset_key: metadata.dataset_key,
            hidden_columns: [...next_hidden],
        });
    };

    const schedule_persist_column_widths = (
        next_widths: Record<string, number>
    ) => {
        if (persist_resize_timeout_ref.current !== null) {
            window.clearTimeout(
                persist_resize_timeout_ref.current
            );
        }

        persist_resize_timeout_ref.current = window.setTimeout(
            () => {
                persist_resize_timeout_ref.current = null;
                persist_column_widths(next_widths);
            },
            150
        );
    };

    const update_column_width = (
        col_index: number,
        new_size: number,
        persist: boolean
    ) => {
        if (!metadata) {
            return;
        }

        const my_var_index =
            visible_col_map[col_index];
        const my_variable =
            metadata.variables[my_var_index];
        if (!my_variable) {
            return;
        }

        const my_width = clamp_column_width(new_size);
        const my_next_widths = {
            ...column_widths_ref.current,
            [my_variable.name]: my_width,
        };

        set_column_widths_by_name(my_next_widths);
        set_user_resized_columns(my_previous => {
            const my_next = new Set(my_previous);
            my_next.add(my_variable.name);
            return my_next;
        });

        if (persist) {
            if (persist_resize_timeout_ref.current !== null) {
                window.clearTimeout(
                    persist_resize_timeout_ref.current
                );
                persist_resize_timeout_ref.current = null;
            }
            persist_column_widths(my_next_widths);
            return;
        }

        schedule_persist_column_widths(my_next_widths);
    };

    const select_single_column = (
        col_index: number
    ) => {
        set_grid_selection(
            create_single_column_selection(col_index)
        );
    };

    const copy_column_to_clipboard = (
        var_index: number
    ) => {
        if (!metadata) {
            return;
        }

        vscode_api.postMessage({
            type: 'copyColumn',
            col_index: var_index,
            show_labels,
            show_formats,
        });
    };

    const update_hidden_columns = (
        next_hidden: Set<string>
    ) => {
        set_hidden_columns(next_hidden);
        persist_hidden_columns(next_hidden);
    };

    const get_cell_content = ([col, row]: Item): GridCell =>
        cell_for(get_cell(row, visible_col_map[col]), col);

    /** The cell shown in column `col` for this value. */
    const cell_for = (
        my_cell: CellValue | undefined,
        col: number
    ): GridCell => {
        const my_var_index =
            visible_col_map[col];
        const my_display = my_cell
            ? get_cell_display_value(
                my_cell,
                show_labels,
                show_formats,
                metadata?.variables[my_var_index]?.value_labels
            )
            : '';

        const my_missing_style =
            metadata?.missing_value_style
            ?? 'foreground';
        const my_theme_override =
            my_cell?.missing_type
            && my_missing_style !== 'none'
                ? my_missing_style === 'background'
                    ? missing_bg
                    : missing_fg
                : undefined;

        return {
            kind: GridCellKind.Text,
            data: my_display,
            displayData: my_display,
            readonly: true,
            allowOverlay: true,
            ...(my_theme_override && {
                themeOverride: my_theme_override,
            }),
        };
    };

    /** A cell a copy reads: as fetched for it, or from the grid. */
    const copy_cell = (
        row: number,
        var_index: number,
        loaded: CopyRows | undefined
    ): CellValue | undefined => {
        const my_row = loaded?.get(row);
        return my_row ? my_row[var_index] : get_cell(row, var_index);
    };

    /**
     * The cells a copy takes: what the grid shows, except that a long
     * strL shown as a preview is copied whole, fetched from the host.
     * `loaded` holds rows the grid hadn't loaded, read for the copy.
     */
    const get_copy_cells: GetCopyCells<CopyRows> = (rect, loaded) => {
        const my_rows = nobs_effective ?? metadata?.nobs ?? 0;
        const the_cells: GridCell[][] = [];
        const the_full: {
            y: number;
            x: number;
            address: { row: number; col: number };
        }[] = [];
        for (let y = 0; y < rect.height; y++) {
            const my_row_cells: GridCell[] = [];
            const my_row = rect.y + y;
            for (let x = 0; x < rect.width; x++) {
                const my_col = rect.x + x;
                if (my_col < 0 || my_row >= my_rows) {
                    my_row_cells.push({
                        kind: GridCellKind.Loading,
                        allowOverlay: false,
                    });
                    continue;
                }
                const my_var_index = visible_col_map[my_col];
                const my_value = copy_cell(my_row, my_var_index, loaded);
                my_row_cells.push(cell_for(my_value, my_col));
                if (my_value?.truncated && my_value.file_row !== undefined) {
                    the_full.push({
                        y,
                        x,
                        address: { row: my_value.file_row, col: my_var_index },
                    });
                }
            }
            the_cells.push(my_row_cells);
        }
        if (the_full.length === 0) return the_cells;
        return async () => {
            const the_texts = await request_full_text(
                the_full.map(my_full => my_full.address)
            );
            // Unreadable: copy the previews rather than nothing.
            if (!the_texts) return { cells: the_cells, is_whole: false };
            the_full.forEach((my_full, i) => {
                const my_cell = the_cells[my_full.y][my_full.x];
                if (my_cell.kind === GridCellKind.Text) {
                    the_cells[my_full.y][my_full.x] = {
                        ...my_cell,
                        copyData: the_texts[i],
                    };
                }
            });
            return { cells: the_cells, is_whole: true };
        };
    };

    const get_cells_for_selection = (
        rect: Rectangle
    ): GetCellsThunk | CellArray => {
        const my_cells = get_copy_cells(rect);
        if (typeof my_cells !== 'function') return my_cells;
        return async () => (await my_cells()).cells;
    };

    /** Whether the grid has a row's cells in `columns`, all read. */
    const has_copy_row = (
        row: number,
        columns: readonly number[]
    ): boolean => {
        if (columns.length === 0) return get_row_view(row) !== undefined;
        for (const my_col of columns) {
            const my_cell = get_cell(row, visible_col_map[my_col]);
            if (!my_cell || my_cell.pending) return false;
        }
        return true;
    };

    /**
     * Read rows the grid hasn't loaded, for a copy: runs of rows, a
     * bounded number of cells per request, one request at a time.
     */
    const load_copy_rows = async (
        rows: readonly number[],
        columns: readonly number[],
        view: number | undefined
    ): Promise<CopyRows> => {
        let my_col_start = Number.MAX_SAFE_INTEGER;
        let my_col_end = 0;
        for (const my_col of columns) {
            const my_var_index = visible_col_map[my_col];
            if (my_var_index === undefined) continue;
            my_col_start = Math.min(my_col_start, my_var_index);
            my_col_end = Math.max(my_col_end, my_var_index + 1);
        }
        const the_loaded = new Map<number, CellValue[]>();
        if (my_col_end <= my_col_start) return the_loaded;
        const my_width = my_col_end - my_col_start;
        const my_chunk_rows = Math.max(
            1, Math.floor(COPY_FETCH_CELLS / my_width)
        );
        // Every request reads in one view: the rows' the grid has, or
        // else the first reply's.
        let my_view = view;
        let i = 0;
        while (i < rows.length) {
            // A run of consecutive rows, at most one chunk long.
            const my_start = rows[i];
            let my_count = 1;
            while (
                i + my_count < rows.length
                && rows[i + my_count] === my_start + my_count
                && my_count < my_chunk_rows
            ) {
                my_count++;
            }
            const my_read = await request_copy_rows(
                my_start, my_count, my_col_start, my_col_end, my_view
            );
            if (
                my_view !== undefined
                && my_read.view_generation !== my_view
            ) {
                throw new Error('the rows shown changed during the copy '
                    + '(a sort, filter, or reload); copy again.');
            }
            my_view = my_read.view_generation;
            const the_rows = my_read.rows;
            if (the_rows.length < my_count) {
                throw new Error('some rows could not be read');
            }
            the_rows.forEach((my_cells, j) => {
                // Index by variable, as the grid's rows are.
                // (Not push(...): a wide row would overflow the stack.)
                const my_full: CellValue[] = new Array(my_col_start);
                for (const my_cell of my_cells) my_full.push(my_cell);
                the_loaded.set(my_start + j, my_full);
            });
            i += my_count;
        }
        return the_loaded;
    };

    // What the copy listener, registered once, reads at copy time. The
    // selection stays as Glide holds it, a few ranges: it is listed
    // only when copied.
    copy_state_ref.current = {
        selection: {
            range: grid_selection.current?.range,
            rows: grid_selection.rows,
            columns: grid_selection.columns,
        },
        grid: {
            get_cells: get_copy_cells,
            column_count: the_columns.length,
            row_count: nobs_effective ?? metadata?.nobs ?? 0,
            to_text: (cells, columns) =>
                getCopyBufferContents(cells, columns).textPlain,
            has_row: has_copy_row,
            row_view: get_row_view,
            load_rows: load_copy_rows,
            order_version,
        },
    };

    return (
        <div className="browser-root">
            <div
                className={
                    toolbar_chips_wrapped ? 'toolbar is-wrapped' : 'toolbar'
                }
                ref={toolbar_ref}
            >
                <span className="row-count" ref={row_count_ref}>
                    {row_count_text}
                </span>
                <div className="toolbar-chips" ref={toolbar_chips_ref}>
                    <ToolbarSortStrip
                        keys={sort.keys}
                        column_names={column_names}
                        on_change={do_apply_sort}
                        on_clear_all={() => do_apply_sort([])}
                    />
                    {metadata && (
                        <ToolbarFilterStrip
                            filter={filter}
                            columns={metadata.variables}
                            on_edit={my_entry =>
                                open_filter_editor(my_entry.col_index)
                            }
                            on_toggle_enabled={toggle_filter_enabled}
                            on_remove={remove_filter_entry}
                            on_clear_all={() => do_apply_filter([])}
                        />
                    )}
                </div>
                <div className="toolbar-actions" ref={toolbar_actions_ref}>
                    <button
                        className={show_labels ? 'toggle active' : 'toggle'}
                        onClick={() => set_show_labels(!show_labels)}
                        type="button"
                    >
                        Labels
                    </button>
                    <button
                        className={show_formats ? 'toggle active' : 'toggle'}
                        onClick={() => set_show_formats(!show_formats)}
                        type="button"
                    >
                        Formats
                    </button>
                    <div className="columns-popover-anchor">
                        <button
                            className={columns_popover_open ? 'toggle active' : 'toggle'}
                            onClick={() => set_columns_popover_open(v => !v)}
                            type="button"
                        >
                            Columns
                            {hidden_columns.size > 0 && (
                                <span className="hidden-count-badge">
                                    {hidden_columns.size}
                                </span>
                            )}
                        </button>
                        {columns_popover_open && metadata && (
                            <ColumnVisibilityPopover
                                variables={metadata.variables}
                                hidden_columns={hidden_columns}
                                on_toggle={name => {
                                    update_hidden_columns(
                                        toggle_column_hidden(
                                            hidden_columns,
                                            name
                                        )
                                    );
                                }}
                                on_show_all={() => {
                                    update_hidden_columns(
                                        show_all_columns()
                                    );
                                }}
                                on_hide_all={() => {
                                    update_hidden_columns(
                                        hide_all_columns(
                                            metadata.variables.map(
                                                v => v.name
                                            )
                                        )
                                    );
                                }}
                                on_close={() =>
                                    set_columns_popover_open(false)
                                }
                            />
                        )}
                    </div>
                </div>
            </div>
            {sort_filter_progress_text && (
                <div className="toolbar-progress" role="status">
                    {sort_filter_progress_text}
                    {show_compute_cancel && (
                        <button
                            type="button"
                            className="restore-skip compute-cancel"
                            onClick={cancel_compute}
                        >
                            Cancel
                        </button>
                    )}
                </div>
            )}
            {restore_message && (
                <div className="toolbar-restore" role="status">
                    <span>{restore_message}</span>
                    {!restore_cancelling && (
                        <button
                            type="button"
                            className="restore-skip"
                            onClick={cancel_restore}
                        >
                            Cancel
                        </button>
                    )}
                </div>
            )}
            {subset_text && (
                <div className="toolbar-subset-row">{subset_text}</div>
            )}
            {file_changed && (
                <div className="toolbar-restore" role="alert">
                    <span>
                        This file changed on disk. Reopen it to keep
                        browsing.
                    </span>
                </div>
            )}
            <div className="grid-shell" ref={grid_shell_ref}>
                <DataEditor
                    ref={data_editor_ref}
                    theme={vscode_theme}

                    width="100%"
                    height="100%"
                    columns={the_columns}
                    rows={nobs_effective ?? metadata?.nobs ?? 0}
                    headerHeight={HEADER_HEIGHT_PX}
                    rowMarkers="number"
                    columnSelect="multi"
                    getCellsForSelection={get_cells_for_selection}
                    gridSelection={grid_selection}
                    smoothScrollX={true}
                    smoothScrollY={true}
                    drawHeader={draw_header}
                    onGridSelectionChange={set_grid_selection}
                    onHeaderClicked={(col_index, _event) => {
                        select_single_column(col_index);
                    }}
                    onCellContextMenu={(_cell, event) => {
                        event.preventDefault();
                    }}
                    onHeaderContextMenu={(col_index, event) => {
                        event.preventDefault();
                        select_single_column(col_index);
                        const my_var_index =
                            visible_col_map[col_index];
                        const my_variable =
                            metadata?.variables[my_var_index];
                        if (!my_variable) {
                            return;
                        }
                        set_context_menu({
                            variable_name: my_variable.name,
                            left_px:
                                last_mouse_ref
                                    .current.x,
                            top_px:
                                last_mouse_ref
                                    .current.y,
                        });
                    }}
                    onItemHovered={on_item_hovered}
                    onColumnResize={(_column, _new_size, col_index, new_size_with_grow) => {
                        update_column_width(
                            col_index,
                            new_size_with_grow,
                            false
                        );
                    }}
                    onColumnResizeEnd={(_column, _new_size, col_index, new_size_with_grow) => {
                        update_column_width(
                            col_index,
                            new_size_with_grow,
                            true
                        );
                    }}
                    onVisibleRegionChanged={(my_range: {
                        x: number;
                        y: number;
                        width: number;
                        height: number;
                    }) => {
                        set_first_visible_row(my_range.y);
                        set_visible_row_count(my_range.height);
                        // The row numbers are column -1.
                        const my_first = Math.max(0, my_range.x);
                        const my_count =
                            my_range.x + my_range.width - my_first;
                        visible_columns_ref.current = {
                            first: my_first,
                            count: my_count,
                        };
                        update_viewport(
                            my_range.y,
                            my_range.y + my_range.height + 10,
                            tile_grid
                                ? tiles_on_screen(
                                    tile_grid,
                                    visible_col_map,
                                    my_first,
                                    my_count
                                )
                                : []
                        );
                        ensure_rows(
                            my_range.y,
                            my_range.y + my_range.height + 10
                        );
                    }}
                    getCellContent={get_cell_content}
                />
                {filter_editor && metadata && (() => {
                    const my_col =
                        metadata.variables[filter_editor.col_index];
                    if (!my_col) return null;
                    return (
                        <FilterPopover
                            // Key by column so switching columns remounts
                            // and re-seeds the form (the seed runs only in
                            // useState initializers).
                            key={filter_editor.col_index}
                            column={my_col}
                            col_index={filter_editor.col_index}
                            histogram={histograms.get(
                                filter_editor.col_index
                            )}
                            initial={filter_editor.entry ?? undefined}
                            anchor={{
                                left_px: filter_editor.left_px,
                                top_px: filter_editor.top_px,
                            }}
                            on_apply={apply_filter_entry}
                            on_cancel={() => set_filter_editor(null)}
                        />
                    );
                })()}
                {header_tooltip && (
                    <div
                        ref={tooltip_ref}
                        className="header-tooltip"
                        style={{
                            left: `${header_tooltip.left_px}px`,
                            top: `${header_tooltip.top_px}px`,
                        }}
                    >
                        {header_tooltip.text}
                    </div>
                )}
                {context_menu && metadata && (
                    <ColumnContextMenu
                        left_px={context_menu.left_px}
                        top_px={context_menu.top_px}
                        on_copy={() => {
                            const my_var_index =
                                metadata.variables
                                    .findIndex(
                                        v => v.name
                                            === context_menu
                                                .variable_name
                                    );
                            if (my_var_index >= 0) {
                                copy_column_to_clipboard(
                                    my_var_index
                                );
                            }
                            set_context_menu(null);
                        }}
                        on_hide={() => {
                            update_hidden_columns(
                                toggle_column_hidden(
                                    hidden_columns,
                                    context_menu.variable_name
                                )
                            );
                            set_context_menu(null);
                        }}
                        on_close={() =>
                            set_context_menu(null)
                        }
                        sort={{
                            active_direction:
                                menu_var_index >= 0
                                    ? active_direction(
                                        sort.keys,
                                        menu_var_index
                                    )
                                    : 'none',
                            any_sorted: sort.keys.length > 0,
                            other_columns_sorted: sort.keys.some(
                                my_key =>
                                    my_key.col_index
                                    !== menu_var_index
                            ),
                            on_sort: (direction, append) => {
                                if (menu_var_index >= 0) {
                                    do_apply_sort(
                                        apply_sort_pick(
                                            sort.keys,
                                            menu_var_index,
                                            direction,
                                            append
                                        )
                                    );
                                }
                                set_context_menu(null);
                            },
                            on_add_to_sort: direction => {
                                if (menu_var_index >= 0) {
                                    do_apply_sort(
                                        apply_sort_pick(
                                            sort.keys,
                                            menu_var_index,
                                            direction,
                                            true
                                        )
                                    );
                                }
                                set_context_menu(null);
                            },
                            on_clear_column: () => {
                                do_apply_sort(
                                    sort.keys.filter(
                                        my_key =>
                                            my_key.col_index
                                            !== menu_var_index
                                    )
                                );
                                set_context_menu(null);
                            },
                            on_clear_all: () => {
                                do_apply_sort([]);
                                set_context_menu(null);
                            },
                        }}
                        filter={
                            menu_var_index >= 0
                                ? {
                                    has_filter_on_column:
                                        has_filter_on_column(
                                            menu_var_index
                                        ),
                                    any_filtered:
                                        filter.entries.length > 0,
                                    on_filter: () => {
                                        open_filter_editor(
                                            menu_var_index
                                        );
                                        set_context_menu(null);
                                    },
                                    on_clear_column: () => {
                                        clear_filter_on_column(
                                            menu_var_index
                                        );
                                        set_context_menu(null);
                                    },
                                    on_clear_all: () => {
                                        do_apply_filter([]);
                                        set_context_menu(null);
                                    },
                                }
                                : undefined
                        }
                    />
                )}
            </div>
        </div>
    );
}
