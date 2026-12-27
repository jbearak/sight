import { describe, it } from 'bun:test';
import * as fc from 'fast-check';
import {
    full_scan_line_position,
    full_scan_top_line,
    PreviewPage,
} from './helpers/smcl-preview-page';

const word = fc.constantFrom(
    'income', 'x', '{it:italic}', '{bf:bold}', '{cmd:regress}',
    '{opt vce(robust)}', '{c |}', '{res:1.23}', '{help regress}',
    'averylongwordthatwraps'
);
const words = (max_length: number) => fc
    .array(word, { maxLength: max_length })
    .map(the_words => the_words.join(' '));

// First columns that wrap or span source lines push the second column's
// start back up the page, which is what a naive binary search trips on.
const table_row = (directive: string) => fc
    .tuple(words(8), words(30), fc.boolean())
    .map(([option, description, is_split]) =>
        `{${directive}:${option}${is_split ? '\n{opt b}\n\nc' : ''}}`
        + `${description}{p_end}`);
const rows = (directive: string) => fc
    .array(table_row(directive), { minLength: 1, maxLength: 25 })
    .map(the_rows => the_rows.join('\n'));

const block = fc.oneof(
    // Log output, wrapped lines, and one text node over many lines
    fc.array(words(6), { maxLength: 20 }).map(the_lines =>
        the_lines.map(my_line => `{com}. ${my_line}\n{txt}`).join('\n')),
    words(80).map(text => `{txt}${text}`),
    fc.integer({ min: 1, max: 90 }).map(count => 'plain\n'.repeat(count)),
    // Blank lines, and lines that collapse to nothing
    fc.integer({ min: 1, max: 40 }).map(count => '\n'.repeat(count)),
    fc.integer({ min: 1, max: 20 }).map(count => '{...}\n'.repeat(count)),
    // Tables: normal, header after rows, loose text, never closed
    rows('synopt').map(the_rows =>
        `{synoptset 20}{...}\n{synopthdr}\n${the_rows}\n{p2colreset}`),
    fc.tuple(rows('synopt'), rows('synopt')).map(([above, below]) =>
        `{synoptset 20}\n${above}\n{synopthdr:late\nheader}\n${below}`
        + '\n{p2colreset}'),
    rows('p2col').map(the_rows =>
        `{p2colset 5 20 22 2}\n${the_rows}\n{p2colreset}{...}`),
    fc.tuple(rows('synopt'), words(20)).map(([the_rows, text]) =>
        `{synoptset 20}\n${the_rows}\nloose\n{pstd}\n${text}\n{p_end}\n`
        + `${the_rows}\n{p2colreset}`),
    words(40).map(text => `{synoptset 20}\n{synopt:open}${text}\n\nz`),
    fc.tuple(words(150), words(300)).map(([option, description]) =>
        `{synoptset 20}\n{synopt:${option}}${description}{p_end}\n`
        + '{p2colreset}'),
    // Several source lines on one screen line
    fc.array(word, { maxLength: 30 }).map(the_words =>
        the_words.join('{...}\n')),
    // Paragraphs, headings, rules, and lines that restart from 0
    words(40).map(text =>
        `{title:Title ${text}}\n\n{pstd}\n${text}\n{p_end}\n{hline}`),
    fc.constant('{center:c}\n{right:r}\n{asis}\nraw\n\n{smcl}'),
    fc.constant('{findalias alias}')
);

const page_source = fc.record({
    smcl: fc.array(block, { maxLength: 12 })
        .map(the_blocks => ['{smcl}', ...the_blocks].join('\n')),
    columns: fc.integer({ min: 20, max: 120 }),
    viewport_px: fc.integer({ min: 40, max: 900 }),
    tall_font_px: fc.integer({ min: 0, max: 12 }),
});
type PageSource = typeof page_source extends fc.Arbitrary<infer T>
    ? T : never;

function open_page({ smcl, ...options }: PageSource): PreviewPage {
    return new PreviewPage(smcl, {
        ...options,
        render_options: {
            findalias_map: new Map([['alias', 'a\n{bf:b}\nc\n\nd {it:e}']]),
        },
    });
}

const fraction = fc.double({ min: 0, max: 1, noNaN: true });

function check(
    name: string,
    preview: PreviewPage,
    actual: number | null,
    expected: number | null
): void {
    if (actual !== expected) {
        throw new Error(
            `${name} at ${preview.scroll_y_px}px: `
            + `got ${actual}, a full scan gives ${expected}`
        );
    }
}

describe('SMCL preview scroll sync', () => {
    it('reports the line a scan of the whole document finds', () => {
        fc.assert(fc.property(
            page_source,
            fc.array(fraction, { minLength: 1, maxLength: 15 }),
            fc.integer({ min: 20, max: 120 }),
            (my_source, the_fractions, resized_columns) => {
                const my_page = open_page(my_source);
                for (const my_columns of [null, resized_columns]) {
                    if (my_columns !== null) my_page.resize(my_columns);
                    for (const my_fraction of [0, 1, ...the_fractions]) {
                        const my_line = my_page.scroll_to(
                            my_fraction * my_page.height_px
                        );
                        check(
                            'line', my_page, my_line,
                            full_scan_top_line(my_page)
                        );
                    }
                }
            }
        ), { numRuns: 300 });
    });

    it('scrolls to the element a scan from the top finds', () => {
        fc.assert(fc.property(
            page_source,
            fc.array(fc.nat({ max: 300 }), { minLength: 1, maxLength: 15 }),
            (my_source, the_lines) => {
                const my_page = open_page(my_source);
                for (const my_line of [...the_lines, 0, 100_000]) {
                    check(
                        `position of line ${my_line}`, my_page,
                        my_page.sync_to_line(my_line),
                        full_scan_line_position(my_page, my_line)
                    );
                }
            }
        ), { numRuns: 300 });
    });
});
