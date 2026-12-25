/**
 * Requests sent right after an edit, against the real server wiring.
 *
 * A request waiting on a pending update starts that update at once and is
 * answered when the document is parsed, before its diagnostics. These tests
 * drive `create_server` over an in-memory JSON-RPC connection, because the
 * guarantees depend on message order: an answer never comes from text older
 * than the last didChange before the request, superseded updates publish
 * nothing, and other files are not revalidated more often than without
 * requests.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { URI } from 'vscode-uri';
import {
    CancellationTokenSource,
    createConnection,
    createProtocolConnection,
    StreamMessageReader,
    StreamMessageWriter,
    type DocumentSymbol,
    type Location,
    type ProtocolConnection,
    type PublishDiagnosticsParams,
} from 'vscode-languageserver/node';
import { DocumentStore } from '../../src/document-store';
import { DiagnosticsProvider } from '../../src/providers/diagnostics';
import { ScopeResolver } from '../../src/scope-resolver';
import { create_server } from '../../src/server-factory';
import { DocumentDebounceManager } from '../../src/utils/debounce-manager';
import { wait_until } from '../wait-until';

const TEST_TIMEOUT_MS = 30_000;
const WAIT_TIMEOUT_MS = 10_000;
// Longer than a burst of edits takes, even on a slow machine
const BURST_WINDOW_MS = 700;

const original_schedule = DocumentDebounceManager.prototype.schedule_validation;
const original_get_diagnostics = DiagnosticsProvider.prototype.get_diagnostics;
const original_update = DocumentStore.prototype.update;
const original_resolve = ScopeResolver.prototype.resolve;

let tmp_dir: string;
let client: ProtocolConnection;
let debounce_manager: DocumentDebounceManager;
let published: PublishDiagnosticsParams[];
/** Diagnostics computations and parses, as `<file name>@<version>`. */
let diagnostics_runs: string[];
let parse_runs: string[];

function uri_of(name: string): string {
    return URI.file(path.join(tmp_dir, name)).toString();
}

function run_name(uri: string, version: number): string {
    return `${path.basename(URI.parse(uri).fsPath)}@${version}`;
}

function open(name: string, text: string): void {
    void client.sendNotification('textDocument/didOpen', {
        textDocument: {
            uri: uri_of(name), languageId: 'stata', version: 1, text,
        },
    });
}

function change(name: string, version: number, text: string): void {
    void client.sendNotification('textDocument/didChange', {
        textDocument: { uri: uri_of(name), version },
        contentChanges: [{ text }],
    });
}

async function symbol_names(name: string): Promise<string[]> {
    const symbols: DocumentSymbol[] = await client.sendRequest(
        'textDocument/documentSymbol',
        { textDocument: { uri: uri_of(name) } }
    );
    return symbols.map((symbol) => symbol.name);
}

/** Wait until no parse, diagnostics run or publish has happened for a while. */
async function wait_for_quiet(): Promise<void> {
    let last_count = -1;
    let quiet_samples = 0;
    await wait_until(() => {
        const count =
            published.length + diagnostics_runs.length + parse_runs.length;
        quiet_samples = count === last_count ? quiet_samples + 1 : 0;
        last_count = count;
        return quiet_samples >= 3;
    }, 'server work to finish', WAIT_TIMEOUT_MS, 150);
}

/** Send edits 2 to 6 faster than the window, with a request after each. */
async function send_burst(
    text_of: (version: number) => string
): Promise<string[][]> {
    debounce_manager.set_debounce_ms(BURST_WINDOW_MS);
    const the_answers: Promise<string[]>[] = [];
    for (let version = 2; version <= 6; version++) {
        change('main.do', version, text_of(version));
        the_answers.push(symbol_names('main.do'));
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return Promise.all(the_answers);
}

/** Text whose only program is named after the version. */
function version_text(version: number): string {
    return `program define p_${version}\nend\n`;
}

beforeEach(async () => {
    tmp_dir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'sight-early-start-'))
    );
    published = [];
    diagnostics_runs = [];
    parse_runs = [];

    DocumentDebounceManager.prototype.schedule_validation = function (
        ...args: Parameters<typeof original_schedule>
    ) {
        debounce_manager = this;
        return original_schedule.apply(this, args);
    };
    DiagnosticsProvider.prototype.get_diagnostics = function (
        ...args: Parameters<typeof original_get_diagnostics>
    ) {
        diagnostics_runs.push(run_name(args[0].uri, args[0].version));
        return original_get_diagnostics.apply(this, args);
    };
    DocumentStore.prototype.update = function (
        ...args: Parameters<typeof original_update>
    ) {
        parse_runs.push(run_name(args[0], args[2]));
        return original_update.apply(this, args);
    };

    const to_server = new PassThrough();
    const to_client = new PassThrough();
    await create_server({
        transport: 'stdio',
        quiet: true,
        connection: createConnection(
            new StreamMessageReader(to_server),
            new StreamMessageWriter(to_client)
        ),
    });
    client = createProtocolConnection(
        new StreamMessageReader(to_client),
        new StreamMessageWriter(to_server)
    );
    client.onRequest('workspace/configuration', (params: {
        items: unknown[];
    }) => params.items.map(() => ({})));
    client.onRequest('workspace/workspaceFolders', () => [
        { uri: URI.file(tmp_dir).toString(), name: 'test' },
    ]);
    client.onRequest('client/registerCapability', () => null);
    client.onNotification('textDocument/publishDiagnostics', (
        params: PublishDiagnosticsParams
    ) => {
        published.push(params);
    });
    client.listen();
    const root_uri = URI.file(tmp_dir).toString();
    await client.sendRequest('initialize', {
        processId: null,
        rootUri: root_uri,
        workspaceFolders: [{ uri: root_uri, name: 'test' }],
        capabilities: {
            workspace: { configuration: true, workspaceFolders: true },
        },
    });
    void client.sendNotification('initialized', {});
});

afterEach(async () => {
    await client.sendRequest('shutdown');
    client.dispose();
    DocumentDebounceManager.prototype.schedule_validation = original_schedule;
    DiagnosticsProvider.prototype.get_diagnostics = original_get_diagnostics;
    DocumentStore.prototype.update = original_update;
    ScopeResolver.prototype.resolve = original_resolve;
    fs.rmSync(tmp_dir, { recursive: true, force: true });
});

describe('Requests right after an edit', () => {
    it('answers from the edit without waiting for the window or diagnostics', async () => {
        open('main.do', version_text(1));
        await wait_for_quiet();
        // A window no test run reaches: only an early start can answer
        debounce_manager.set_debounce_ms(60_000);
        diagnostics_runs = [];

        change('main.do', 2, version_text(2));
        expect(await symbol_names('main.do')).toEqual(['p_2']);
        expect(diagnostics_runs).toEqual([]);

        // Later requests use the parsed state and start nothing
        parse_runs = [];
        expect(await symbol_names('main.do')).toEqual(['p_2']);
        expect(parse_runs).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('parses once more and diagnoses once in a burst of edits', async () => {
        open('main.do', version_text(1));
        await wait_for_quiet();
        diagnostics_runs = [];
        parse_runs = [];

        const the_answers = await send_burst(version_text);
        the_answers.forEach(([name], i) => {
            expect(Number(name.slice(2))).toBeGreaterThanOrEqual(i + 2);
        });
        await wait_for_quiet();
        expect(diagnostics_runs).toEqual(['main.do@6']);
        expect(parse_runs).toEqual(['main.do@2', 'main.do@6']);
    }, TEST_TIMEOUT_MS);

    it('sees a call added by the edit it follows', async () => {
        // other.do is connected to main.do only through their shared helper,
        // which the dependency graph learns from the edit
        fs.writeFileSync(path.join(tmp_dir, 'helper.do'), 'display 1\n');
        fs.writeFileSync(
            path.join(tmp_dir, 'other.do'),
            'do "helper.do"\ndisplay "$shared_value"\n'
        );
        const before = 'global shared_value 1\n';
        fs.writeFileSync(path.join(tmp_dir, 'main.do'), before);
        open('main.do', before);
        await wait_for_quiet();
        debounce_manager.set_debounce_ms(60_000);

        change('main.do', 2, `${before}do "helper.do"\n`);
        const found: Location[] = await client.sendRequest(
            'textDocument/references', {
                textDocument: { uri: uri_of('main.do') },
                position: { line: 0, character: 9 },
                context: { includeDeclaration: true },
            }
        );
        expect(new Set(found.map((location) => location.uri))).toEqual(
            new Set([uri_of('main.do'), uri_of('other.do')])
        );
    }, TEST_TIMEOUT_MS);

    it('does not revalidate other open files for superseded edits', async () => {
        const main_text = (version: number) =>
            `global name_${version} 1\ndo "helper.do"\n`;
        fs.writeFileSync(path.join(tmp_dir, 'main.do'), main_text(1));
        fs.writeFileSync(path.join(tmp_dir, 'helper.do'), 'display 1\n');
        open('main.do', main_text(1));
        open('helper.do', 'display 1\n');
        await wait_for_quiet();
        diagnostics_runs = [];
        parse_runs = [];

        // Every edit renames a global that helper.do inherits
        await send_burst(main_text);
        await wait_until(
            () => diagnostics_runs.includes('helper.do@1'),
            'the dependent file to be revalidated', WAIT_TIMEOUT_MS
        );
        await wait_for_quiet();
        expect([...diagnostics_runs].sort())
            .toEqual(['helper.do@1', 'main.do@6']);
        expect(parse_runs.filter((run) => run === 'helper.do@1'))
            .toHaveLength(1);
    }, TEST_TIMEOUT_MS);

    it('revalidates other files for a change only a superseded edit made', async () => {
        const helper_text = 'display "$renamed_value"\n';
        fs.writeFileSync(path.join(tmp_dir, 'helper.do'), helper_text);
        const main_text = (name: string, tail = '') =>
            `global ${name} 1\ndo "helper.do"\n${tail}`;
        fs.writeFileSync(path.join(tmp_dir, 'main.do'), main_text('old_value'));
        open('main.do', main_text('old_value'));
        open('helper.do', helper_text);
        await wait_for_quiet();
        debounce_manager.set_debounce_ms(BURST_WINDOW_MS);
        published = [];

        // Edit 2 defines the global and is parsed early for the request.
        // Edit 3 replaces it with the same definitions, so it finds no change.
        change('main.do', 2, main_text('renamed_value'));
        await symbol_names('main.do');
        change('main.do', 3, main_text('renamed_value', 'display 1\n'));
        const helper_uri = uri_of('helper.do');
        await wait_until(
            () => published.some((params) => params.uri === helper_uri),
            'the dependent file to be revalidated', WAIT_TIMEOUT_MS
        );
        expect(published.filter((params) => params.uri === helper_uri)
            .at(-1)!.diagnostics).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('revalidates callers when the document closes before its diagnostics', async () => {
        const caller_text = 'do "main.do"\ndisplay "$shared_value"\n';
        fs.writeFileSync(path.join(tmp_dir, 'caller.do'), caller_text);
        const main_path = path.join(tmp_dir, 'main.do');
        fs.writeFileSync(main_path, 'global shared_value 1\n');
        open('main.do', 'global shared_value 1\n');
        open('caller.do', caller_text);
        await wait_for_quiet();
        debounce_manager.set_debounce_ms(BURST_WINDOW_MS);
        published = [];

        const edited = 'global other_value 1\n';
        change('main.do', 2, edited);
        await symbol_names('main.do');
        fs.writeFileSync(main_path, edited);
        void client.sendNotification('textDocument/didClose', {
            textDocument: { uri: uri_of('main.do') },
        });
        const caller_uri = uri_of('caller.do');
        await wait_until(
            () => published.some((params) => params.uri === caller_uri),
            'the caller to be revalidated', WAIT_TIMEOUT_MS
        );
        expect(published.filter((params) => params.uri === caller_uri)
            .at(-1)!.diagnostics).toHaveLength(1);
    }, TEST_TIMEOUT_MS);

    it('resolves the scope once for an edit that renames a symbol', async () => {
        open('main.do', 'global name_1 1\nsummarize i\n');
        await wait_for_quiet();
        let resolver: ScopeResolver | undefined;
        ScopeResolver.prototype.resolve = function (
            ...args: Parameters<typeof original_resolve>
        ) {
            resolver = this;
            return original_resolve.apply(this, args);
        };
        const misses = () => resolver?.get_cache_metrics().scope.misses ?? 0;
        change('main.do', 2, 'global name_2 1\nsummarize i\n');
        await wait_for_quiet();
        const misses_before = misses();
        diagnostics_runs = [];

        change('main.do', 3, 'global name_3 1\nsummarize i\n');
        await client.sendRequest('textDocument/completion', {
            textDocument: { uri: uri_of('main.do') },
            position: { line: 1, character: 11 },
        });
        await wait_until(
            () => diagnostics_runs.length > 0,
            'diagnostics for the edit', WAIT_TIMEOUT_MS
        );
        await wait_for_quiet();
        expect(misses() - misses_before).toBe(1);
    }, TEST_TIMEOUT_MS);

    it('resolves the scope for a request and then for diagnostics', async () => {
        open('main.do', 'display 1\n');
        await wait_for_quiet();
        debounce_manager.set_debounce_ms(20);
        let running = 0;
        let most_running = 0;
        let resolve_count = 0;
        // Slower than the window, as in a file with many callers
        ScopeResolver.prototype.resolve = async function (
            ...args: Parameters<typeof original_resolve>
        ) {
            resolve_count++;
            most_running = Math.max(most_running, ++running);
            await new Promise((resolve) => setTimeout(resolve, 100));
            try {
                return await original_resolve.apply(this, args);
            } finally {
                running--;
            }
        };
        diagnostics_runs = [];

        change('main.do', 2, 'display 2\n');
        await client.sendRequest('textDocument/hover', {
            textDocument: { uri: uri_of('main.do') },
            position: { line: 0, character: 2 },
        });
        await client.sendRequest('textDocument/completion', {
            textDocument: { uri: uri_of('main.do') },
            position: { line: 0, character: 4 },
        });
        await wait_until(
            () => diagnostics_runs.length > 0 && running === 0,
            'diagnostics for the edit', WAIT_TIMEOUT_MS
        );
        expect(resolve_count).toBeGreaterThan(1);
        expect(most_running).toBe(1);
    }, TEST_TIMEOUT_MS);

    it('answers when the document closes while a request waits', async () => {
        open('main.do', version_text(1));
        await wait_for_quiet();
        debounce_manager.set_debounce_ms(BURST_WINDOW_MS);
        published = [];

        change('main.do', 2, version_text(2));
        const answer = symbol_names('main.do');
        void client.sendNotification('textDocument/didClose', {
            textDocument: { uri: uri_of('main.do') },
        });
        expect(await answer).toEqual([]);

        // A new document at the same URI starts clean
        open('main.do', version_text(7));
        expect(await symbol_names('main.do')).toEqual(['p_7']);
        await wait_for_quiet();
        expect(published.filter((params) => params.diagnostics.length > 0))
            .toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('never answers from text older than the request', async () => {
        open('main.do', version_text(1));
        await wait_for_quiet();
        debounce_manager.set_debounce_ms(40);
        let version = 1;

        await fc.assert(fc.asyncProperty(
            fc.array(fc.record({
                action: fc.constantFrom('edit', 'request', 'cancelled'),
                gap_ms: fc.integer({ min: 0, max: 12 }),
            }), { minLength: 1, maxLength: 15 }),
            async (steps) => {
                diagnostics_runs = [];
                const first_version = version;
                const the_answers: Promise<void>[] = [];
                for (const step of steps) {
                    if (step.action === 'edit') {
                        version++;
                        change('main.do', version, version_text(version));
                    } else if (step.action === 'request') {
                        const asked_at = version;
                        the_answers.push(symbol_names('main.do').then(
                            ([name]) => {
                                expect(Number(name.slice(2)))
                                    .toBeGreaterThanOrEqual(asked_at);
                            }
                        ));
                    } else {
                        const source = new CancellationTokenSource();
                        the_answers.push(client.sendRequest(
                            'textDocument/documentSymbol',
                            { textDocument: { uri: uri_of('main.do') } },
                            source.token
                        ).then(() => undefined, () => undefined));
                        source.cancel();
                    }
                    if (step.gap_ms > 0) {
                        await new Promise((resolve) =>
                            setTimeout(resolve, step.gap_ms));
                    }
                }
                await Promise.all(the_answers);
                expect(await symbol_names('main.do'))
                    .toEqual([`p_${version}`]);
                if (version > first_version) {
                    await wait_until(
                        () => diagnostics_runs.at(-1) === `main.do@${version}`,
                        'diagnostics for the last edit', WAIT_TIMEOUT_MS
                    );
                }
                // One run per version at most, and never backwards
                expect(diagnostics_runs).toEqual(
                    [...new Set(diagnostics_runs)].sort((a, b) =>
                        Number(a.split('@')[1]) - Number(b.split('@')[1]))
                );
            }
        ), { numRuns: 25 });
    }, TEST_TIMEOUT_MS);
});
