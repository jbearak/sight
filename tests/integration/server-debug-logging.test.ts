/**
 * What the server sends as `window/logMessage` with `debug` off and on.
 *
 * The scope resolver logs every cache probe. That detail once went to
 * the client whatever `debug` said: thousands of messages per edit in a
 * linked project. These tests run the real server over in-memory
 * streams and count the messages the client receives, for each way the
 * setting reaches the server and for changes made while it runs.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough, Transform } from 'stream';
import { URI } from 'vscode-uri';
import {
    createConnection,
    createMessageConnection,
    FileChangeType,
    MessageType,
    StreamMessageReader,
    StreamMessageWriter,
    type MessageConnection,
    type NotificationMessage,
    type PublishDiagnosticsParams,
} from 'vscode-languageserver/node';
import { create_server } from '../../src/server-factory';
import { Logger } from '../../src/utils/logger';
import { wait_until } from '../wait-until';

const TEST_TIMEOUT_MS = 30000;
const WAIT_TIMEOUT_MS = 10000;

type ScopedConfig = (scope_uri: string | undefined) => unknown;

interface TestClient {
    connection: MessageConnection;
    /** Everything the server logged, by severity. */
    log_messages: string[];
    warnings: string[];
    /** Messages of the newest diagnostics published, by document. */
    diagnostics: Map<string, string>;
    publish_count: number;
    versions: Map<string, number>;
    /** Make the server's next write fail, as when the reader has gone. */
    break_pipe: () => void;
    failed_writes: number;
    /** Notify past `connection`, which closes when the pipe breaks. */
    notify_directly: (method: string, params: object) => Promise<void>;
}

let tmp_dir = '';
let client: TestClient | undefined;

function file_uri(name: string): string {
    return URI.file(path.join(tmp_dir, name)).toString();
}

function write_file(name: string, the_lines: string[]): void {
    fs.writeFileSync(path.join(tmp_dir, name), the_lines.join('\n') + '\n');
}

/** Start the server on `tmp_dir`, linked to a client over two pipes. */
async function start_client(options: {
    /** Answers `workspace/configuration`; absent, the client cannot. */
    scoped_config?: ScopedConfig;
    initialization_options?: unknown;
} = {}): Promise<TestClient> {
    const to_server = new PassThrough();
    let is_broken = false;
    const to_client = new Transform({
        transform(chunk, _encoding, done) {
            if (is_broken) {
                my_client.failed_writes++;
                done(new Error('write EPIPE'));
            } else {
                done(null, chunk);
            }
        },
    });
    await create_server({
        transport: 'stdio',
        quiet: true,
        connection: createConnection(
            new StreamMessageReader(to_server),
            new StreamMessageWriter(to_client)
        ),
    });
    const connection = createMessageConnection(
        new StreamMessageReader(to_client),
        new StreamMessageWriter(to_server)
    );
    const direct_writer = new StreamMessageWriter(to_server);
    const my_client: TestClient = {
        connection,
        log_messages: [],
        warnings: [],
        diagnostics: new Map(),
        publish_count: 0,
        versions: new Map(),
        break_pipe: () => { is_broken = true; },
        failed_writes: 0,
        notify_directly: (method, params) => {
            const message: NotificationMessage = {
                jsonrpc: '2.0', method, params,
            };
            return direct_writer.write(message);
        },
    };
    client = my_client;
    connection.onNotification(
        'window/logMessage',
        (params: { type: MessageType; message: string }) => {
            const target = params.type <= MessageType.Warning
                ? my_client.warnings : my_client.log_messages;
            target.push(params.message);
        }
    );
    connection.onNotification(
        'textDocument/publishDiagnostics',
        (params: PublishDiagnosticsParams) => {
            my_client.publish_count++;
            my_client.diagnostics.set(
                params.uri,
                params.diagnostics.map(my_item => my_item.message).join('\n')
            );
        }
    );
    connection.onRequest(
        'workspace/configuration',
        (params: { items: Array<{ scopeUri?: string }> }) => Promise.all(
            params.items.map(item => options.scoped_config?.(item.scopeUri))
        )
    );
    connection.onRequest('workspace/workspaceFolders', () => [
        { uri: URI.file(tmp_dir).toString(), name: 'test-ws' },
    ]);
    connection.onRequest('client/registerCapability', () => null);
    connection.onRequest('client/unregisterCapability', () => null);
    connection.listen();
    await connection.sendRequest('initialize', {
        processId: null,
        rootUri: URI.file(tmp_dir).toString(),
        workspaceFolders: null,
        capabilities: {
            workspace: {
                configuration: options.scoped_config !== undefined,
                workspaceFolders: true,
            },
        },
        initializationOptions: options.initialization_options,
    });
    await connection.sendNotification('initialized', {});
    return my_client;
}

async function open_document(
    my_client: TestClient,
    name: string
): Promise<void> {
    const uri = file_uri(name);
    my_client.versions.set(uri, 1);
    await my_client.connection.sendNotification('textDocument/didOpen', {
        textDocument: {
            uri,
            languageId: 'stata',
            version: 1,
            text: fs.readFileSync(path.join(tmp_dir, name), 'utf8'),
        },
    });
    await wait_until(
        () => my_client.diagnostics.has(uri),
        `diagnostics for ${name}`,
        WAIT_TIMEOUT_MS
    );
}

/** Make one edit and return what the server logged until it was done. */
async function logs_for_edit(
    my_client: TestClient,
    name: string
): Promise<string[]> {
    const uri = file_uri(name);
    const version = (my_client.versions.get(uri) ?? 0) + 1;
    my_client.versions.set(uri, version);
    const first = my_client.log_messages.length;
    await my_client.connection.sendNotification('textDocument/didChange', {
        textDocument: { uri, version },
        contentChanges: [{
            range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 0 },
            },
            text: `display "$missing_${version}"\n`,
        }],
    });
    // The undefined macro marks the diagnostics that answer this edit.
    await wait_until(
        () => my_client.diagnostics.get(uri)
            ?.includes(`missing_${version}`) ?? false,
        `diagnostics for edit ${version} of ${name}`,
        WAIT_TIMEOUT_MS
    );
    return my_client.log_messages.slice(first);
}

/** Push a settings change and wait for the revalidation it causes. */
async function change_settings(
    my_client: TestClient,
    settings: unknown
): Promise<void> {
    const before = my_client.publish_count;
    await my_client.connection.sendNotification(
        'workspace/didChangeConfiguration', { settings }
    );
    await wait_until(
        () => my_client.publish_count > before,
        'revalidation after a settings change',
        WAIT_TIMEOUT_MS
    );
}

/** The scope resolver's per-probe detail, as opposed to any other log. */
function resolver_detail(the_messages: string[]): string[] {
    return the_messages.filter(message => /^\[(resolve|get_parsed_file)\]/
        .test(message));
}

describe('server debug logging', () => {
    beforeEach(() => {
        tmp_dir = fs.realpathSync(
            fs.mkdtempSync(path.join(os.tmpdir(), 'server-debug-logging-'))
        );
        write_file('setup.do', ['global project_root "."']);
        write_file('master.do', [
            'include "setup.do"', 'do "first.do"', 'do "second.do"',
        ]);
        write_file('first.do', ['include "setup.do"', 'display "first"']);
        write_file('second.do', ['include "setup.do"', 'do "first.do"']);
    });

    afterEach(async () => {
        try {
            await client?.connection.sendRequest('shutdown');
            client?.connection.dispose();
        } finally {
            client = undefined;
            // create_server silences the process-wide Logger.
            Logger.initialize({
                verbosity: 'info',
                channel: (message: string) => console.debug(message),
            });
            fs.rmSync(tmp_dir, { recursive: true, force: true });
        }
    });

    it('sends no log messages for an edit by default', async () => {
        const my_client = await start_client({ scoped_config: () => ({}) });
        await open_document(my_client, 'first.do');
        expect(await logs_for_edit(my_client, 'first.do')).toEqual([]);
        expect(my_client.log_messages).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('follows workspace/configuration on, off, and on again', async () => {
        let debug = false;
        const my_client = await start_client({
            scoped_config: () => ({ debug }),
        });
        await open_document(my_client, 'first.do');
        for (const my_debug of [true, false, true]) {
            debug = my_debug;
            await change_settings(my_client, null);
            const the_logs = await logs_for_edit(my_client, 'first.do');
            expect(resolver_detail(the_logs).length > 0).toBe(my_debug);
            if (!my_debug) expect(the_logs).toEqual([]);
        }
    }, TEST_TIMEOUT_MS);

    it('follows pushed settings from a client that cannot be asked', async () => {
        const my_client = await start_client({
            initialization_options: { debug: true },
        });
        await open_document(my_client, 'first.do');
        expect(resolver_detail(await logs_for_edit(my_client, 'first.do')))
            .not.toEqual([]);
        await change_settings(my_client, { sight: { debug: false } });
        expect(await logs_for_edit(my_client, 'first.do')).toEqual([]);
        await change_settings(my_client, { sight: { debug: true } });
        expect(resolver_detail(await logs_for_edit(my_client, 'first.do')))
            .not.toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('follows sight.toml as it is edited', async () => {
        const my_client = await start_client({ scoped_config: () => ({}) });
        await open_document(my_client, 'first.do');
        for (const my_debug of [true, false]) {
            const before = my_client.publish_count;
            write_file('sight.toml', [`debug = ${my_debug}`]);
            await my_client.connection.sendNotification(
                'workspace/didChangeWatchedFiles',
                { changes: [{
                    uri: file_uri('sight.toml'),
                    type: FileChangeType.Changed,
                }] }
            );
            await wait_until(
                () => my_client.publish_count > before,
                'revalidation after a sight.toml edit',
                WAIT_TIMEOUT_MS
            );
            const the_logs = await logs_for_edit(my_client, 'first.do');
            expect(resolver_detail(the_logs).length > 0).toBe(my_debug);
        }
    }, TEST_TIMEOUT_MS);

    it('logs while an open document alone has debug on', async () => {
        const my_client = await start_client({
            scoped_config: scope_uri => ({
                debug: scope_uri === file_uri('first.do'),
            }),
        });
        await open_document(my_client, 'second.do');
        expect(await logs_for_edit(my_client, 'second.do')).toEqual([]);
        await open_document(my_client, 'first.do');
        expect(resolver_detail(await logs_for_edit(my_client, 'first.do')))
            .not.toEqual([]);
        await my_client.connection.sendNotification('textDocument/didClose', {
            textDocument: { uri: file_uri('first.do') },
        });
        // The first edit also flushes what the close itself started.
        await logs_for_edit(my_client, 'second.do');
        expect(await logs_for_edit(my_client, 'second.do')).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('ignores a settings answer that a later change replaced', async () => {
        let answer: () => unknown = () => ({ debug: false });
        const my_client = await start_client({
            scoped_config: () => answer(),
        });
        await open_document(my_client, 'first.do');
        let release: (value: unknown) => void = () => { };
        let is_asked = false;
        answer = () => {
            is_asked = true;
            return new Promise(resolve => { release = resolve; });
        };
        await my_client.connection.sendNotification(
            'workspace/didChangeConfiguration', { settings: null }
        );
        await wait_until(() => is_asked, 'the held settings request');
        answer = () => ({ debug: false });
        await change_settings(my_client, null);
        release({ debug: true });
        // Two edits, so the late answer has certainly been read.
        await logs_for_edit(my_client, 'first.do');
        expect(await logs_for_edit(my_client, 'first.do')).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('still sends resolver warnings with debug off', async () => {
        write_file('grandparent.do', ['display "grandparent"']);
        write_file('parent.do', [
            '// @lsp-done-by: "grandparent.do"', 'display "parent"',
        ]);
        write_file('child.do', [
            '// @lsp-done-by: "parent.do"', 'display "child"',
        ]);
        const my_client = await start_client({
            scoped_config: () => ({ crossFile: { maxBackwardDepth: 1 } }),
        });
        await open_document(my_client, 'child.do');
        expect(my_client.warnings.join('\n'))
            .toContain('Maximum backward depth (1) exceeded');
        expect(my_client.log_messages).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('reports file removals and atomic saves only with debug on', async () => {
        let debug = false;
        const my_client = await start_client({
            scoped_config: () => ({ debug }),
        });
        await open_document(my_client, 'first.do');
        const save_atomically = async (): Promise<string[]> => {
            const first = my_client.log_messages.length;
            const uri = file_uri('second.do');
            for (const type of [
                FileChangeType.Deleted, FileChangeType.Created,
            ]) {
                await my_client.connection.sendNotification(
                    'workspace/didChangeWatchedFiles',
                    { changes: [{ uri, type }] }
                );
            }
            await logs_for_edit(my_client, 'first.do');
            return my_client.log_messages.slice(first)
                .filter(message => /^(File|Atomic)/.test(message));
        };
        expect(await save_atomically()).toEqual([]);
        debug = true;
        await change_settings(my_client, null);
        expect(await save_atomically()).toEqual([
            expect.stringContaining('File deletion scheduled'),
            expect.stringContaining('Atomic save detected'),
        ]);
    }, TEST_TIMEOUT_MS);

    // With no log messages, diagnostics are the first write to fail when
    // a client vanishes, and only log messages had a failure handler.
    // That write rejects. It also closes the connection, and from then
    // on the library throws instead.
    it('survives a client that vanishes while edits go on', async () => {
        const my_client = await start_client({ scoped_config: () => ({}) });
        await open_document(my_client, 'first.do');
        const the_rejections: unknown[] = [];
        const on_rejection = (reason: unknown): void => {
            the_rejections.push(reason);
        };
        const edit = (version: number): Promise<void> =>
            my_client.notify_directly('textDocument/didChange', {
                textDocument: { uri: file_uri('first.do'), version },
                contentChanges: [{ text: `display "edit ${version}"\n` }],
            });
        const error_log = spyOn(console, 'error').mockImplementation(() => {});
        const failed_sends = (): number => error_log.mock.calls.filter(
            ([message]) => message === 'Sending diagnostics failed'
        ).length;
        process.on('unhandledRejection', on_rejection);
        try {
            my_client.break_pipe();
            for (const version of [2, 3]) {
                const failed_before = failed_sends();
                await edit(version);
                await wait_until(
                    () => the_rejections.length > 0 ||
                        failed_sends() > failed_before,
                    `edit ${version} to be handled`, WAIT_TIMEOUT_MS
                );
                await new Promise(resolve => setTimeout(resolve, 50));
                expect(the_rejections).toEqual([]);
            }
            // The second one never got as far as the pipe.
            expect(my_client.failed_writes).toBe(1);
        } finally {
            process.off('unhandledRejection', on_rejection);
            error_log.mockRestore();
            // Nobody is left to answer the shutdown request.
            my_client.connection.dispose();
            client = undefined;
        }
    }, TEST_TIMEOUT_MS);
});
