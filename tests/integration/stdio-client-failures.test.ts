import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { URI } from 'vscode-uri';
import { wait_until } from '../wait-until';
import { start_stdio_client, type StdioClient } from './stdio-client';

/**
 * The server outlives a client that refuses its requests, and ends when
 * the client stops reading. Driven through the real process, because
 * what went wrong was its end: a refusal crashed it, and with nobody
 * reading it ran on, logging its own failed writes without a pause.
 */

const TEST_TIMEOUT_MS = 60000;
const WAIT_TIMEOUT_MS = 10000;
/** More than a server that has crashed takes to exit. */
const CRASH_MS = 500;

const FOLDERS = 'workspace/workspaceFolders';
const refuse = async (): Promise<never> => {
    throw new Error('Method not found');
};

describe('stdio server: a client that fails', () => {
    let temp_dir: string;
    let client: StdioClient;

    /** The URI of one of two folders, each with a program of its name. */
    const folder_uri = (name: 'first' | 'second'): string =>
        URI.file(path.join(temp_dir, name)).toString();

    beforeEach(() => {
        temp_dir = fs.mkdtempSync(
            path.join(fs.realpathSync(os.tmpdir()), 'client-failures-')
        );
        for (const my_name of ['first', 'second']) {
            fs.mkdirSync(path.join(temp_dir, my_name));
            fs.writeFileSync(
                path.join(temp_dir, my_name, 'programs.do'),
                `program define ${my_name}_program\nend\n`
            );
        }
        client = start_stdio_client();
    });
    afterEach(async () => {
        client.proc.kill();
        await client.exit_code;
        fs.rmSync(temp_dir, { recursive: true, force: true });
    });

    const notify = (method: string, params: unknown): void =>
        client.send({ jsonrpc: '2.0', method, params });

    async function initialize(): Promise<void> {
        await client.request('initialize', {
            processId: process.pid,
            rootUri: folder_uri('first'),
            capabilities: {
                workspace: {
                    configuration: true,
                    workspaceFolders: true,
                    didChangeWatchedFiles: { dynamicRegistration: true },
                },
            },
        });
        notify('initialized', {});
    }

    const is_indexed = async (name: 'first' | 'second'): Promise<boolean> =>
        JSON.stringify(await client.request(
            'workspace/symbol', { query: `${name}_program` }
        )).includes(folder_uri(name));

    async function wait_until_indexed(
        name: 'first' | 'second'
    ): Promise<void> {
        const deadline = Date.now() + WAIT_TIMEOUT_MS;
        while (!await is_indexed(name)) {
            if (Date.now() > deadline) throw new Error(`${name} not indexed`);
            await Bun.sleep(20);
        }
    }

    const change_folders = (): void => notify(
        'workspace/didChangeWorkspaceFolders',
        { event: { added: [], removed: [] } }
    );

    async function wait_for_folder_requests(count: number): Promise<void> {
        await wait_until(
            () => client.requested.filter(my_method =>
                my_method === FOLDERS).length === count,
            'the server to ask for the folders', WAIT_TIMEOUT_MS
        );
    }

    /** Its status if the server ends within `time_ms`. */
    const exit_within = (time_ms: number): Promise<unknown> => Promise.race([
        client.exit_code, Bun.sleep(time_ms).then(() => 'still running'),
    ]);

    /**
     * Bun reports a crash at once, but the process ends only when
     * something wakes it, and may answer that first.
     */
    async function expect_running(): Promise<void> {
        // The answer under test goes out before the request.
        await Bun.sleep(0);
        await client.request('workspace/symbol', { query: 'wake up' });
        expect(await exit_within(CRASH_MS)).toBe('still running');
    }

    for (const my_method of [FOLDERS, 'client/registerCapability']) {
        it(`starts though the client refuses ${my_method}`, async () => {
            client.answers.set(my_method, refuse);
            await initialize();
            await wait_until_indexed('first');
            expect(client.requested).toContain(my_method);
            await expect_running();
        }, TEST_TIMEOUT_MS);
    }

    it('keeps its folders when the client refuses to list new ones', async () => {
        await initialize();
        await wait_until_indexed('first');
        client.answers.set(FOLDERS, refuse);
        change_folders();
        await wait_for_folder_requests(2);
        await expect_running();
        expect(await is_indexed('first')).toBe(true);
    }, TEST_TIMEOUT_MS);

    it('keeps newer folders when an earlier refusal comes late', async () => {
        const late = Promise.withResolvers<never>();
        client.answers.set(FOLDERS, () => late.promise);
        await initialize();
        await wait_for_folder_requests(1);
        client.answers.set(FOLDERS, async () => [
            { uri: folder_uri('second'), name: 'second' },
        ]);
        change_folders();
        await wait_until_indexed('second');
        late.reject(new Error('Method not found'));
        await expect_running();
        expect(await is_indexed('second')).toBe(true);
        expect(await is_indexed('first')).toBe(false);
    }, TEST_TIMEOUT_MS);

    it('ends when nobody reads its output', async () => {
        await initialize();
        await wait_until_indexed('first');
        // Its input stays open: only that used to end the server.
        client.proc.stdout.destroy();
        const uri = URI.file(path.join(temp_dir, 'main.do')).toString();
        notify('textDocument/didOpen', { textDocument: {
            uri, languageId: 'stata', version: 1, text: 'display "$x"\n',
        } });
        expect(await exit_within(WAIT_TIMEOUT_MS)).toBe(1);
        expect(client.stderr().length).toBeLessThan(10_000);
    }, TEST_TIMEOUT_MS);
});
