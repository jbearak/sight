import { describe, expect, it } from 'bun:test';
import { create_empty_symbol_table } from '../../src/analyzer';
import type { DocumentState } from '../../src/document-store';
import { scope_program_macro_writes } from
    '../../src/providers/program-macro-credit';
import type { ResolvedScope } from '../../src/types';
import { create_real_document_state } from '../test-context-helper';

/**
 * The scope resolver keeps up to 1,000 resolved scopes. The macro
 * writes computed for a scope must be reused while the document is
 * open, and must not keep the document once it is closed.
 */

const SETTER_TEXT = [
    'program define setter',
    '    c_local result 1',
    'end',
    'setter',
    '',
].join('\n');

function create_resolved_scope(): ResolvedScope {
    return {
        chain: [],
        symbols: create_empty_symbol_table(),
        out_of_scope_symbols: [],
        diagnostics: [],
        has_directives: false,
        has_auto_parents: false,
        is_standalone: false,
        scan_complete_at_resolve_time: true,
    };
}

describe('scope_program_macro_writes', () => {
    it('reuses the writes of one document, scope and workspace', () => {
        const document = create_real_document_state(SETTER_TEXT);
        const other_document = create_real_document_state('display 1\n');
        const scope = create_resolved_scope();
        const workspace_symbols = create_empty_symbol_table();

        const writes = scope_program_macro_writes(
            document, scope, workspace_symbols);
        expect([...writes.locals.keys()]).toEqual(['result']);
        expect(scope_program_macro_writes(document, scope, workspace_symbols))
            .toBe(writes);

        // Another document sharing the scope has its own writes, and
        // does not displace the first document's.
        expect(scope_program_macro_writes(
            other_document, scope, workspace_symbols).locals.size).toBe(0);
        expect(scope_program_macro_writes(document, scope, workspace_symbols))
            .toBe(writes);

        // A new scope or workspace snapshot computes them again.
        expect(scope_program_macro_writes(
            document, create_resolved_scope(), workspace_symbols))
            .not.toBe(writes);
        expect(scope_program_macro_writes(
            document, scope, create_empty_symbol_table())).not.toBe(writes);
    });

    it('lets a closed document go while its scope stays cached', () => {
        const DOCUMENT_COUNT = 40;
        const the_scopes: ResolvedScope[] = [];
        const the_documents: Array<WeakRef<DocumentState>> = [];
        const visit_document = (): void => {
            const document = create_real_document_state(SETTER_TEXT);
            const scope = create_resolved_scope();
            scope_program_macro_writes(document, scope);
            the_scopes.push(scope);
            the_documents.push(new WeakRef(document));
        };
        for (let i = 0; i < DOCUMENT_COUNT; i++) {
            visit_document();
        }
        // A WeakRef holds its target until the current job ends.
        return Promise.resolve().then(() => {
            Bun.gc(true);
            const collected_count = the_documents
                .filter((my_ref) => my_ref.deref() === undefined).length;
            expect(the_scopes.length).toBe(DOCUMENT_COUNT);
            // The collector is conservative, so allow a few survivors.
            expect(collected_count).toBeGreaterThan(DOCUMENT_COUNT / 2);
        });
    });
});
