interface VisibleCellDamageArgs {
    /** The first column to repaint; the first of all by default. */
    first_column?: number;
    column_count: number;
    first_row: number;
    row_count: number;
    total_rows: number;
}

export function visible_cell_damage({
    first_column = 0,
    column_count,
    first_row,
    row_count,
    total_rows,
}: VisibleCellDamageArgs): { cell: [number, number] }[] {
    if (column_count <= 0 || row_count <= 0 || total_rows <= 0) {
        return [];
    }

    const my_start = Math.max(0, first_row);
    const my_end = Math.min(my_start + row_count, total_rows);
    const the_damage: { cell: [number, number] }[] = [];
    for (let row = my_start; row < my_end; row++) {
        for (let i = 0; i < column_count; i++) {
            the_damage.push({ cell: [first_column + i, row] });
        }
    }
    return the_damage;
}
