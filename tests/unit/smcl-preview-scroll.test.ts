/**
 * Scroll sync in the SMCL preview: how much work one frame does, and
 * the answers at the edges. Equality with a full scan over generated
 * documents is in tests/property/smcl-preview-scroll.prop.test.ts.
 */
import { describe, expect, it } from 'bun:test';
import {
    full_scan_line_position,
    full_scan_top_line,
    PreviewPage,
} from '../property/helpers/smcl-preview-page';

function create_log(line_count: number): string {
    const the_lines = ['{smcl}'];
    for (let i = 1; i < line_count; i++) {
        the_lines.push(
            i % 10 === 0
                ? ''
                : `{txt}  var_${i} {c |}{res}  ${i} {txt}ok`
        );
    }
    return the_lines.join('\n');
}

function reads_at_bottom(page: PreviewPage): number {
    page.scroll_to(page.height_px);
    const count_reads = () => page.position_reads + page.cell_checks;
    const reads_before = count_reads();
    page.scroll_to(page.height_px - 100);
    return count_reads() - reads_before;
}

describe('SMCL preview scroll sync work', () => {
    it('reads as many positions per frame in a long log as in a short one', () => {
        const short_reads = reads_at_bottom(new PreviewPage(create_log(2_000)));
        const long_reads = reads_at_bottom(new PreviewPage(create_log(20_000)));

        // Ten times the lines may add a few search steps, no more.
        expect(long_reads - short_reads).toBeLessThan(20);
        expect(long_reads).toBeLessThan(500);
    });

    it('reads few positions deep inside a long table', () => {
        const the_rows = Array.from({ length: 5_000 }, (_, i) =>
            `{synopt:{opt o${i}}}description ${i}{p_end}`);
        const page = new PreviewPage(
            `{smcl}\n{synoptset 20}\n{synopthdr}\n${the_rows.join('\n')}`
            + '\n{p2colreset}'
        );

        expect(reads_at_bottom(page)).toBeLessThan(500);
    });

    it('reads the lines once, then only searches them', () => {
        const page = new PreviewPage(create_log(20_000));
        page.sync_to_line(19_000);
        const reads_before = page.line_reads;

        for (let i = 0; i < 100; i++) page.sync_to_line(19_000 - i * 100);

        expect(page.line_reads - reads_before).toBeLessThan(100 * 20);
    });

    it('does not read the whole log to show its first line', () => {
        const page = new PreviewPage(create_log(20_000));
        page.sync_to_line(0);
        expect(page.line_reads).toBeLessThan(20);
    });

    it('sends one message per frame', () => {
        const page = new PreviewPage(create_log(2_000));
        const posted_before = page.posted.length;
        for (let i = 0; i < 5; i++) page.start_scroll(i * 1_000);
        page.run_frame();
        expect(page.posted.slice(posted_before)).toEqual([
            { type: 'revealLine', line: full_scan_top_line(page)! },
        ]);
    });
});

describe('SMCL preview scroll sync answers', () => {
    it('reports the first and the last line', () => {
        const page = new PreviewPage(create_log(3_000));
        expect(page.scroll_to(0)).toBe(0);
        expect(page.scroll_to(page.height_px)).toBe(2_999);
    });

    it('scrolls to the first and the last line', () => {
        const page = new PreviewPage(create_log(3_000));
        for (const my_line of [0, 2_999, 5_000]) {
            const expected_px = full_scan_line_position(page, my_line);
            expect(page.sync_to_line(my_line)).toBe(expected_px);
        }
    });

    it('stays quiet and at the top for an empty log', () => {
        for (const my_source of ['', '{smcl}']) {
            const page = new PreviewPage(my_source);
            expect(page.elements).toHaveLength(0);
            expect(page.scroll_to(0)).toBeNull();
            expect(page.sync_to_line(10)).toBe(0);
        }
    });

    it('handles a header drawn above rows that come before it', () => {
        const the_rows = Array.from({ length: 80 }, (_, i) =>
            `{synopt:{opt o${i}}}description{p_end}`).join('\n');
        const page = new PreviewPage(
            `{smcl}\n{synoptset 20}\n${the_rows}\n{synopthdr:late\nheader}\n`
            + `${the_rows}\n{p2colreset}\nend`,
            { viewport_px: 200 }
        );
        const header_index = page.elements.findIndex(
            element => element.parent?.tag === 'th'
        );
        // The premise: the header sits above the row in front of it.
        expect(page.elements[header_index].top_px)
            .toBeLessThan(page.elements[header_index - 1].top_px);

        for (let y_px = 0; y_px < page.height_px; y_px += 7) {
            expect(page.scroll_to(y_px)).toBe(full_scan_top_line(page));
        }
    });

    it('handles a table row taller than the viewport in both columns', () => {
        // Pieces in the two columns sit at different heights, and the
        // whole first column comes before the second in the document.
        const option = '{it:option}\n'.repeat(120);
        const description = '{it:a longer piece of description}\n'.repeat(90);
        const page = new PreviewPage(
            `{smcl}\n{synoptset 20}\n{synopt:${option}}${description}{p_end}\n`
            + '{p2colreset}\nend',
            { viewport_px: 60 }
        );
        expect(page.height_px).toBeGreaterThan(10 * page.viewport_px);

        for (let y_px = 0; y_px < page.height_px; y_px += 5) {
            expect(page.scroll_to(y_px)).toBe(full_scan_top_line(page));
        }
    });

    it('picks the first source line when several share a screen line', () => {
        // {...} joins source lines; the bold one starts a little higher.
        const page = new PreviewPage(
            '{smcl}\n' + 'one{...}\n{bf:two}{...}\nthree\n'.repeat(200),
            { tall_font_px: 6 }
        );
        for (let y_px = 0; y_px < page.height_px; y_px += 5) {
            expect(page.scroll_to(y_px)).toBe(full_scan_top_line(page));
        }
    });

    it('follows a resize between two frames', () => {
        const page = new PreviewPage(
            `{smcl}\n${'a long line that wraps when narrow\n\n{txt}'.repeat(500)}`,
            { columns: 80 }
        );
        const wide_line = page.scroll_to(5_000);
        page.start_scroll(5_000);
        page.resize(12);
        page.run_frame();
        const narrow_line = page.posted[page.posted.length - 1].line!;

        expect(narrow_line).toBe(full_scan_top_line(page)!);
        expect(narrow_line).toBeLessThan(wide_line!);
    });

    it('answers from the new document after a re-render mid-scroll', () => {
        const old_page = new PreviewPage(create_log(3_000));
        old_page.sync_to_line(2_000);
        old_page.start_scroll(20_000);
        // Replacing the HTML drops the old page with its pending frame.
        const new_page = new PreviewPage(create_log(500));

        expect(new_page.scroll_to(new_page.height_px)).toBe(499);
        expect(new_page.sync_to_line(2_000))
            .toBe(full_scan_line_position(new_page, 2_000));
    });
});
