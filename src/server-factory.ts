/**
 * Server factory for creating LSP server instances with different transports.
 * Supports stdio (for standalone/CLI usage) and Node IPC (for VS Code).
 */

import {
    createConnection,
    TextDocuments,
    ProposedFeatures,
    DidChangeConfigurationNotification,
    DidChangeWatchedFilesNotification,
    Connection,
    type ConnectionOptions,
    type MessageWriter,
    IPCMessageReader,
    IPCMessageWriter,
    StreamMessageReader,
    StreamMessageWriter,
    WatchKind,
    type CancellationToken,
    type Disposable,
    type FileSystemWatcher,
    type PublishDiagnosticsParams,
} from 'vscode-languageserver/node';

import { TextDocument } from 'vscode-languageserver-textdocument';
import { DocumentStore } from './document-store';
import { DiagnosticsProvider } from './providers/diagnostics';
import { CompletionProvider } from './providers/completion';
import { HoverProvider } from './providers/hover';
import { DefinitionProvider } from './providers/definition';
import { ReferencesProvider } from './providers/references';
import { SymbolProvider } from './providers/symbols';
import { CodeFormatter } from './providers/formatter';
import { command_database } from './command-database';
import { StataLSPConfig } from './types';
import type { DeepPartial } from './config-file';
import {
    deep_merge_config,
    discover_and_load_project_config,
    map_public_config_to_partial_config,
    PROJECT_CONFIG_FILE,
    STALE_JSON_CONFIG_FILE,
    type LoadedProjectConfig,
} from './config-file';
import { WorkspaceIndexer } from './indexer';
import { ScopeResolver, scope_resolver_config_for } from './scope-resolver';
import { ForwardScopeResolver } from './forward-scope-resolver';
import { DocumentDebounceManager } from './utils/debounce-manager';
import { validate_comment_formatting_config } from './utils/config-validator';
import { error_message } from './utils/error-message';
import { RenameHandler } from './utils/file-rename-handler';
import { ClientUriSpelling } from './utils/client-uri-spelling';
import { Logger } from './utils/logger';
import {
    create_turn_memo_resolve_fs,
    is_resolvable_static_call,
} from './utils/file-path-utils';
import { DependencyGraph } from './dependency-graph';
import { URI } from 'vscode-uri';
import { canonical_fs_path, uri_to_fs_path } from './utils/fs-path';
import * as fs from 'fs';
import * as path from 'path';
import {
    create_gitignore_matcher,
    type GitignoreWatchDirectory,
} from './utils/gitignore-matcher';
import { discover_stata_ado_paths } from './utils/stata-install-paths';
import {
    DIAGNOSTIC_RESOURCES_CHANGED_NOTIFICATION,
    diagnostic_uri_set_changes,
    diagnostic_uris_from_initialization_options,
    diagnostic_uris_from_notification,
    same_diagnostic_uri_set,
    settings_initialization_options,
} from './diagnostic-resources';

// Import cache directly so it gets bundled into the binary
import embedded_cache_raw from './command-database/caches/v18.json' with { type: 'json' };
import type { CommandCache } from './command-database/types';
const embedded_cache = embedded_cache_raw as CommandCache;

import {
    HandlerDependencies,
    ServerCapabilities,
    DEFAULT_SETTINGS,
    create_initialize_handler,
    create_initialized_handler,
    create_completion_handler,
    create_completion_resolve_handler,
    create_hover_handler,
    create_definition_handler,
    create_references_handler,
    create_document_symbol_handler,
    create_workspace_symbol_handler,
    create_formatting_handler,
    create_range_formatting_handler,
    create_shutdown_handler,
    create_exit_handler,
    create_did_change_watched_files_handler,
    create_execute_command_handler,
    create_get_working_directory_handler,
    create_resolve_sthlp_file_handler,
    create_resolve_findalias_handler,
    create_expand_includes_handler,
    create_shared_ihlp_resolver,
    ResolveSthlpFileHandler,
} from './server-handlers';

import type { TransportType } from './cli';

/**
 * Options for creating the server.
 */
export interface ServerOptions {
    transport: TransportType;
    quiet?: boolean;
    log_channel?: (msg: string) => void;
    /**
     * Test-only injection seam: when provided, this connection is used
     * instead of creating a transport connection, so handler-level
     * integration tests can capture the real registered LSP handlers
     * (e.g. the onDidClose disk re-sync wiring, issue #287) and drive
     * them without a live client process. Production entry points
     * (cli.ts, server.ts) never set this.
     */
    connection?: Connection;
}

/**
 * Create an LSP connection based on transport type. Incoming `file:`
 * URIs are put in one spelling before any handler runs, and outgoing
 * ones go back in the client's own spelling for a document it opened
 * (see utils/client-uri-spelling).
 */
function create_transport_connection(transport: TransportType): Connection {
    const client_uri_spelling = new ClientUriSpelling();
    let shutdown_received = false;
    const connection_options: ConnectionOptions = {
        messageStrategy: {
            handleMessage: (message, next) => {
                if (
                    'method' in message && message.method === 'shutdown'
                    // A request; a notification is not a shutdown.
                    && 'id' in message
                ) {
                    shutdown_received = true;
                }
                client_uri_spelling.handle_incoming(message);
                next(message);
            },
        },
    };
    const restore_spellings = <T extends MessageWriter>(writer: T): T => {
        const write = writer.write.bind(writer);
        writer.write = (message) =>
            write(client_uri_spelling.handle_outgoing(message));
        return writer;
    };
    // The Node IPC entry point (server.ts) lets the command line pick
    // another transport, as the library does: `--stdio`, a socket or
    // a pipe.
    const has_ipc_flag = process.argv.includes('--node-ipc');
    const use_stdio = transport === 'stdio'
        || (!has_ipc_flag && process.argv.includes('--stdio'));
    if (use_stdio) {
        // Given a reader and a writer, the library no longer exits
        // when the client closes the input, as it does for a bare
        // stream; do that here.
        const exit_with_client = (): void => {
            process.exit(shutdown_received ? 0 : 1);
        };
        process.stdin.on('end', exit_with_client);
        process.stdin.on('close', exit_with_client);
        const reader = new StreamMessageReader(process.stdin);
        const writer = restore_spellings(
            new StreamMessageWriter(process.stdout)
        );
        // Nor can it serve a client that has stopped reading. The
        // library waits for stdout to close, which Bun never reports,
        // and meanwhile logs each failed write with another write. Only
        // the write itself fails in every runtime: Bun 1.3 sends no
        // `error` either.
        const write = writer.write.bind(writer);
        writer.write = async (message) => {
            try {
                await write(message);
            } catch (error) {
                // A failed write has a code. A message that can't be
                // encoded has none.
                if ((error as NodeJS.ErrnoException).code !== undefined) {
                    exit_with_client();
                }
                throw error;
            }
        };
        return transport === 'stdio'
            // Standalone usage
            ? createConnection(reader, writer, connection_options)
            : createConnection(
                ProposedFeatures.all, reader, writer, connection_options
            );
    }
    if (!has_ipc_flag) {
        // A socket or a pipe named on the command line (or nothing,
        // which the library reports). Replies there keep the
        // server's spelling.
        return createConnection(ProposedFeatures.all, connection_options);
    }
    // Node IPC transport for VS Code
    return createConnection(
        ProposedFeatures.all,
        new IPCMessageReader(process),
        restore_spellings(new IPCMessageWriter(process)),
        connection_options
    );
}

export interface NonCapabilitySettingsSources {
    init_options_config?: unknown;
    last_client_settings?: unknown;
    project_file_config?: DeepPartial<StataLSPConfig>;
    log_warning?: (message: string) => void;
}

function map_public_settings(
    raw: unknown,
    log_warning?: (message: string) => void
): DeepPartial<StataLSPConfig> {
    return map_public_config_to_partial_config(raw, (warning) => {
        log_warning?.(warning.message);
    });
}

export function select_pushed_client_settings(settings: unknown): unknown {
    const change_settings = settings && typeof settings === 'object'
        ? settings as Record<string, unknown>
        : undefined;
    // Unwrap a `sight` wrapper when the key is present (even if its
    // value is undefined) rather than `?? settings`: for
    // `{ sight: undefined }` the latter would feed the whole wrapper
    // back to the mapper and trip an unknown-top-level-key warning.
    if (change_settings && 'sight' in change_settings) {
        return change_settings['sight'];
    }
    return settings;
}

export function build_non_capability_settings_from_sources(
    sources: NonCapabilitySettingsSources
): StataLSPConfig {
    // Unwrap a `{ sight: {...} }` wrapper from raw init options via the
    // same helper the client layer's callers use, so the
    // `{ sight: undefined }` edge has one implementation rather than a
    // divergent inline `?? init_options_config`.
    const init_partial = map_public_settings(
        select_pushed_client_settings(sources.init_options_config),
        sources.log_warning
    );
    const client_partial = deep_merge_config(
        init_partial,
        map_public_settings(
            sources.last_client_settings,
            sources.log_warning
        )
    );
    const merged_partial = deep_merge_config(
        client_partial,
        sources.project_file_config || {}
    );
    return validate_comment_formatting_config(
        merged_partial,
        sources.log_warning
    );
}

/**
 * Resolve effective settings for a single document scope from the live
 * `workspace/configuration` (getConfiguration) result.
 *
 * The live result is the client layer: it is unwrapped (so a client
 * that still wraps a `section: 'sight'` response as `{ sight: {...} }`
 * is handled — a no-op for the spec-conformant bare subtree) and then
 * mapped + merged with init options and project config via the shared
 * builder. Extracted from the get_document_settings closure so the
 * unwrap + public->internal mapping + precedence are behaviorally
 * testable without a live server connection.
 */
export function resolve_scoped_client_settings(
    live_config: unknown,
    sources: Omit<NonCapabilitySettingsSources, 'last_client_settings'>
): StataLSPConfig {
    return build_non_capability_settings_from_sources({
        ...sources,
        last_client_settings: select_pushed_client_settings(live_config),
    });
}

/**
 * Identify settings that require rebuilding indexed files or caller edges.
 * Severities, formatting, completion, and debug only require revalidation.
 * The inherited-working-directory walk uses `max_backward_depth` to key
 * closed-file callee edges, so changing that depth requires reindexing (#218).
 *
 * `backward_dependencies` is excluded: rescanning would reuse content-keyed
 * cached parses without rerunning their registration side effect (#286).
 * Switching from explicit to auto mode instead upgrades registration on cache
 * hits and later parse/commit operations. Switching to explicit mode leaves
 * old auto edges until the next parse; these can cause extra revalidation but
 * cannot suppress a diagnostic incorrectly.
 *
 * Project reloads and runtime settings changes compare this signature of the
 * merged configuration against one `last_applied_indexing_signature` (#223).
 */
export function indexing_affecting_signature(
    config: DeepPartial<StataLSPConfig> | undefined
): string {
    return JSON.stringify({
        adoPaths: config?.adoPaths ?? null,
        exclude: config?.exclude ?? null,
        respectGitignore: config?.workspace?.respectGitignore ?? true,
        indexWorkspace: config?.indexWorkspace ?? null,
        index_workspace: config?.cross_file?.index_workspace ?? null,
        max_indexed_files: config?.cross_file?.max_indexed_files ?? null,
        maxFileSizeBytes: config?.indexing?.maxFileSizeBytes ?? null,
        max_backward_depth: config?.cross_file?.max_backward_depth ?? null,
    });
}

/**
 * Create and start the LSP server with the specified options.
 */
export async function create_server(options: ServerOptions): Promise<void> {
    const { transport, quiet, log_channel } = options;

    // Create connection based on transport type (tests may inject one)
    const connection =
        options.connection ?? create_transport_connection(transport);

    // Create a simple text document manager
    const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);

    // Document store for managing parsed state
    const document_store = new DocumentStore();

    // Debounce manager for batching rapid document changes
    const debounce_manager = new DocumentDebounceManager();

    // Provider instances (initialized after connection is established)
    let diagnostics_provider: DiagnosticsProvider | null = null;
    let completion_provider: CompletionProvider | null = null;
    let hover_provider: HoverProvider | null = null;
    let definition_provider: DefinitionProvider | null = null;
    let references_provider: ReferencesProvider | null = null;
    let symbol_provider: SymbolProvider | null = null;
    let formatter_provider: CodeFormatter | null = null;
    let workspace_indexer: WorkspaceIndexer | null = null;
    let scope_resolver: ScopeResolver | null = null;
    let forward_scope_resolver: ForwardScopeResolver | null = null;
    let dependency_graph: DependencyGraph | null = null;
    let rename_handler: RenameHandler | null = null;
    let resolve_sthlp_handler: ResolveSthlpFileHandler | null = null;

    // Maximum revalidation cascade depth to prevent A→B→C→A loops
    const MAX_REVALIDATION_DEPTH = 5;

    // Cancellation tokens for pending callee revalidations
    const pending_revalidations: Map<string, { cancelled: boolean }> = new Map();

    // Revalidations of other files that a document's updates called for, held
    // until its diagnostics are due. A superseded update leaves its own for
    // the next one, which compares with the superseded state and would not
    // find them again.
    const held_revalidations: Map<string, (() => void)[]> = new Map();

    // Track last changed URI for active-document prioritization
    let last_changed_uri: string | undefined = undefined;

    // Track client capabilities
    let server_capabilities: ServerCapabilities = {
        has_snippet_support: false,
        has_configuration_capability: false,
        has_workspace_folder_capability: false,
        has_watched_files_dynamic_registration_capability: false,
        has_diagnostic_related_information_capability: false,
    };

    // Configuration settings
    let global_settings: StataLSPConfig = DEFAULT_SETTINGS;
    const document_settings: Map<string, Thenable<StataLSPConfig>> = new Map();
    // Keys of `document_settings` whose resolved settings turn `debug` on.
    const debug_scopes: Set<string> = new Set();

    // Shared project config loaded from sight.toml.
    let project_file_config: DeepPartial<StataLSPConfig> | undefined = undefined;
    let project_config_candidate_dirs: string[] = [];
    let active_workspace_roots: string[] = [];
    let project_config_watch_registration: Disposable | undefined = undefined;
    let gitignore_watch_registration: Disposable | undefined;
    let gitignore_watch_seq = 0;
    let gitignore_watch_directories: readonly GitignoreWatchDirectory[] = [];
    let gitignore_refresh_pending = false;
    let gitignore_refresh_scheduled = false;
    let gitignore_change_seq = 0;
    let workspace_indexing_seq = 0;
    // Requests for the client's folders, and the newest one answered.
    let folder_request_count = 0;
    let folder_request_in_use = 0;

    // Single source of truth for "which indexing-affecting settings are
    // currently reflected in the workspace index" (#223). Compared on both
    // the sight.toml reload path and the runtime onDidChangeConfiguration
    // path to decide whether a full teardown + re-scan is needed. Written
    // only by `configure_workspace_indexing`. Initialized to the empty
    // string: a real `indexing_affecting_signature` is always a JSON object
    // string, so the empty-string sentinel can never collide with one, and
    // any comparison made before the first index is established reads as
    // "changed" (the safe outcome). The initial scan itself is
    // unconditional (via `refresh_workspace_state` ->
    // `configure_workspace_indexing`), so no first scan is ever skipped.
    let last_applied_indexing_signature = '';

    // Monotonic counter giving a latest-wins guard for runtime config
    // changes. Bumped synchronously on every onDidChangeConfiguration
    // event; the async capability-mode handler applies its settings only if
    // it is still the latest, so two rapid events cannot write the signature
    // / start scans out of order. (Indexer scan state is separately
    // protected by the indexer's own scan_generation guard.)
    let config_change_seq = 0;

    // Initialization options config
    let init_options_config: unknown = undefined;
    // Undefined preserves ordinary LSP didOpen behavior for non-Sight clients;
    // an explicit empty set means no editor resource currently owns Problems.
    let editor_diagnostic_uris: Set<string> | undefined = undefined;
    let shutdown_requested = false;

    // Most recent client-pushed `sight` settings from didChangeConfiguration,
    // for clients without `workspace/configuration` capability. Retained so the
    // merged global_settings can be rebuilt when project config or folders
    // change without waiting for another didChangeConfiguration notification.
    let last_client_settings: unknown = undefined;

    // Root URI from initialize params (fallback for clients without
    // workspaceFolders support, e.g., Claude Code, Neovim single-file)
    let init_root_uri: string | null = null;

    const log_config_warning = (message: string): void => {
        connection.console.log(`Configuration warning: ${message}`);
    };

    /**
     * Publish diagnostics. When the client has gone, the write rejects,
     * which would crash the server if nothing handled it. That closes the
     * connection, and later calls throw instead.
     */
    function send_diagnostics(params: PublishDiagnosticsParams): void {
        (async () => connection.sendDiagnostics(params))().catch(() => {
            console.error('Sending diagnostics failed');
        });
    }

    function diagnostics_publish_allowed(uri: string): boolean {
        return editor_diagnostic_uris?.has(uri) ?? true;
    }

    function update_editor_diagnostic_uris(next: Set<string>): void {
        // Focus and visibility events commonly repeat the same full snapshot.
        // Avoid walking every LSP-open model when policy did not change.
        if (same_diagnostic_uri_set(editor_diagnostic_uris, next)) {
            return;
        }
        // Replace policy before lifecycle transitions: every concurrently
        // resumed validation observes the new eligibility synchronously.
        const previous = editor_diagnostic_uris;
        editor_diagnostic_uris = next;
        if (!diagnostics_provider) {
            return;
        }

        if (previous === undefined) {
            // The fallback policy allowed every didOpen document. This one-time
            // transition is the only case that requires an all-documents scan.
            for (const document of documents.all()) {
                if (!next.has(document.uri)) {
                    diagnostics_provider.on_document_hidden(document.uri);
                }
            }
            return;
        }

        const changes = diagnostic_uri_set_changes(previous, next);
        for (const uri of changes.removed) {
            const document = documents.get(uri);
            if (document) {
                diagnostics_provider.on_document_hidden(
                    document.uri
                );
            }
        }
        for (const uri of changes.added) {
            const document = documents.get(uri);
            if (document) {
                diagnostics_provider.on_document_opened(
                    document.uri,
                    document.version
                );
                // A background-open model does not emit another didOpen when
                // its tab appears, so explicitly run the normal pipeline.
                void validate_text_document(document);
            }
        }
    }

    function log_project_config_warnings(loaded: LoadedProjectConfig): void {
        for (const my_warning of loaded.warnings) {
            connection.console.log(
                `Project config warning: ${my_warning.message}`
            );
        }
        if (loaded.kind === 'load-failed') {
            connection.console.log(`Project config warning: ${loaded.error}`);
        }
    }

    function apply_loaded_project_config(loaded: LoadedProjectConfig): void {
        log_project_config_warnings(loaded);
        if (loaded.kind === 'none') {
            // Config genuinely absent: drop any prior project layer. (When no
            // config exists, candidate_dirs spans every ancestor up to
            // MAX_DISCOVERY_DEPTH (~32); watching all of them would flood the
            // client with ~64 watchers, so watch only the workspace roots,
            // added in project_config_watch_dirs — a config later created at
            // the root is still detected.)
            project_config_candidate_dirs = [];
            project_file_config = undefined;
        } else if (loaded.kind === 'load-failed') {
            // Transient parse error (e.g. a mid-edit save). Keep the last-
            // known-good config rather than reverting the whole workspace to
            // defaults; still watch the discovery walk so the fix triggers a
            // reload. project_file_config is intentionally left unchanged.
            project_config_candidate_dirs = loaded.candidate_dirs;
        } else {
            // Config found: watch the bounded discovery walk (workspace root up
            // to the config directory) so a *nearer* sight.toml created in an
            // intermediate directory fires an event and correctly wins, instead
            // of the server staying on the stale ancestor config until restart.
            project_config_candidate_dirs = loaded.candidate_dirs;
            project_file_config = loaded.partial_config;
        }
    }

    function project_config_watch_dirs(): string[] {
        const dirs = new Set<string>();
        for (const my_root of active_workspace_roots) {
            dirs.add(my_root);
        }
        for (const my_dir of project_config_candidate_dirs) {
            dirs.add(my_dir);
        }
        return [...dirs];
    }

    function project_config_watchers_for_dirs(
        dirs: string[]
    ): FileSystemWatcher[] {
        const watchers: FileSystemWatcher[] = [];
        for (const my_dir of dirs) {
            const baseUri = URI.file(my_dir).toString();
            for (const my_pattern of [PROJECT_CONFIG_FILE, STALE_JSON_CONFIG_FILE]) {
                watchers.push({
                    globPattern: { baseUri, pattern: my_pattern },
                    kind: WatchKind.Create | WatchKind.Change
                        | WatchKind.Delete,
                });
            }
        }
        return watchers;
    }

    async function refresh_project_config_watchers(): Promise<void> {
        if (!server_capabilities
            .has_watched_files_dynamic_registration_capability) {
            return;
        }
        const previous_registration = project_config_watch_registration;
        const watchers = project_config_watchers_for_dirs(
            project_config_watch_dirs()
        );
        // Register the new watcher BEFORE disposing the old one so there is no
        // window during which a config change goes unobserved. A brief overlap
        // is harmless: duplicate events are coalesced by the reload serializer.
        if (watchers.length === 0) {
            project_config_watch_registration = undefined;
        } else {
            try {
                project_config_watch_registration =
                    await connection.client.register(
                        DidChangeWatchedFilesNotification.type,
                        { watchers }
                    );
            } catch (error) {
                // Unwatched, the config still applies as it was read.
                connection.console.log(
                    'Project config watcher registration failed: ' +
                    error_message(error)
                );
                return;
            }
        }
        previous_registration?.dispose();
    }

    /** Replace watch registrations without letting an older request win. */
    async function refresh_gitignore_watchers(): Promise<void> {
        const my_seq = ++gitignore_watch_seq;
        if (!server_capabilities
            .has_watched_files_dynamic_registration_capability) {
            return;
        }
        const watchers: FileSystemWatcher[] = gitignore_watch_directories.map(
            ({ directory, recursive }) => ({
                globPattern: {
                    baseUri: URI.file(directory).toString(),
                    pattern: recursive ? '**/.gitignore' : '.gitignore',
                },
                kind: WatchKind.Create | WatchKind.Change | WatchKind.Delete,
            })
        );
        const registration = watchers.length > 0
            ? await connection.client.register(
                DidChangeWatchedFilesNotification.type, { watchers }
            )
            : undefined;
        if (my_seq !== gitignore_watch_seq || shutdown_requested) {
            registration?.dispose();
            return;
        }
        const previous_registration = gitignore_watch_registration;
        gitignore_watch_registration = registration;
        previous_registration?.dispose();
    }

    /** Match workspace descendants and the exact ancestor watch locations. */
    function is_relevant_gitignore(uri: string): boolean {
        const directory = path.dirname(uri_to_fs_path(uri));
        return gitignore_watch_directories.some((watch) => {
            const relative = path.relative(watch.directory, directory);
            return relative === '' || (watch.recursive &&
                relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relative));
        });
    }

    /** Coalesce ignore events and rescan only with current effective settings. */
    function schedule_gitignore_refresh(): void {
        if (gitignore_refresh_scheduled || shutdown_requested) return;
        gitignore_refresh_scheduled = true;
        // Coalesce a notification batch before fetching settings. A fresh
        // matcher belongs to the replacement scan, never the cancelled scan.
        queueMicrotask(() => {
            const my_change_seq = gitignore_change_seq;
            const my_config_seq = config_change_seq;
            void get_document_settings('').then((settings) => {
                if (shutdown_requested || !gitignore_refresh_pending ||
                    my_change_seq !== gitignore_change_seq ||
                    my_config_seq !== config_change_seq) {
                    return;
                }
                configure_workspace_indexing(
                    settings, active_workspace_roots, true
                );
            }).catch((error) => {
                connection.console.log(
                    `[indexer] Gitignore refresh failed: ${error_message(error)}`
                );
            }).finally(() => {
                gitignore_refresh_scheduled = false;
                if (gitignore_refresh_pending &&
                    (my_change_seq !== gitignore_change_seq ||
                        my_config_seq !== config_change_seq)) {
                    schedule_gitignore_refresh();
                }
            });
        });
    }

    /** Cancel stale disk work immediately, then schedule replacement discovery. */
    function on_gitignore_changed(uri: string): void {
        if (shutdown_requested || !is_relevant_gitignore(uri)) return;
        gitignore_refresh_pending = true;
        gitignore_change_seq++;
        // Stop old disk reads from committing while a settings fetch waits.
        workspace_indexing_seq++;
        workspace_indexer?.cancel();
        schedule_gitignore_refresh();
    }

    // Build merged settings for clients WITHOUT `workspace/configuration`
    // capability. They cannot be queried per-document, so we fold the static
    // inputs ourselves: mapped initializationOptions, then the latest pushed
    // client settings, then project (sight.toml) config (which wins). Without
    // this, init options and sight.toml are silently ignored until (and unless)
    // the client happens to send a didChangeConfiguration notification.
    function build_non_capability_settings(): StataLSPConfig {
        return build_non_capability_settings_from_sources({
            init_options_config,
            last_client_settings,
            project_file_config,
            log_warning: log_config_warning,
        });
    }

    /**
     * Whether shared components should log their debug detail now. They
     * serve every document at once, so any scope in use that turns
     * `debug` on (a folder can do so on its own) turns it on for all.
     */
    function debug_logging_enabled(): boolean {
        return server_capabilities.has_configuration_capability
            ? debug_scopes.size > 0
            : global_settings.debug === true;
    }

    /** Drop one scope's cached settings, or by default every scope's. */
    function drop_document_settings(resource?: string): void {
        if (resource === undefined) {
            document_settings.clear();
            debug_scopes.clear();
        } else {
            document_settings.delete(resource);
            debug_scopes.delete(resource);
        }
    }

    /**
     * Get document-specific settings or fall back to global settings.
     */
    function get_document_settings(resource: string): Promise<StataLSPConfig> {
        if (!server_capabilities.has_configuration_capability) {
            return Promise.resolve(global_settings);
        }

        let result = document_settings.get(resource);
        if (!result) {
            // Handle empty or invalid URIs (e.g., from Zed)
            const scope_uri = resource && resource.trim() !== '' ? resource : undefined;
            
            result = connection.workspace.getConfiguration({
                scopeUri: scope_uri,
                section: 'sight',
            }).then((config) => {
                // Live per-scope `sight` tree (public camelCase);
                // resolve_scoped_client_settings unwraps + maps it
                // as the client layer (init -> client -> project).
                return resolve_scoped_client_settings(config, {
                    init_options_config,
                    project_file_config,
                    log_warning: log_config_warning,
                });
            }).catch((error) => {
                // Defensive fallback for the rare case where the
                // per-scope getConfiguration rejects (or the mapper
                // throws): resolve to — and cache — the global merged
                // fallback, a resolved value (not a rejection), so the
                // document isn't poisoned and isn't re-queried per
                // request. Live per-scope overrides can't apply (their
                // fetch failed); restored on the next
                // didChangeConfiguration clear.
                log_config_warning(
                    'Failed to resolve settings for '
                    + `${scope_uri ?? '(workspace root)'}: `
                    + error_message(error)
                );
                return build_non_capability_settings();
            });
            document_settings.set(resource, result);
            // Subscribed before any caller, so the first log a caller
            // causes already sees the new value. A result that a config
            // change or a close has replaced meanwhile does not count.
            const my_result = result;
            void my_result.then((settings) => {
                if (settings.debug === true &&
                    document_settings.get(resource) === my_result) {
                    debug_scopes.add(resource);
                }
            }, () => { /* The caller sees the rejection. */ });
        }
        return result as Promise<StataLSPConfig>;
    }

    /**
     * Get priority for a document based on visibility.
     */
    function get_document_priority(uri: string): number {
        if (!documents.get(uri)) return 0;
        if (uri === last_changed_uri) return 3;
        return 1;
    }

    /**
     * Schedule re-validation for affected callee documents.
     * @param revalidation_depth - Current cascade depth, incremented
     *   when triggering further revalidation
     */
    function schedule_callee_revalidation(
        callee_uris: Set<string>,
        trigger_uri: string,
        config: StataLSPConfig,
        revalidation_depth: number = 0
    ): void {
        const max_revalidations = config.cross_file?.max_callee_revalidations ?? 10;
        const is_debug = config.debug === true;

        const sorted_callees = Array.from(callee_uris).sort((a, b) => {
            return get_document_priority(b) - get_document_priority(a);
        });

        const existing_token = pending_revalidations.get(trigger_uri);
        if (existing_token) {
            existing_token.cancelled = true;
        }

        const my_token = { cancelled: false };
        pending_revalidations.set(trigger_uri, my_token);

        let count = 0;
        for (const my_callee_uri of sorted_callees) {
            if (count >= max_revalidations) {
                if (is_debug) {
                    connection.console.log(
                        `Callee revalidation limit reached (${max_revalidations}). ` +
                        `Skipped ${sorted_callees.length - count} callees.`
                    );
                }
                break;
            }

            const callee_doc = documents.get(my_callee_uri);
            if (callee_doc) {
                // Mark a forced republish so diagnostics update even though
                // the callee document's version hasn't changed.
                if (diagnostics_provider) {
                    diagnostics_provider.mark_force_republish(my_callee_uri);
                }

                // Route through debounce instead of setTimeout (Req 3.1, 3.2)
                // validate_text_document now schedules through the debounce
                // manager internally, which coalesces multiple calls for the
                // same URI. Pass incremented depth to prevent unbounded cascade.
                validate_text_document(callee_doc, revalidation_depth + 1);
                count++;
            }
        }
    }

    /**
     * Get all transitive callers of a callee URI using BFS traversal.
     * @param callee_uri - The URI of the callee file
     * @param callee_to_callers - Map from callee URI to set of caller URIs
     * @param max_depth - Maximum depth to traverse
     * @returns Set of all transitive caller URIs
     */
    function get_transitive_callers(
        callee_uri: string,
        callee_to_callers: Map<string, Set<string>>,
        max_depth: number
    ): Set<string> {
        const all_callers = new Set<string>();
        const queue: Array<{uri: string, depth: number}> = [{uri: callee_uri, depth: 0}];
        const visited = new Set<string>([callee_uri]);
        
        while (queue.length > 0) {
            const {uri: current_uri, depth} = queue.shift()!;
            if (depth >= max_depth) continue;
            
            const immediate_callers = callee_to_callers.get(current_uri);
            if (!immediate_callers) continue;
            
            for (const my_caller_uri of immediate_callers) {
                if (visited.has(my_caller_uri)) continue;
                visited.add(my_caller_uri);
                all_callers.add(my_caller_uri);
                queue.push({uri: my_caller_uri, depth: depth + 1});
            }
        }
        
        return all_callers;
    }

    /**
     * Schedule re-validation for caller documents when a callee changes.
     * This ensures that when a file defining symbols changes, all files
     * that call it (via do/run/include) get their diagnostics updated.
     * Also revalidates files that transitively depend on the callers via
     * backward directives (@lsp-done-by/@lsp-included-by).
     * @param revalidation_depth - Current cascade depth, incremented
     *   when triggering further revalidation
     */
    function schedule_caller_revalidation(
        caller_uris: Set<string>,
        trigger_uri: string,
        config: StataLSPConfig,
        revalidation_depth: number = 0
    ): void {
        const max_revalidations = config.cross_file?.max_callee_revalidations ?? 10;
        const max_depth = config.cross_file?.max_chain_depth ?? 20;
        const is_debug = config.debug === true;

        // First expand caller_uris to include transitive forward-call callers
        const expanded_caller_uris = new Set<string>(caller_uris);
        if (scope_resolver) {
            const callee_to_callers = scope_resolver.get_callee_to_callers_map();
            for (const my_caller_uri of caller_uris) {
                const transitive_callers = get_transitive_callers(my_caller_uri, callee_to_callers, max_depth);
                for (const my_transitive_caller of transitive_callers) {
                    expanded_caller_uris.add(my_transitive_caller);
                }
            }
        }

        // Then expand to include transitive backward directive dependents
        const all_uris_to_revalidate = new Set<string>(expanded_caller_uris);
        if (scope_resolver) {
            for (const my_caller_uri of expanded_caller_uris) {
                const backward_dependents = scope_resolver.get_transitive_backward_directive_children(my_caller_uri);
                for (const my_dependent_uri of backward_dependents) {
                    all_uris_to_revalidate.add(my_dependent_uri);
                }
            }
        }

        const sorted_callers = Array.from(all_uris_to_revalidate).sort((a, b) => {
            return get_document_priority(b) - get_document_priority(a);
        });

        // Use a separate token key to avoid conflicts with callee revalidation
        const token_key = `caller:${trigger_uri}`;
        const existing_token = pending_revalidations.get(token_key);
        if (existing_token) {
            existing_token.cancelled = true;
        }

        const my_token = { cancelled: false };
        pending_revalidations.set(token_key, my_token);

        if (is_debug) {
            connection.console.log(
                `[caller-revalidation] Triggered by ` +
                `${trigger_uri}, direct callers: ` +
                `${caller_uris.size}, total (with ` +
                `backward deps): ${all_uris_to_revalidate.size}`
            );
        }

        let count = 0;
        for (const my_caller_uri of sorted_callers) {
            if (count >= max_revalidations) {
                if (is_debug) {
                    connection.console.log(
                        `Caller revalidation limit reached (${max_revalidations}). ` +
                        `Skipped ${sorted_callers.length - count} callers.`
                    );
                }
                break;
            }

            const caller_doc = documents.get(my_caller_uri);
            if (is_debug) {
                connection.console.log(`[caller-revalidation] Checking ${my_caller_uri}: doc=${caller_doc ? 'found' : 'not found'}`);
            }
            if (caller_doc) {
                // Mark a forced republish so diagnostics update even though
                // the caller document's version hasn't changed.
                if (diagnostics_provider) {
                    diagnostics_provider.mark_force_republish(my_caller_uri);
                }

                // Route through debounce instead of setTimeout (Req 3.1, 3.2)
                // Pass incremented depth to prevent unbounded cascade.
                validate_text_document(caller_doc, revalidation_depth + 1);
                count++;
            }
        }

        if (is_debug) {
            connection.console.log(`[caller-revalidation] Scheduled ${count} revalidations`);
        }
    }

    // Mutable handler dependencies container (Req 4.1, 4.2, 14.1, 14.2).
    // Handlers capture this object by reference, so mutating its properties
    // after provider initialization makes new providers visible to all
    // already-registered handlers (Req 4.3, 14.3).
    const handler_deps: HandlerDependencies = {
        debounce_manager,
        document_store,
        diagnostics_provider: null,
        completion_provider: null,
        hover_provider: null,
        definition_provider: null,
        references_provider: null,
        symbol_provider: null,
        formatter_provider: null,
        workspace_indexer: null,
        scope_resolver: null,
        forward_scope_resolver: null,
        dependency_graph: null,
        rename_handler: null,
        get_document_settings,
        get_open_text: (uri) => documents.get(uri)?.getText(),
        connection: {
            sendDiagnostics: send_diagnostics,
            console: { log: (msg) => connection.console.log(msg) },
        },
    };

    /**
     * Validate a text document and publish diagnostics.
     *
     * Captures a content snapshot eagerly, then schedules the full
     * lex/parse/analyze cycle, cross-file revalidation, and diagnostic
     * publication inside the debounce callback so that rapid edits are
     * coalesced into a single cycle (Req 2.1, 2.2, 2.3, 3.1, 3.2).
     *
     * @param revalidation_depth - Tracks cascade depth to prevent
     *   unbounded A→B→C→A revalidation loops. Defaults to 0 for
     *   user-initiated validation.
     */
    /**
     * Cascade-invalidate scope caches and revalidate open callee documents.
     * Used by both the indexer graph-change callback and the onDidClose handler.
     */
    function invalidate_and_revalidate_callees(
        changed_callees: Set<string>
    ): void {
        // Files added/removed from the workspace may satisfy or
        // invalidate previously-cached sthlp resolutions; drop the
        // negative cache so unresolvable topics are re-probed.
        resolve_sthlp_handler?.clear_negative_cache();
        scope_resolver?.cascade_invalidate(changed_callees);
        for (const my_callee_uri of changed_callees) {
            const my_doc = documents.get(my_callee_uri);
            if (!my_doc) {
                continue;
            }
            diagnostics_provider?.mark_force_republish(
                my_callee_uri
            );
            void validate_text_document(my_doc, 0);
        }
    }

    /**
     * Force diagnostics republish and re-trigger validation for all
     * currently open documents. Called after workspace state changes.
     */
    function revalidate_all_open_docs(): void {
        for (const my_doc of documents.all()) {
            if (diagnostics_provider) {
                diagnostics_provider.mark_force_republish(my_doc.uri);
            }
            void validate_text_document(my_doc, 0);
        }
    }

    function configure_completion_provider(settings: StataLSPConfig): void {
        completion_provider?.configure_completion(settings.completion);
    }

    // Apply the cross-file cache LRU capacities (#294). Capacity is
    // instance-lifetime resource state on the long-lived resolvers (NOT
    // per-document resolve config), so it is applied from the
    // workspace-level settings paths: configure_workspace_indexing plus
    // both non-indexing config-change branches. Shrinking evicts down
    // immediately (correctness-neutral).
    function apply_cache_capacities(settings: StataLSPConfig): void {
        scope_resolver?.set_cache_capacities({
            max_cached_files: settings.cross_file?.max_cached_files ??
                DEFAULT_SETTINGS.cross_file.max_cached_files,
            max_cached_scopes: settings.cross_file?.max_cached_scopes ??
                DEFAULT_SETTINGS.cross_file.max_cached_scopes,
        });
        forward_scope_resolver?.set_forward_closure_memo_capacity(
            settings.cross_file?.max_cached_forward_closures ??
                DEFAULT_SETTINGS.cross_file.max_cached_forward_closures ?? 2000
        );
    }

    function reset_workspace_indexing_state(): void {
        workspace_indexer?.reset();
        dependency_graph?.reset();
        scope_resolver?.clear_cache();
        scope_resolver?.reset_reverse_deps();
    }

    /**
     * Apply one workspace discovery generation and its watch scope. Revalidate
     * open buffers when that generation finishes, unless a newer one replaced it.
     */
    function configure_workspace_indexing(
        settings: StataLSPConfig,
        folder_paths: string[],
        reset_indexes: boolean
    ): void {
        const my_indexing_seq = ++workspace_indexing_seq;
        gitignore_refresh_pending = false;
        if (reset_indexes) {
            reset_workspace_indexing_state();
        }

        // Record the indexing-affecting signature we are committing to the
        // moment we decide to apply `settings` (synchronously, not after
        // the async scan). This is the single writer of
        // last_applied_indexing_signature; both config-change paths compare
        // against it. Optimistic by design: if the async scan later fails it
        // is not rolled back, matching the sight.toml reload path which
        // likewise commits its new config regardless of scan success.
        last_applied_indexing_signature =
            indexing_affecting_signature(settings);

        gitignore_watch_directories = create_gitignore_matcher(
            folder_paths, settings.workspace.respectGitignore
        ).watch_directories;
        void refresh_gitignore_watchers().catch((error) => {
            connection.console.log(
                `[indexer] Gitignore watcher registration failed: ` +
                error_message(error)
            );
        });

        configure_completion_provider(settings);
        apply_cache_capacities(settings);

        if (workspace_indexer) {
            workspace_indexer.configure(settings);
            workspace_indexer.set_max_indexed_files(
                settings.cross_file?.max_indexed_files ?? 1000
            );
        }

        const indexing_enabled =
            settings.indexWorkspace !== false &&
            settings.cross_file?.index_workspace !== false;

        if (workspace_indexer && folder_paths.length > 0) {
            if (!indexing_enabled) {
                workspace_indexer.set_help_search_paths(
                    discover_stata_ado_paths()
                );
            }
            // initialize also establishes discovery policy when indexing is
            // disabled, so closing an ignored buffer follows the same rules.
            workspace_indexer.initialize(
                folder_paths,
                settings.adoPaths || []
            ).then(() => {
                if (my_indexing_seq !== workspace_indexing_seq ||
                    shutdown_requested) return;
                // Newly indexed files may satisfy previously-unresolvable
                // sthlp topics. Drop the per-handler negative cache so
                // those topics are re-probed.
                resolve_sthlp_handler?.clear_negative_cache();
                if (dependency_graph?.is_scan_complete()) {
                    revalidate_all_open_docs();
                }
            }).catch((err) => {
                connection.console.log(
                    `[indexer] Workspace indexing failed: ${err}`
                );
            });
        } else {
            // No workspace folders open — still discover Stata install
            // paths so the help viewer can resolve built-in topics.
            if (workspace_indexer) {
                workspace_indexer.set_help_search_paths(
                    discover_stata_ado_paths()
                );
            }
            dependency_graph?.mark_scan_complete();
            revalidate_all_open_docs();
        }
    }

    function same_string_set(a: string[], b: string[]): boolean {
        if (a.length !== b.length) return false;
        const set_a = new Set(a);
        return b.every((value) => set_a.has(value));
    }

    /** Reload project policy and rescan when its effective discovery rules change. */
    async function reload_project_config_once(): Promise<void> {
        const active_root = active_workspace_roots[0];
        if (!active_root) {
            return;
        }

        const previous_config_json = JSON.stringify(project_file_config ?? null);
        const previous_watch_dirs = project_config_watch_dirs();

        apply_loaded_project_config(
            discover_and_load_project_config(active_root)
        );

        const config_changed =
            JSON.stringify(project_file_config ?? null) !== previous_config_json;
        if (!same_string_set(previous_watch_dirs, project_config_watch_dirs())) {
            await refresh_project_config_watchers();
        }
        if (!config_changed) {
            // A watched event fired (e.g. an edit to an unsupported .sight.json,
            // or a no-op save) but the effective project config is unchanged,
            // so skip the expensive full workspace reset and re-index.
            return;
        }

        drop_document_settings();

        if (!server_capabilities.has_configuration_capability) {
            global_settings = build_non_capability_settings();
        }
        const settings = await get_document_settings('');

        // Compare the new effective settings against the shared last-applied
        // signature (the same variable the runtime onDidChangeConfiguration
        // path uses), so both paths agree on what is currently indexed (#223).
        const indexing_changed = gitignore_refresh_pending ||
            indexing_affecting_signature(settings) !==
            last_applied_indexing_signature;

        if (indexing_changed) {
            configure_workspace_indexing(settings, active_workspace_roots, true);
        } else {
            // Only non-indexing config changed (severities, formatting,
            // resolution depths, ...): keep the workspace index intact and just
            // reconfigure providers and re-validate open documents so the new
            // settings take effect, instead of tearing down and re-scanning the
            // whole workspace for a cosmetic edit.
            configure_completion_provider(settings);
            apply_cache_capacities(settings);
            workspace_indexer?.configure(settings);
            revalidate_all_open_docs();
        }
    }

    // Serialize reloads: a DidChangeWatchedFiles batch can deliver several
    // config events at once (e.g. delete+create on save), and each would
    // otherwise spawn a concurrent reload that disposes/re-registers watchers
    // and re-indexes while another is mid-flight. Run one at a time and
    // coalesce any overlapping requests into a single trailing run.
    let project_config_reload_in_progress = false;
    let project_config_reload_pending = false;

    async function reload_project_config_from_active_root(): Promise<void> {
        if (project_config_reload_in_progress) {
            project_config_reload_pending = true;
            return;
        }
        project_config_reload_in_progress = true;
        try {
            do {
                project_config_reload_pending = false;
                await reload_project_config_once();
            } while (project_config_reload_pending);
        } finally {
            project_config_reload_in_progress = false;
        }
    }

    /**
     * Refresh all workspace-wide state after folder changes.
     * Tears down stale caches, re-roots resolvers, re-reads config,
     * and re-triggers the workspace scan and document revalidation.
     *
     * Called at startup and on each folder change.
     */
    async function refresh_workspace_state(
        folder_paths: string[]
    ): Promise<void> {
        // --- Teardown stale state ---
        reset_workspace_indexing_state();
        drop_document_settings();

        // --- Update workspace roots ---
        if (folder_paths.length > 0) {
            active_workspace_roots = [...folder_paths];
            document_store.set_workspace_roots(folder_paths);
            if (scope_resolver) {
                scope_resolver.set_workspace_roots(folder_paths);
            }
            if (forward_scope_resolver) {
                forward_scope_resolver.set_workspace_roots(folder_paths);
            }
            if (dependency_graph) {
                dependency_graph.set_workspace_roots(folder_paths);
            }
            if (definition_provider) {
                definition_provider.set_workspace_roots(folder_paths);
            }

            // Single-root project config: sight.toml is discovered from the
            // first workspace folder and applied to every document. Multi-root
            // workspaces with a distinct sight.toml per root are not resolved
            // per-root; warn once so the behavior is not silently surprising.
            if (folder_paths.length > 1) {
                connection.console.log(
                    'Sight: multiple workspace folders detected; project ' +
                    `config is loaded only from the first folder ` +
                    `(${folder_paths[0]}). A sight.toml in another folder is ` +
                    'not applied to its own documents.'
                );
            }
            apply_loaded_project_config(
                discover_and_load_project_config(folder_paths[0])
            );
        } else {
            active_workspace_roots = [];
            document_store.set_workspace_roots([]);
            project_file_config = undefined;
            project_config_candidate_dirs = [];
            if (scope_resolver) {
                scope_resolver.set_workspace_roots([]);
            }
            if (forward_scope_resolver) {
                forward_scope_resolver.set_workspace_roots([]);
            }
            if (dependency_graph) {
                dependency_graph.set_workspace_roots([]);
            }
            if (definition_provider) {
                definition_provider.set_workspace_roots([]);
            }
        }

        await refresh_project_config_watchers();

        // --- Load settings and configure indexer ---
        // Non-capability clients can't be queried per-document, so build their
        // merged global_settings from init options + project config here rather
        // than reading back the (stale) cached value via get_document_settings.
        if (!server_capabilities.has_configuration_capability) {
            global_settings = build_non_capability_settings();
        }
        const settings = await get_document_settings('');

        // --- Scan workspace or mark complete ---
        configure_workspace_indexing(settings, folder_paths, false);
    }

    /**
     * Ask the client for its workspace folders and switch to them.
     *
     * Prefer workspaceFolders (LSP 3.6+), fall back at startup to
     * rootUri/rootPath from the initialize params for clients that don't
     * support the workspaceFolders capability (e.g., Claude Code, Neovim
     * single-file mode, Helix). They may answer with an error. After a
     * folder change, an error leaves the workspace as it is.
     */
    async function load_workspace_folders(
        reason: 'startup' | 'change'
    ): Promise<void> {
        const my_request = ++folder_request_count;
        let folder_paths: string[] = [];
        try {
            const folders = await connection.workspace.getWorkspaceFolders();
            folder_paths = (folders ?? [])
                .map((my_folder) => uri_to_fs_path(my_folder.uri))
                .filter((my_path): my_path is string => my_path !== undefined);
        } catch (err) {
            connection.console.log(
                `[workspace] Client refused to list its folders: ${err}`
            );
            if (reason === 'change') return;
        }
        // Answers can arrive out of order.
        if (my_request < folder_request_in_use) return;
        folder_request_in_use = my_request;

        // Fall back to rootUri/rootPath when workspaceFolders
        // is empty (common with minimal CLI-based LSP clients)
        if (
            reason === 'startup' && folder_paths.length === 0 && init_root_uri
        ) {
            const root_path = init_root_uri.startsWith('file://')
                ? uri_to_fs_path(init_root_uri)
                : canonical_fs_path(init_root_uri);
            if (root_path) {
                folder_paths = [root_path];
                connection.console.log(
                    `[workspace] No workspaceFolders from client; using`
                    + ` rootUri fallback: ${root_path}`
                );
            }
        }

        try {
            await refresh_workspace_state(folder_paths);
        } catch (err) {
            connection.console.log(
                `[workspace] Failed to load workspace state: ${err}`
            );
        }
    }

    /** Keep a revalidation until `uri`'s diagnostics are due. */
    function hold_revalidation(uri: string, revalidate: () => void): void {
        const held = held_revalidations.get(uri) ?? [];
        held.push(revalidate);
        held_revalidations.set(uri, held);
    }

    function run_held_revalidations(uri: string): void {
        const held = held_revalidations.get(uri) ?? [];
        held_revalidations.delete(uri);
        for (const my_revalidate of held) {
            my_revalidate();
        }
    }

    async function validate_text_document(
        text_document: TextDocument,
        revalidation_depth: number = 0
    ): Promise<void> {
        // Guard against unbounded revalidation cascade
        if (revalidation_depth >= MAX_REVALIDATION_DEPTH) {
            const eager_settings = await get_document_settings(text_document.uri);
            if (eager_settings.debug === true) {
                connection.console.log(
                    `[validate] Skipping ${text_document.uri} - ` +
                    `max revalidation depth (${MAX_REVALIDATION_DEPTH}) reached`
                );
            }
            return;
        }

        last_changed_uri = text_document.uri;

        // Cancel existing revalidation for this URI (eager, before debounce)
        const existing_token = pending_revalidations.get(text_document.uri);
        if (existing_token) {
            existing_token.cancelled = true;
        }

        // Invalidate scope cache eagerly so stale scopes are never read
        if (scope_resolver) {
            scope_resolver.invalidate_scope_cache(text_document.uri);
        }

        // Capture content snapshot for the debounce callback (Req 2.1)
        const snapshot_uri = text_document.uri;
        const snapshot_version = text_document.version;
        const snapshot_content = text_document.getText();
        const diagnostics_trigger =
            diagnostics_provider?.trigger_for_validation(
                snapshot_uri,
                snapshot_version
            );

        // TextDocuments mutates one object across changes but creates a new
        // object for each open. Identity distinguishes close/reopen at the
        // same version, while the version check catches a newer edit. Check
        // both after each await before mutating shared state.
        const snapshot_is_current = (): boolean =>
            documents.get(snapshot_uri) === text_document &&
            text_document.version === snapshot_version;
        const validation_work_is_current = (): boolean => {
            if (shutdown_requested || !snapshot_is_current()) {
                return false;
            }
            if (!diagnostics_provider) {
                return true;
            }
            // Hidden LSP-open documents remain parse/index inputs. If the
            // resource is re-added before old work finishes, this becomes
            // false again and the new lifecycle's validation owns the commit.
            if (!diagnostics_publish_allowed(snapshot_uri)) {
                return true;
            }
            return diagnostics_trigger !== undefined &&
                diagnostics_provider.is_validation_current(
                    snapshot_uri,
                    diagnostics_trigger
                );
        };

        debounce_manager.schedule_validation(
            snapshot_uri,
            snapshot_version,
            async (parsed) => {
                // Fetch settings inside debounce callback to avoid
                // delaying the debounce timer start (Req 8.2, 8.3, 8.4)
                const settings = await get_document_settings(snapshot_uri);
                if (!validation_work_is_current()) {
                    return;
                }
                const is_debug = settings.debug === true;
                const my_scope_resolver_config =
                    scope_resolver_config_for(settings);

                // --- Lex/parse/analyze inside debounce callback (Req 2.1, 2.2) ---
                const workspace_symbols = workspace_indexer
                    ? workspace_indexer.get_all_symbols()
                    : undefined;

                if (document_store.get(snapshot_uri)) {
                    await document_store.update(
                        snapshot_uri,
                        [{ text: snapshot_content }],
                        snapshot_version,
                        workspace_symbols,
                        my_scope_resolver_config,
                        validation_work_is_current
                    );
                } else {
                    await document_store.open(
                        snapshot_uri,
                        snapshot_content,
                        snapshot_version,
                        workspace_symbols,
                        my_scope_resolver_config,
                        validation_work_is_current
                    );
                }

                if (!validation_work_is_current()) {
                    return;
                }

                // --- Cross-file revalidation scheduling (Req 3.1) ---
                if (scope_resolver) {
                    const document_state = document_store.get(snapshot_uri);
                    if (document_state?.forward_calls && document_state?.symbols) {
                        // Log forward calls for debugging (Req 8.2, 8.4)
                        if (is_debug) {
                            const static_calls = document_state.forward_calls.filter(is_resolvable_static_call);
                            connection.console.log(`[reverse-deps] Updating for ${snapshot_uri}`);
                            connection.console.log(`[reverse-deps]   forward_calls: ${document_state.forward_calls.length} total, ${static_calls.length} static`);
                            for (const my_call of static_calls) {
                                connection.console.log(`[reverse-deps]   - ${my_call.type} "${my_call.raw_path}" (line ${my_call.call_site_line})`);
                            }
                        }

                        const { affected_callees, interface_changed } = scope_resolver.update_reverse_dependencies(
                            snapshot_uri,
                            document_state.forward_calls,
                            document_state.symbols
                        );

                        // Update dependency graph for auto backward discovery
                        if (dependency_graph) {
                            const graph_result = dependency_graph.update_caller(
                                snapshot_uri,
                                document_state.forward_calls
                            );
                            // Invalidate scope caches for callees whose parent sets changed
                            if (graph_result.changed_callees.size > 0) {
                                scope_resolver.cascade_invalidate(graph_result.changed_callees);
                                // Only schedule revalidation for callees not already covered
                                // by affected_callees (which will be scheduled below)
                                const graph_only_callees = new Set(
                                    [...graph_result.changed_callees].filter(
                                        uri => !affected_callees.has(uri)
                                    )
                                );
                                if (graph_only_callees.size > 0) {
                                    hold_revalidation(snapshot_uri, () =>
                                        schedule_callee_revalidation(graph_only_callees, snapshot_uri, settings, revalidation_depth));
                                }
                            }
                        }

                        if (is_debug) {
                            connection.console.log(`[reverse-deps] Result: affected_callees=${affected_callees.size}, interface_changed=${interface_changed}`);
                        }

                        if (affected_callees.size > 0) {
                            scope_resolver.cascade_invalidate(affected_callees);
                        }

                        if (affected_callees.size > 0 || interface_changed) {
                            hold_revalidation(snapshot_uri, () =>
                                schedule_callee_revalidation(affected_callees, snapshot_uri, settings, revalidation_depth));
                        }

                        // When this file's interface changes, revalidate all callers
                        // (files that call this file via do/run/include)
                        if (interface_changed) {
                            // Invalidate the file cache for this file so callers read fresh content
                            // This is necessary because the file cache may have stale data from before
                            // the in-memory edit was saved to disk. The DidChangeWatchedFiles event
                            // that normally invalidates the file cache may arrive after caller revalidation.
                            // Pass preserve_forward_call_relationships=true because we just updated them via update_reverse_dependencies.
                            scope_resolver.invalidate_file_cache(snapshot_uri, { preserve_forward_call_relationships: true });

                            // Log the reverse deps state for debugging (Req 8.3)
                            if (is_debug) {
                                connection.console.log(`[reverse-deps] Reverse deps state:\n${scope_resolver.get_reverse_deps_debug_info()}`);
                            }

                            // Revalidate files that call this file via forward calls (do/run/include commands)
                            const caller_uris = scope_resolver.get_callers_for_callee(snapshot_uri);
                            if (is_debug) {
                                connection.console.log(`[reverse-deps] Interface changed, forward-call callers for ${snapshot_uri}: ${Array.from(caller_uris).join(', ') || '(none)'}`);
                            }
                            if (caller_uris.size > 0) {
                                hold_revalidation(snapshot_uri, () =>
                                    schedule_caller_revalidation(caller_uris, snapshot_uri, settings, revalidation_depth));
                            }

                            // Revalidate files that depend on this file via backward directives (@lsp-done-by/@lsp-included-by)
                            // These are files that inherit symbols FROM this file (transitively)
                            const backward_children = scope_resolver.get_transitive_backward_directive_children(snapshot_uri);
                            if (is_debug) {
                                connection.console.log(`[reverse-deps] Interface changed, transitive backward-directive children for ${snapshot_uri}: ${backward_children.size} files`);
                            }
                            if (backward_children.size > 0) {
                                if (is_debug) {
                                    connection.console.log(`[reverse-deps] Transitive dependents: ${Array.from(backward_children).join(', ')}`);
                                }
                                hold_revalidation(snapshot_uri, () =>
                                    schedule_caller_revalidation(backward_children, snapshot_uri, settings, revalidation_depth));
                            }
                        }
                    }
                }

                // Release waiting requests. The rest waits for its usual time.
                await parsed();
                if (!validation_work_is_current()) {
                    return;
                }
                run_held_revalidations(snapshot_uri);

                // --- Diagnostic publication (Req 2.3) ---
                if (!snapshot_is_current() ||
                    !diagnostics_publish_allowed(snapshot_uri)) {
                    return;
                }
                const document_state = document_store.get(snapshot_uri);

                if (!document_state) {
                    send_diagnostics({ uri: snapshot_uri, diagnostics: [] });
                    return;
                }

                if (diagnostics_provider) {
                    if (!diagnostics_trigger) {
                        return;
                    }
                    const diag_workspace_symbols = workspace_indexer
                        ? workspace_indexer.get_all_symbols()
                        : undefined;

                    const result = await diagnostics_provider.publish_diagnostics(
                        document_state,
                        settings,
                        diagnostics_trigger,
                        diag_workspace_symbols,
                        scope_resolver || undefined,
                        undefined
                    );

                    if (result.pending) {
                        if (is_debug) {
                            connection.console.log(`Diagnostics pending for ${snapshot_uri}`);
                        }
                    }
                } else {
                    if (!settings.diagnostics.enabled) {
                        send_diagnostics({ uri: snapshot_uri, diagnostics: [] });
                        return;
                    }
                    send_diagnostics({
                        uri: snapshot_uri,
                        diagnostics: document_state.diagnostics
                    });
                }
            }
        );
    }

    // Wire initialize handler
    connection.onInitialize(
        create_initialize_handler(
            (caps: ServerCapabilities) => {
                server_capabilities = caps;
            },
            (options: unknown) => {
                editor_diagnostic_uris =
                    diagnostic_uris_from_initialization_options(options);
                init_options_config = settings_initialization_options(options);
            },
            (root_uri: string | null) => {
                init_root_uri = root_uri;
            }
        )
    );

    // Wire initialized handler
    connection.onInitialized(
        create_initialized_handler(() => {
            // Initialize Logger - route to stderr for stdio transport,
            // suppress if quiet. With an injected connection the stdio
            // transport flag says nothing about the host's real stdio, so
            // never write to process.stderr in that case — route through
            // the injected connection's console instead.
            const log_fn = quiet
                ? () => { } // Suppress all startup messages
                : transport === 'stdio' && options.connection === undefined
                    ? (msg: string) => process.stderr.write(msg + '\n')
                    : log_channel || ((msg: string) => connection.console.log(msg));

            Logger.initialize({
                verbosity: quiet ? 'error' : 'info',
                channel: log_fn,
            });

            // Load command cache (embedded at build time)
            try {
                command_database.load_cache(embedded_cache);
                log_fn(`Loaded command cache v${embedded_cache.version} with ${Object.keys(embedded_cache.commands).length} commands`);
            } catch (error) {
                log_fn(`Error loading command cache: ${error}`);
            }

            // Load addon commands
            try {
                command_database.load_addon_commands();
                log_fn('Loaded addon commands');
            } catch (error) {
                log_fn(`Error loading addon commands: ${error}`);
            }

            // Initialize providers
            diagnostics_provider = new DiagnosticsProvider(
                { sendDiagnostics: send_diagnostics }, debounce_manager
            );
            completion_provider = new CompletionProvider(
                command_database,
                { snippet_support: server_capabilities.has_snippet_support },
                undefined,
                global_settings.completion.cacheSize,
                global_settings.completion.prefixMaxItems
            );
            hover_provider = new HoverProvider(command_database);
            definition_provider = new DefinitionProvider();
            symbol_provider = new SymbolProvider();
            formatter_provider = new CodeFormatter();
            workspace_indexer = new WorkspaceIndexer();
            scope_resolver = new ScopeResolver({
                log: (msg) => connection.console.log(msg),
                warn: (msg) => connection.console.warn(msg),
                log_enabled: debug_logging_enabled,
            }, {
                read_file: async (uri: string) => {
                    // Prefer TextDocuments buffer for open files (Req 11.1)
                    const open_doc = documents.get(uri);
                    if (open_doc) {
                        return open_doc.getText();
                    }
                    // Fall back to disk for closed files (Req 11.2)
                    const fs_path = uri_to_fs_path(uri);
                    return fs.promises.readFile(fs_path, 'utf8');
                },
                exists: async (uri: string) => {
                    // Prefer TextDocuments for open files (Req 11.1)
                    if (documents.get(uri)) return true;
                    const fs_path = uri_to_fs_path(uri);
                    try {
                        await fs.promises.access(fs_path);
                        return true;
                    } catch {
                        return false;
                    }
                }
            });

            references_provider = new ReferencesProvider(scope_resolver);

            document_store.set_scope_resolver(scope_resolver);

            // Mirror backward directive edits from open buffers into the
            // indexer so `get_related_uris` reflects unsaved edits (e.g.,
            // a just-added `@lsp-done-by`) without waiting for reindex.
            const the_indexer_for_overlay = workspace_indexer;
            document_store.set_on_backward_directives_parsed((uri, directives) => {
                the_indexer_for_overlay.set_buffer_directives(uri, directives);
            });

            // Create and wire dependency graph for auto backward dependencies
            dependency_graph = new DependencyGraph();
            dependency_graph.set_workspace_roots(active_workspace_roots);
            definition_provider.set_workspace_roots(active_workspace_roots);
            workspace_indexer.set_dependency_graph(dependency_graph);
            workspace_indexer.set_on_graph_change(invalidate_and_revalidate_callees);
            // Let the indexer resolve inherited working directories during the
            // workspace scan so its dependency-graph callee keys match the
            // open-document path for WD-dependent files (#218).
            workspace_indexer.set_scope_resolver(scope_resolver);
            scope_resolver.set_dependency_graph(dependency_graph);
            diagnostics_provider.set_dependency_graph(dependency_graph);

            forward_scope_resolver = new ForwardScopeResolver(scope_resolver, {
                max_forward_depth: DEFAULT_SETTINGS.cross_file.max_forward_depth,
            });
            // Supplies dep_graph_version + the scan_complete population gate
            // for the forward-closure memo (#234).
            forward_scope_resolver.set_dependency_graph(dependency_graph);

            scope_resolver.set_forward_scope_resolver(forward_scope_resolver);
            // One edit resolves the same calls once per linked file, so
            // look each path up on disk once per event-loop callback.
            const resolve_fs = create_turn_memo_resolve_fs();
            dependency_graph.set_resolve_fs(resolve_fs);
            scope_resolver.set_resolve_fs(resolve_fs);
            forward_scope_resolver.set_resolve_fs(resolve_fs);

            rename_handler = new RenameHandler(
                (file_path: string) => {
                    if (workspace_indexer) {
                        workspace_indexer.remove_file(file_path);
                    }
                },
                (file_path: string) => {
                    if (workspace_indexer) {
                        workspace_indexer.schedule_update(file_path);
                    }
                },
                (message: string) => {
                    if (debug_logging_enabled()) {
                        connection.console.log(message);
                    }
                },
                scope_resolver || undefined
            );

            // Mutate the mutable handler_deps container so that
            // already-registered handlers see the new providers (Req 4.3, 14.3)
            handler_deps.diagnostics_provider = diagnostics_provider;
            handler_deps.completion_provider = completion_provider;
            handler_deps.hover_provider = hover_provider;
            handler_deps.definition_provider = definition_provider;
            handler_deps.references_provider = references_provider;
            handler_deps.symbol_provider = symbol_provider;
            handler_deps.formatter_provider = formatter_provider;
            handler_deps.workspace_indexer = workspace_indexer;
            handler_deps.scope_resolver = scope_resolver;
            handler_deps.forward_scope_resolver = forward_scope_resolver;
            handler_deps.dependency_graph = dependency_graph;
            handler_deps.rename_handler = rename_handler;

            void load_workspace_folders('startup');

            if (server_capabilities.has_configuration_capability) {
                connection.client.register(
                    DidChangeConfigurationNotification.type, undefined
                ).catch(() => {
                    // The library has logged the client's refusal.
                });
            }
            if (server_capabilities.has_workspace_folder_capability) {
                connection.workspace.onDidChangeWorkspaceFolders(
                    async (_event) => {
                        connection.console.log(
                            'Workspace folder change event received.'
                        );
                        await load_workspace_folders('change');
                    }
                );
            }
        })
    );

    /**
     * Apply merged runtime settings. Rebuild discovery when its policy changed
     * or an ignore refresh is pending; otherwise reconfigure and revalidate.
     */
    function apply_runtime_settings_change(settings: StataLSPConfig): void {
        const new_signature = indexing_affecting_signature(settings);
        if (gitignore_refresh_pending ||
            new_signature !== last_applied_indexing_signature) {
            // Indexing-affecting change: full teardown + re-scan.
            // configure_workspace_indexing reconfigures the completion
            // provider synchronously, updates
            // last_applied_indexing_signature, and revalidates open
            // documents once the async re-scan completes.
            //
            // We deliberately do NOT validate open documents immediately
            // here: the index reset inside configure_workspace_indexing is
            // synchronous and empties the index, so an immediate
            // validate-all would resolve every open document against an
            // empty index and flash false undefined-symbol warnings until
            // the scan finishes (the same red-squiggle flicker the close
            // handler avoids). The reload path avoids it the same way.
            configure_workspace_indexing(
                settings, active_workspace_roots, true
            );
        } else {
            // No indexing-affecting change: keep the index intact,
            // reconfigure providers, and revalidate open documents
            // immediately against the live index. revalidate_all_open_docs
            // marks each document for forced republish and re-validates.
            configure_completion_provider(settings);
            apply_cache_capacities(settings);
            workspace_indexer?.configure(settings);
            revalidate_all_open_docs();
        }
    }

    connection.onDidChangeConfiguration((change) => {
        // Latest-wins guard (#223): bump synchronously on every event so a
        // newer event supersedes any pending async (capability-mode)
        // resolution. The non-capability branch is synchronous, but still
        // bumps so it correctly supersedes an in-flight async resolution.
        const my_seq = ++config_change_seq;
        if (server_capabilities.has_configuration_capability) {
            drop_document_settings();
            void get_document_settings('').then((settings) => {
                if (my_seq !== config_change_seq) {
                    // Superseded by a newer config event; let that one win.
                    return;
                }
                apply_runtime_settings_change(settings);
            }).catch((err) => {
                connection.console.error(
                    `Error refreshing config after change: ${err}`
                );
            });
        } else {
            last_client_settings = select_pushed_client_settings(
                change.settings
            );
            global_settings = build_non_capability_settings();
            apply_runtime_settings_change(global_settings);
        }
    });

    // Document open handler - validate when a document is first opened
    documents.onDidOpen((e) => {
        if (diagnostics_publish_allowed(e.document.uri)) {
            diagnostics_provider?.on_document_opened(
                e.document.uri,
                e.document.version
            );
        }
        validate_text_document(e.document);
    });

    // Document close handler
    documents.onDidClose((e) => {
        // Captured before the delete below so the disk re-sync can use the
        // URI-scoped config (a scoped backwardDependencies override must not
        // be re-synced under the global mode).
        const closed_document_settings = document_settings.get(e.document.uri);
        drop_document_settings(e.document.uri);
        document_store.close(e.document.uri);
        debounce_manager.on_close(e.document.uri);
        run_held_revalidations(e.document.uri);
        workspace_indexer?.clear_buffer_directives(e.document.uri);
        if (diagnostics_provider) {
            diagnostics_provider.on_document_closed(e.document.uri);
        }
        completion_provider?.on_document_closed(e.document.uri);
        if (scope_resolver) {
            scope_resolver.remove_caller_from_reverse_deps(e.document.uri);
            // Closing discards the buffer: effective content reverts to
            // disk with NO didChange/watcher event. Caches built from the
            // buffer (a file_cache entry parsed from unsaved content but
            // stamped with the unchanged DISK mtime, scope entries, and
            // forward-closure memo entries embedding the buffer's symbols)
            // must not survive, or they keep serving the discarded edits
            // (#278 review). Preserve forward-call relationships so the
            // anti-flicker rationale below still holds, and preserve the
            // backward-directive map — the file still exists on disk and
            // nothing re-syncs that map until its next parse, so clearing
            // it here would make parent edits miss this file's descendants
            // (#278 review, round 2).
            scope_resolver.invalidate_file_cache(e.document.uri, {
                preserve_forward_call_relationships: true,
                preserve_backward_directive_dependencies: true,
            });
            // Converge the preserved backward-directive map to DISK state
            // (issue #184): a reparse racing this close is discarded by
            // commit_state, so a header change saved just before closing
            // would otherwise leave pre-save edges until the file's next
            // parse. Guarded so a quick close→reopen's registration is
            // owned by the reopened buffer's commit, never this slower
            // disk read: the guard checks BOTH TextDocuments (repopulated
            // synchronously on reopen, before the debounced open() commits
            // — and the content provider prefers open buffers, so a
            // mid-read reopen could otherwise apply uncommitted buffer
            // content) and the document store. A reopen-then-reclose while
            // the read is in flight can still apply transient buffer
            // content, but the re-close fires its own re-sync, which
            // converges to disk.
            void (async () => {
                let my_settings = global_settings;
                try {
                    // In configuration-capable clients global_settings does
                    // not track scoped client config, and the cache can miss
                    // (closed before the debounced validation ever fetched
                    // settings, or cleared by a config refresh) — so fetch
                    // scoped settings fresh when there is no captured entry.
                    my_settings = await (closed_document_settings ??
                        get_document_settings(e.document.uri));
                } catch {
                    // Fall back to global settings on a rejected fetch.
                }
                // get_document_settings caches its result; don't let
                // entries for closed documents accumulate.
                if (closed_document_settings === undefined &&
                    documents.get(e.document.uri) === undefined) {
                    drop_document_settings(e.document.uri);
                }
                const my_applied = await scope_resolver
                    .resync_backward_directive_dependencies_from_disk(
                        e.document.uri,
                        scope_resolver_config_for(my_settings),
                        () => {
                            if (documents.get(e.document.uri) !== undefined) {
                                // Reopened — buffer commit owns registration.
                                return false;
                            }
                            try {
                                return document_store.get(e.document.uri) ===
                                    undefined;
                            } catch {
                                return false; // store disposed — do not mutate
                            }
                        }
                    );
                // A close-cancelled validation never fans out an interface
                // change, and the watched-files path only revalidates
                // forward callers — so open files inheriting THROUGH the
                // closed file would keep stale diagnostics until another
                // trigger. Revalidate them when the re-sync applied.
                if (my_applied) {
                    const my_backward_children = scope_resolver
                        .get_transitive_backward_directive_children(
                            e.document.uri
                        );
                    if (my_backward_children.size > 0) {
                        schedule_caller_revalidation(
                            my_backward_children,
                            e.document.uri,
                            my_settings
                        );
                    }
                }
            })().catch(() => {
                // Fire-and-forget: a failed re-sync must never surface as
                // an unhandled rejection; edges converge on the next parse.
            });
        }
        // On close, the buffer's in-memory edges/symbols are discarded, so
        // callees that inherited from this file must re-resolve against its
        // on-disk content. Revalidate the current callees with this file's
        // parent edge still INTACT, then re-index from disk to correct any
        // edges that existed only in the unsaved buffer.
        //
        // We deliberately do NOT clear this file's edges to empty first.
        // Doing so makes callees momentarily resolve against an empty parent
        // set and publish a false "undefined symbol" warning that the
        // subsequent re-index immediately clears — the user perceives this
        // as a red-squiggle flicker. The captured callee set is identical to
        // what `update_caller(uri, [])` would report as changed (every
        // callee), so revalidation coverage is unchanged; only the spurious
        // empty-edge window is removed.
        if (dependency_graph) {
            const affected_callees = new Set(
                dependency_graph.get_callees(e.document.uri)
            );
            // Ignored files have no automatic disk reindex to replace the
            // closed buffer's caller edges. Remove them synchronously, before
            // any reopen can install the new buffer's relationships.
            if (workspace_indexer?.is_gitignored(
                uri_to_fs_path(e.document.uri)
            )) {
                dependency_graph.remove_caller(e.document.uri);
            }
            if (affected_callees.size > 0) {
                invalidate_and_revalidate_callees(affected_callees);
            }
        }
        // Restore disk-state edges via re-indexing (corrects edges that were
        // only present in the unsaved buffer; fires its own callee
        // revalidation via on_graph_change if the edge set actually changed).
        if (dependency_graph && workspace_indexer) {
            workspace_indexer.schedule_update(
                uri_to_fs_path(e.document.uri)
            );
        }
    });

    // Document change handler
    documents.onDidChangeContent((change) => {
        validate_text_document(change.document);
    });

    // Register all handlers once with the mutable deps container (Req 4.1).
    // Handler closures capture `handler_deps` by reference, so mutating
    // its properties later makes new providers visible without
    // re-registration (Req 4.3, 14.3).

    // Notification handlers (Req 14.1)
    connection.onDidChangeWatchedFiles(
        create_did_change_watched_files_handler(
            handler_deps,
            (uri: string) => uri_to_fs_path(uri),
            async (uri: string) => {
                // Trigger caller revalidation when a file changes on disk
                if (scope_resolver) {
                    const callers = scope_resolver.get_callers_for_callee(uri);
                    if (callers.size > 0) {
                        const settings = await get_document_settings(uri);
                        schedule_caller_revalidation(callers, uri, settings);
                    }
                }
            },
            async () => {
                await reload_project_config_from_active_root();
            },
            on_gitignore_changed
        )
    );

    connection.onNotification(
        DIAGNOSTIC_RESOURCES_CHANGED_NOTIFICATION,
        (params: unknown) => {
            const next = diagnostic_uris_from_notification(params);
            if (next !== undefined) {
                update_editor_diagnostic_uris(next);
            }
        }
    );

    // Request handlers — created once, registered once (Req 4.1, 4.2)
    const completion_handler = create_completion_handler(handler_deps);
    const hover_handler = create_hover_handler(handler_deps);
    const definition_handler = create_definition_handler(handler_deps);
    const references_handler = create_references_handler(handler_deps);
    const document_symbol_handler = create_document_symbol_handler(handler_deps);
    const workspace_symbol_handler = create_workspace_symbol_handler(handler_deps);
    const formatting_handler = create_formatting_handler(handler_deps);
    const range_formatting_handler = create_range_formatting_handler(handler_deps);
    const execute_command_handler = create_execute_command_handler(handler_deps);
    const shutdown_handler = create_shutdown_handler(handler_deps, {
        debounce_manager,
        pending_revalidations,
    });
    const working_directory_handler = create_get_working_directory_handler(handler_deps);

    const ahead_of_diagnostics = <
        P extends { textDocument: { uri: string } }, R
    >(
        handler: (params: P, token?: CancellationToken) => Promise<R>
    ) => (params: P, token: CancellationToken): Promise<R> =>
        debounce_manager.run_request(
            params.textDocument.uri,
            () => handler(params, token)
        );

    connection.onCompletion(ahead_of_diagnostics(completion_handler));
    connection.onCompletionResolve(create_completion_resolve_handler());
    connection.onHover(ahead_of_diagnostics(hover_handler));
    connection.onDefinition(ahead_of_diagnostics(definition_handler));
    connection.onReferences(ahead_of_diagnostics(references_handler));
    connection.onDocumentSymbol(
        ahead_of_diagnostics(document_symbol_handler)
    );
    connection.onWorkspaceSymbol(workspace_symbol_handler);
    connection.onDocumentFormatting(formatting_handler);
    connection.onDocumentRangeFormatting(range_formatting_handler);
    connection.onExecuteCommand((params) => {
        return execute_command_handler(params.command, params.arguments || []);
    });
    connection.onShutdown(() => {
        // Hidden documents intentionally have no diagnostic lifecycle, so
        // shutdown needs its own cancellation signal for in-flight analysis.
        shutdown_requested = true;
        gitignore_watch_seq++;
        workspace_indexing_seq++;
        gitignore_watch_registration?.dispose();
        return shutdown_handler();
    });
    connection.onExit(create_exit_handler());

    // Custom request handlers
    connection.onRequest('sight/getWorkingDirectory', working_directory_handler);

    const shared_ihlp = create_shared_ihlp_resolver(handler_deps);

    resolve_sthlp_handler = create_resolve_sthlp_file_handler(
        handler_deps, shared_ihlp
    );
    connection.onRequest('sight/resolveSthlpFile', resolve_sthlp_handler);

    const resolve_findalias_handler = create_resolve_findalias_handler(handler_deps);
    connection.onRequest('sight/resolveFindalias', resolve_findalias_handler);

    const expand_includes_handler = create_expand_includes_handler(
        handler_deps, shared_ihlp
    );
    connection.onRequest('sight/expandIncludes', expand_includes_handler);

    // Start listening
    documents.listen(connection);
    connection.listen();
}
