/**
 * A bare LSP client for tests of the real stdio server in a process of
 * its own: its transport, and what ends it.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)), '../..'
);
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'cli.ts');
const WAIT_MS = 20000;

export interface Published {
    uri: string;
    messages: string[];
}

export interface StdioClient {
    proc: ChildProcessWithoutNullStreams;
    published: Published[];
    send(message: unknown): void;
    /** The first publication from index `from` on that matches. */
    wait_for(
        from: number, matches: (my_published: Published) => boolean
    ): Promise<Published>;
    /** Send a request and wait for its result. */
    request(method: string, params?: unknown): Promise<unknown>;
    exit_code: Promise<number | null>;
    /** Everything the server wrote to stderr so far. */
    stderr(): string;
    /** Methods the server has requested. */
    requested: string[];
    /** Answers to give in place of the default; a rejection is an error. */
    answers: Map<string, () => Promise<unknown>>;
}

/** Start the server from source and connect to its stdin and stdout. */
export function start_stdio_client(): StdioClient {
    const proc = spawn(process.execPath, [CLI_ENTRY, '--stdio'], {
        cwd: REPO_ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    const published: Published[] = [];
    const requested: string[] = [];
    const answers = new Map<string, () => Promise<unknown>>();
    let stderr = '';
    const the_waiters: Array<() => void> = [];
    const the_pending = new Map<number, (result: unknown) => void>();
    let next_id = 1;
    let buffer: Buffer = Buffer.alloc(0);

    const send = (message: unknown): void => {
        const body = JSON.stringify(message);
        proc.stdin.write(
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
        );
    };
    const handle = (message: Record<string, unknown>): void => {
        const params = message['params'] as Record<string, unknown>;
        if (message['method'] === 'textDocument/publishDiagnostics') {
            const diagnostics = params['diagnostics'] as
                Array<{ message: string }>;
            published.push({
                uri: params['uri'] as string,
                messages: diagnostics.map(my_item => my_item.message),
            });
            for (const my_waiter of the_waiters.splice(0)) {
                my_waiter();
            }
        } else if (
            message['id'] !== undefined
            && typeof message['method'] === 'string'
        ) {
            // A request from the server.
            const { id } = message;
            requested.push(message['method']);
            const answer = answers.get(message['method']);
            if (answer) {
                void answer().then(
                    result => send({ jsonrpc: '2.0', id, result }),
                    (error: Error) => send({
                        jsonrpc: '2.0', id,
                        error: { code: -32601, message: error.message },
                    })
                );
                return;
            }
            // By default, answer with nothing set.
            const items = params?.['items'];
            send({
                jsonrpc: '2.0',
                id: message['id'],
                result: Array.isArray(items) ? items.map(() => null) : null,
            });
        } else if (typeof message['id'] === 'number') {
            the_pending.get(message['id'])?.(message['result']);
            the_pending.delete(message['id']);
        }
    };
    proc.stdout.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
            const header_end = buffer.indexOf('\r\n\r\n');
            if (header_end < 0) {
                return;
            }
            const header = buffer.subarray(0, header_end).toString('utf8');
            const length = Number(/Content-Length: (\d+)/.exec(header)?.[1]);
            const body_start = header_end + 4;
            if (buffer.length < body_start + length) {
                return;
            }
            const body = buffer.subarray(body_start, body_start + length);
            buffer = buffer.subarray(body_start + length);
            handle(JSON.parse(body.toString('utf8')));
        }
    });
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk; });

    const wait_for = async (
        from: number, matches: (my_published: Published) => boolean
    ): Promise<Published> => {
        const deadline = Date.now() + WAIT_MS;
        for (;;) {
            const found = published.slice(from).find(matches);
            if (found) {
                return found;
            }
            const remaining_ms = deadline - Date.now();
            if (remaining_ms <= 0) {
                throw new Error(
                    'No matching publication. Got: '
                    + JSON.stringify(published.slice(from))
                );
            }
            await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, remaining_ms);
                the_waiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
    };
    const request = (method: string, params?: unknown): Promise<unknown> => {
        const id = next_id++;
        return new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error(`No reply to ${method}`)), WAIT_MS
            );
            void exit_code.then(code => {
                clearTimeout(timer);
                reject(new Error(`Exit ${code} before a reply to ${method}`));
            });
            the_pending.set(id, result => {
                clearTimeout(timer);
                resolve(result);
            });
            send({ jsonrpc: '2.0', id, method, params });
        });
    };
    const exit_code = new Promise<number | null>(resolve => {
        proc.on('exit', code => resolve(code));
    });
    return {
        proc, published, send, wait_for, request, exit_code,
        stderr: () => stderr, requested, answers,
    };
}
