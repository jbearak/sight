/**
 * What the bundle of the webview `App` holds in place of Glide's grid
 * (see open-app.ts): a component that works out the visible region from
 * the column widths as Glide does, and keeps the props it is given.
 * Nothing is drawn.
 */

import * as React from 'react';
import type * as glide from '@glideapps/glide-data-grid';

export {
    CompactSelection,
    getCopyBufferContents,
    GridCellKind,
} from '@glideapps/glide-data-grid';

const MARKER_WIDTH_PX = 40;

interface GridProps {
    columns: { id: string; title: string; width: number }[];
    rows: number;
    gridSelection: glide.GridSelection;
    getCellContent(cell: [number, number]): any;
    getCellsForSelection(rect: glide.Rectangle): any;
    onGridSelectionChange(selection: glide.GridSelection): void;
    onVisibleRegionChanged(region: glide.Rectangle): void;
    onColumnResizeEnd(
        column: { title: string }, width: number, index: number,
        width_with_grow: number
    ): void;
}

/** What the grid shows, and where it is scrolled to. */
interface GridState {
    props: GridProps | null;
    scroll: { x_px: number; row: number };
    size: { width_px: number; rows: number };
    region: glide.Rectangle | null;
    /** Cells the app asked to have repainted, in order. */
    damage: [col: number, row: number][];
}

export const the_grid: GridState = {
    props: null,
    scroll: { x_px: 0, row: 0 },
    size: { width_px: 1200, rows: 30 },
    region: null,
    damage: [],
};

/** Glide's visible region (scrolling-data-grid.js), reported if new. */
export function report_region(): void {
    const { props, scroll, size } = the_grid;
    if (!props) return;
    const the_widths = [
        MARKER_WIDTH_PX, ...props.columns.map(my_column => my_column.width),
    ];
    // A scroller goes no further than its content, across or down. (It
    // comes back here if the content grows again, unlike a browser's, so
    // that what is on screen in the end depends only on the widths.)
    const my_total = the_widths.reduce((my_sum, my_w) => my_sum + my_w, 0);
    const my_x_px = Math.max(
        0, Math.min(scroll.x_px, my_total - size.width_px)
    );
    const my_row = Math.max(0, Math.min(scroll.row, props.rows - size.rows));
    let my_first = 0;
    let my_end = 0;
    let my_left = 0;
    for (const my_width of the_widths) {
        if (my_x_px >= my_left + my_width) my_first++;
        else if (my_left >= my_x_px + size.width_px) break;
        my_left += my_width;
        my_end++;
    }
    const my_region = {
        x: my_first - 1,
        y: my_row,
        width: my_end - my_first,
        height: size.rows,
    };
    const my_last = the_grid.region;
    if (
        my_last
        && my_last.x === my_region.x && my_last.y === my_region.y
        && my_last.width === my_region.width
        && my_last.height === my_region.height
    ) {
        return;
    }
    the_grid.region = my_region;
    props.onVisibleRegionChanged(my_region);
}

export const DataEditor = React.forwardRef(function DataEditor(
    props: GridProps,
    ref: React.ForwardedRef<unknown>
) {
    the_grid.props = props;
    React.useImperativeHandle(ref, () => ({
        updateCells: (cells: { cell: [number, number] }[]) => {
            for (const { cell } of cells) the_grid.damage.push(cell);
        },
    }));
    React.useEffect(report_region, [props.columns, props.rows]);
    return null;
});
