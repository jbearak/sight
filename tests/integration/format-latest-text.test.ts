import { afterEach, beforeEach, describe, expect, setDefaultTimeout } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
    StreamMessageReader,
    StreamMessageWriter,
    createMessageConnection,
    type MessageConnection,
} from 'vscode-languageserver/node';
import { TextDocument, type TextEdit } from 'vscode-languageserver-textdocument';
import {
    DEFAULT_FORMATTING_OPTIONS,
    for_each_formatter_mode,
    type FormatterMode,
} from '../property/helpers/formatter-test-utils';

/**
 * Formatting replaces the whole document, so it must start from the text
 * the client has now. The parsed copy the server keeps is behind that text
 * for as long as an edit is debounced; formatting that copy undid whatever
 * was typed last. Driven through the real stdio server, because the order
 * of its messages is what these tests are about.
 */

const REPO_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)), '../..'
);
const TEST_URI = 'file:///format-latest-text/a.do';
const FIRST_TEXT = 'forvalues i = 1/3 {\ndisplay `i\'\n}\n';
const END_OF_LINE_2 = { line: 1, character: 11 };
// Each test starts a server, which is slow on a busy machine.
setDefaultTimeout(30_000);

const METHODS = ['textDocument/formatting', 'textDocument/rangeFormatting'];

describe('Formatting right after an edit', () => {
    let the_server: ChildProcessWithoutNullStreams;
    let connection: MessageConnection;
    /** The client's copy of the document. */
    let client_text: TextDocument;
    /** Called for each settings request, before it is answered. */
    let on_settings_request: () => void;
    let settings: Record<string, unknown>;
    /** Resolves when the server has first published for a document. */
    let when_checked: Map<string, () => void>;

    beforeEach(() => {
        the_server = spawn(
            process.execPath,
            [path.join(REPO_ROOT, 'src', 'cli.ts'), '--stdio'],
            { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'] }
        );
        the_server.stderr.resume();
        connection = createMessageConnection(
            new StreamMessageReader(the_server.stdout),
            new StreamMessageWriter(the_server.stdin)
        );
        on_settings_request = () => undefined;
        settings = {};
        connection.onRequest(
            'workspace/configuration',
            (params: { items: unknown[] }) => {
                on_settings_request();
                return params.items.map(() => settings);
            }
        );
        when_checked = new Map();
        connection.onNotification(
            'textDocument/publishDiagnostics',
            (params: { uri: string }) => when_checked.get(params.uri)?.()
        );
        connection.onRequest('client/registerCapability', () => null);
        connection.onRequest('workspace/workspaceFolders', () => null);
        connection.listen();
    });

    afterEach(async () => {
        await connection.sendRequest('shutdown');
        await connection.sendNotification('exit');
        connection.dispose();
        the_server.kill();
    });

    /** Start the server, with a document open and checked. */
    async function open_document(
        mode: FormatterMode, uri = TEST_URI
    ): Promise<void> {
        settings = { formatting: { mode } };
        await connection.sendRequest('initialize', {
            processId: null,
            rootUri: null,
            capabilities: { workspace: { configuration: true } },
        });
        await connection.sendNotification('initialized', {});
        const checked = new Promise<void>(resolve => {
            when_checked.set(uri, resolve);
        });
        void send_open(uri);
        await checked;
    }

    function send_open(uri: string): Promise<void> {
        client_text = TextDocument.create(uri, 'stata', 1, FIRST_TEXT);
        return connection.sendNotification('textDocument/didOpen', {
            textDocument: {
                uri, languageId: 'stata', version: 1, text: FIRST_TEXT,
            },
        });
    }

    function type_text(text: string): void {
        const contentChanges = [{
            range: { start: END_OF_LINE_2, end: END_OF_LINE_2 }, text,
        }];
        client_text = TextDocument.update(
            client_text, contentChanges, client_text.version + 1
        );
        void connection.sendNotification('textDocument/didChange', {
            textDocument: { uri: TEST_URI, version: client_text.version },
            contentChanges,
        });
    }

    /** Ask for formatting, and apply the reply to the client's text. */
    async function format(method: string): Promise<string> {
        const the_edits = await connection.sendRequest<TextEdit[]>(method, {
            textDocument: { uri: TEST_URI },
            options: DEFAULT_FORMATTING_OPTIONS,
            range: { start: { line: 0, character: 0 }, end: END_OF_LINE_2 },
        });
        expect(the_edits.length).toBeGreaterThan(0);
        return TextDocument.applyEdits(client_text, the_edits);
    }

    for (const my_method of METHODS) {
        for_each_formatter_mode(`${my_method} keeps the edit`, async (mode) => {
            await open_document(mode);
            type_text(' "last keys"');
            const my_formatted = await format(my_method);
            expect(my_formatted).toContain('    display `i\' "last keys"');
        });

        for_each_formatter_mode(
            `${my_method} keeps an edit made while it waits for settings`,
            async (mode) => {
                await open_document(mode);
                // Makes the server ask for the settings again.
                await connection.sendNotification(
                    'workspace/didChangeConfiguration', { settings: null }
                );
                type_text(' "last');
                on_settings_request = () => {
                    on_settings_request = () => undefined;
                    type_text(' keys"');
                };
                const my_formatted = await format(my_method);
                expect(my_formatted).toContain('last');
                expect(my_formatted).toContain('keys');
            }
        );
    }

    for_each_formatter_mode('formats a file just opened', async (mode) => {
        await open_document(mode, 'file:///format-latest-text/first.do');
        void send_open(TEST_URI);
        expect(await format(METHODS[0])).toContain('    display `i\'');
    });
});
