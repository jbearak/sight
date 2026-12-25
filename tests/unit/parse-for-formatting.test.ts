import { describe, expect } from 'bun:test';
import { DocumentStore } from '../../src/document-store';
import {
    CodeFormatter,
    parse_for_formatting,
} from '../../src/providers/formatter';
import {
    create_formatter_config,
    DEFAULT_FORMATTING_OPTIONS,
    for_each_formatter_mode,
} from '../property/helpers/formatter-test-utils';

/**
 * Right after an edit the formatter gets its own parse of the text, not
 * the document store's. Both must give the same result.
 */
const THE_SOURCES: Record<string, string> = {
    'a Mata block':
        'if 1 {\nmata:\nx = (1,\n    2)\n  y = x\'\nend\ndi 2\n}\n',
    'inline Mata': 'foreach v of varlist a b {\nmata: st_view(X=., ., "`v\'")\n}\n',
    'a Python block':
        'if 1 {\ndi 1\n}\npython:\nif True:\n  print("a")\nend\nif 2 {\ndi 1\n}\n',
    'a semicolon delimiter':
        '#delimit ;\nif 1 {;\ndi 1\n+ 2; // note\n};\n#delimit cr\nif 1 {\ndi 1\n}\n',
    'an unclosed block': 'if 1 {\ndi 1\nforvalues i = 1/2 {\ndi 2\n',
    'an empty file': '',
};

describe('parse_for_formatting', () => {
    for (const [my_name, my_source] of Object.entries(THE_SOURCES)) {
        for_each_formatter_mode(`formats ${my_name} as stored`, async (mode) => {
            const store = new DocumentStore();
            await store.open('file:///a.do', my_source, 1);
            const format = (document: ReturnType<typeof parse_for_formatting>) =>
                new CodeFormatter().format(
                    document,
                    DEFAULT_FORMATTING_OPTIONS,
                    create_formatter_config(mode)
                );
            const the_edits = format(parse_for_formatting(my_source));
            expect(the_edits).toHaveLength(1);
            expect(the_edits).toEqual(format(store.get('file:///a.do')!));
        });
    }
});
