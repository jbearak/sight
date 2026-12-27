import type { SizedGridColumn } from '@glideapps/glide-data-grid';
import type {
    CellValue,
    MetadataMessage,
    VariableDescription,
} from '../types.js';

import { missing_label_key } from '../label-keys.js';
export { PAGE_SIZE } from '../page-size.js';
import { PAGE_SIZE } from '../page-size.js';
export const MIN_COLUMN_WIDTH_PX = 72;
export const MAX_COLUMN_WIDTH_PX = 280;
export const HEADER_HORIZONTAL_PADDING_PX = 16;
export const SUBTITLE_EXTRA_LINE_ALLOWANCE_PX = 10;

const TITLE_CHAR_WIDTH_PX = 7;
const SUBTITLE_CHAR_WIDTH_PX = 6;
const CONTENT_CHAR_WIDTH_PX = 7;
/** Cells per variable whose text sets the default column width. */
const MAX_WIDTH_SAMPLES = 24;
const NUMERIC_TYPE_PATTERN =
    /^(byte|int|long|float|double)$/;
const DATE_LIKE_PATTERN =
    /(%t|%d|%m|%q|%w|%tc|%td|%tm|%tq|%tw)/i;
const STRING_TYPE_PATTERN =
    /^(str\d+|strl)$/i;

export type BrowserGridColumn = SizedGridColumn & {
    variable_label?: string;
};

/**
 * The width `widths` holds for a variable. Not `widths[name]`: that is a
 * function for a variable named `constructor`.
 */
export function width_of(
    widths: Partial<Record<string, number>>,
    name: string
): number | undefined {
    return Object.hasOwn(widths, name) ? widths[name] : undefined;
}

/** A column without a width gets its header's. */
export function build_grid_columns(
    metadata: MetadataMessage | null,
    column_widths_by_name: Record<string, number>
): BrowserGridColumn[] {
    if (!metadata) {
        return [];
    }

    return metadata.variables.map((my_variable, my_index) => ({
        id: String(my_index),
        title: my_variable.name,
        width: clamp_column_width(
            width_of(column_widths_by_name, my_variable.name)
            ?? compute_default_column_width(my_variable, [])
        ),
        variable_label: get_variable_header_subtitle(my_variable),
        hasMenu: false,
    }));
}

export function clamp_column_width(width: number | undefined): number {
    if (
        width === undefined
        || !Number.isFinite(width)
    ) {
        return 150;
    }

    return Math.max(
        MIN_COLUMN_WIDTH_PX,
        Math.min(MAX_COLUMN_WIDTH_PX, Math.round(width))
    );
}

export function compute_header_width_px(
    variable: VariableDescription
): number {
    const my_title_width = estimate_text_width_px(
        variable.name,
        TITLE_CHAR_WIDTH_PX
    );
    const my_subtitle_width = estimate_text_width_px(
        get_variable_header_subtitle(variable) ?? '',
        SUBTITLE_CHAR_WIDTH_PX
    );

    return clamp_column_width(
        Math.max(my_title_width, my_subtitle_width)
        + HEADER_HORIZONTAL_PADDING_PX
        + SUBTITLE_EXTRA_LINE_ALLOWANCE_PX
    );
}

export function compute_sampled_value_width_px(
    variable: VariableDescription,
    samples: readonly string[]
): number {
    let my_longest_width = 0;

    for (const my_sample of samples) {
        my_longest_width = Math.max(
            my_longest_width,
            estimate_text_width_px(
                my_sample,
                CONTENT_CHAR_WIDTH_PX
            )
        );
    }

    return compute_content_column_width_px(variable, my_longest_width);
}

function compute_content_column_width_px(
    variable: VariableDescription,
    content_width_px: number
): number {
    return clamp_column_width(
        apply_type_width_adjustment(variable, content_width_px)
        + HEADER_HORIZONTAL_PADDING_PX
    );
}

/**
 * `compute_default_column_width` for samples whose longest text has
 * `text_length` characters.
 */
export function compute_width_for_text_length(
    variable: VariableDescription,
    text_length: number
): number {
    return clamp_column_width(
        Math.max(
            compute_header_width_px(variable),
            compute_content_column_width_px(
                variable,
                text_length * CONTENT_CHAR_WIDTH_PX
            )
        )
    );
}

export function compute_default_column_width(
    variable: VariableDescription,
    samples: readonly string[]
): number {
    return clamp_column_width(
        Math.max(
            compute_header_width_px(variable),
            compute_sampled_value_width_px(
                variable,
                samples
            )
        )
    );
}

/** The widths known so far: those saved, and those of `sampled_width_hints`. */
export function merge_persisted_and_default_widths(
    metadata: MetadataMessage | null,
    persisted_widths: Record<string, number>,
    sampled_width_hints: Partial<Record<string, number>>
): Record<string, number> {
    if (!metadata) {
        return {};
    }

    const my_merged_widths: Record<string, number> = {};

    for (const my_variable of metadata.variables) {
        const my_persisted_width = width_of(
            persisted_widths, my_variable.name
        );
        if (my_persisted_width !== undefined) {
            my_merged_widths[my_variable.name] =
                clamp_column_width(my_persisted_width);
            continue;
        }

        const my_sampled_width = width_of(
            sampled_width_hints, my_variable.name
        );
        if (my_sampled_width !== undefined) {
            my_merged_widths[my_variable.name] =
                clamp_column_width(my_sampled_width);
        }
    }

    return my_merged_widths;
}

export function get_variable_header_subtitle(
    variable: VariableDescription
): string | undefined {
    const my_label = variable.label.trim();
    return my_label === '' ? undefined : my_label;
}

export function get_variable_header_tooltip(
    variable: VariableDescription
): string | undefined {
    return get_variable_header_subtitle(variable);
}

/**
 * The text a cell shows. `value_labels` is the column's label set from
 * the metadata, when the host shipped it there (its cells then carry no
 * `label_display`).
 */
export function get_cell_display_value(
    cell: CellValue,
    show_labels: boolean,
    show_formats: boolean,
    value_labels?: Record<string, string>
): string {
    const my_label = cell.label_display ?? label_for(cell, value_labels);
    if (cell.missing_type) {
        if (show_labels && my_label) {
            return my_label;
        }
        return cell.missing_type;
    }
    if (show_labels && my_label) {
        return my_label;
    }
    if (cell.pending) return '';
    const my_display = show_formats
        ? cell.formatted_display
        : cell.raw_display;
    if (my_display !== undefined) return my_display;
    // Left out where it would repeat the value: a number shows as
    // itself, a string as its text, and a strL preview with an ellipsis.
    if (typeof cell.raw === 'number') return String(cell.raw);
    const my_text = typeof cell.raw === 'string' ? cell.raw : '';
    return cell.truncated ? `${my_text}…` : my_text;
}

/** Which list of `TextLengthsMessage.lengths` holds a display's lengths. */
export function text_length_mode(
    show_labels: boolean,
    show_formats: boolean
): number {
    return (show_labels ? 2 : 0) + (show_formats ? 1 : 0);
}

function label_for(
    cell: CellValue,
    value_labels: Record<string, string> | undefined
): string | undefined {
    if (!value_labels) return undefined;
    if (cell.missing_type) {
        return value_labels[String(missing_label_key(cell.missing_type))];
    }
    return typeof cell.raw === 'number'
        ? value_labels[String(cell.raw)]
        : undefined;
}

/**
 * Default column widths from the loaded cells. A column has none until
 * its cells are loaded, strLs still being read included.
 */
export function collect_sampled_value_width_hints(
    metadata: MetadataMessage | null,
    pages: Map<number, CellValue[][]>,
    show_labels: boolean,
    show_formats: boolean
): Partial<Record<string, number>> {
    if (!metadata) {
        return {};
    }

    const my_samples_by_name = new Map<string, string[]>();
    for (const my_variable of metadata.variables) {
        my_samples_by_name.set(my_variable.name, []);
    }
    const the_unread_names = new Set<string>();

    const the_sorted_page_starts = [...pages.keys()].sort(
        (a, b) => a - b
    );

    // This runs again for every page that arrives, so stop once every
    // variable has its samples instead of walking all rows loaded so
    // far. Missing and empty cells are samples too, so the first rows
    // are enough whatever the data hold.
    let unfilled_count = my_samples_by_name.size;

    for (const my_page_start of the_sorted_page_starts) {
        if (unfilled_count === 0) {
            break;
        }
        const my_page = pages.get(my_page_start);
        if (!my_page) {
            continue;
        }

        for (const my_row of my_page) {
            if (unfilled_count === 0) {
                break;
            }
            for (
                let my_col_index = 0;
                my_col_index < metadata.variables.length;
                my_col_index++
            ) {
                const my_variable =
                    metadata.variables[my_col_index];
                const my_cell = my_row[my_col_index];
                if (!my_variable || !my_cell) {
                    continue;
                }

                const my_samples = my_samples_by_name.get(
                    my_variable.name
                );
                if (
                    !my_samples
                    || my_samples.length >= MAX_WIDTH_SAMPLES
                ) {
                    continue;
                }

                if (my_cell.pending) the_unread_names.add(my_variable.name);
                my_samples.push(
                    get_cell_display_value(
                        my_cell,
                        show_labels,
                        show_formats,
                        my_variable.value_labels
                    )
                );
                if (my_samples.length === MAX_WIDTH_SAMPLES) {
                    unfilled_count--;
                }
            }
        }
    }

    const my_width_hints: Partial<Record<string, number>> = {};
    for (const my_variable of metadata.variables) {
        const my_samples = my_samples_by_name.get(
            my_variable.name
        ) ?? [];
        if (
            my_samples.length === 0
            || the_unread_names.has(my_variable.name)
        ) {
            continue;
        }
        my_width_hints[my_variable.name] =
            compute_default_column_width(
                my_variable,
                my_samples
            );
    }

    return my_width_hints;
}

export function describe_visible_rows(
    nobs: number,
    first_visible_row: number,
    visible_row_count: number
): string {
    if (nobs <= 0) {
        return 'Showing 0-0 of 0';
    }
    if (visible_row_count <= 0) {
        return `Showing 0-0 of ${nobs.toLocaleString()}`;
    }
    const my_start = Math.min(first_visible_row + 1, nobs);
    const my_end = Math.min(
        first_visible_row + visible_row_count,
        nobs
    );
    return `Showing ${my_start.toLocaleString()}-${my_end.toLocaleString()} of ${nobs.toLocaleString()}`;
}

export function describe_browser_row_count(
    metadata: MetadataMessage | null,
    nobs_effective: number | undefined,
    first_visible_row: number,
    visible_row_count: number
): string {
    if (!metadata) {
        return 'Loading…';
    }
    return describe_visible_rows(
        nobs_effective ?? metadata.nobs,
        first_visible_row,
        visible_row_count
    );
}

/**
 * Explains the saved-preference restore wait on open. `sort`/`filter`
 * say which preferences are being reapplied; at least one is true.
 */
export function describe_restore_message(
    sort: boolean,
    filter: boolean
): string {
    if (sort && filter) {
        return 'Applying your saved sort & filter…';
    }
    if (sort) {
        return 'Applying your saved sort…';
    }
    return 'Applying your saved filter…';
}

/** Toolbar subset banner, e.g. "Subsetted (vars: make, price; if
 *  foreign == 1; in 1/10)". Returns null when the browse covers the
 *  full dataset, so callers can skip rendering the row entirely. */
export function describe_subset(
    metadata: MetadataMessage | null
): string | null {
    if (!metadata || !metadata.subsetted) {
        return null;
    }

    const the_parts: string[] = [];
    if (metadata.varlist && metadata.varlist.length > 0) {
        the_parts.push(`vars: ${metadata.varlist.join(', ')}`);
    }
    if (metadata.if_condition) {
        the_parts.push(`if ${metadata.if_condition}`);
    }
    if (metadata.in_condition) {
        the_parts.push(`in ${metadata.in_condition}`);
    }

    return the_parts.length > 0
        ? `Subsetted (${the_parts.join('; ')})`
        : 'Subsetted';
}

export function get_needed_page_starts(
    start_row: number,
    end_row: number,
    page_size: number = PAGE_SIZE
): number[] {
    const the_starts: number[] = [];
    const my_first_page = Math.floor(
        Math.max(start_row, 0) / page_size
    ) * page_size;
    const my_last_page = Math.floor(
        Math.max(end_row - 1, 0) / page_size
    ) * page_size;

    for (
        let my_page_start = my_first_page;
        my_page_start <= my_last_page;
        my_page_start += page_size
    ) {
        the_starts.push(my_page_start);
    }
    return the_starts;
}

function estimate_text_width_px(
    text: string,
    width_per_char_px: number
): number {
    return text.length * width_per_char_px;
}

function apply_type_width_adjustment(
    variable: VariableDescription,
    content_width_px: number
): number {
    if (STRING_TYPE_PATTERN.test(variable.type)) {
        return Math.round(content_width_px * 1.02);
    }

    if (
        NUMERIC_TYPE_PATTERN.test(variable.type)
        || DATE_LIKE_PATTERN.test(variable.format)
    ) {
        return Math.round(content_width_px * 0.78);
    }

    return content_width_px;
}
