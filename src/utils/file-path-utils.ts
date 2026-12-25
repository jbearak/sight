/**
 * File path utilities for Sight
 */

import * as node_fs from 'fs';
import * as node_path from 'path';
import type { Position } from 'vscode-languageserver-textdocument';
import {
    entry_is_directory_sync,
    entry_is_file_sync,
} from './symlink-aware-entry';
import {
    type CdCommand,
    type DirectiveDiagnostic,
    type ForwardCall,
    StataDiagnosticCode,
} from '../types';
import { get_workspace_root_for_path } from './workspace-roots';
import {
    canonical_fs_path,
    drive_relative_rest,
    path_module_for,
    slashed_comparison_path,
    type PathPlatform,
} from './fs-path';

// Commands that accept file paths as their first argument
export const FILE_COMMANDS = new Set([
  'do', 'run', 'include',
  'use', 'save', 'append', 'merge',
  'import', 'export',
  'cd', 'adopath'
]);

// LSP directives that accept file paths
export const PATH_DIRECTIVES = new Set([
  '@lsp-done-by',
  '@lsp-run-by',
  '@lsp-included-by', 
  '@lsp-do',
  '@lsp-run',
  '@lsp-include',
  '@lsp-working-directory',
  '@lsp-working-dir',
  '@lsp-current-directory',
  '@lsp-current-dir',
  '@lsp-cd',
  '@lsp-wd'
]);

// Stata file extensions for completion filtering
export const STATA_FILE_EXTENSIONS = ['.do', '.ado', '.doh', '.mata'];

// Version-control metadata directories skipped during workspace scans.
// They contain no Stata source and recursing them is wasted work.
export const VCS_METADATA_DIRS = new Set(['.git', '.hg', '.svn']);

/**
 * Check if a command accepts file paths as its first argument
 */
export function isFileCommand(command: string): boolean {
  return FILE_COMMANDS.has(command);
}

/**
 * Check if a directive accepts file paths.
 *
 * Case-sensitive on the keyword: the directive parser matches keywords
 * case-sensitively (lowercase only), so completion must not offer directive
 * path completion for a form the parser would silently ignore (e.g. `sight: Do`).
 * Only the canonical `sight:` prefix is rewritten to its `@lsp-` alias.
 */
export function isPathDirective(directive: string): boolean {
  const normalized = directive.trim().replace(/^sight:\s*/, '@lsp-');
  return PATH_DIRECTIVES.has(normalized);
}

/**
 * Check if a file has a Stata extension
 */
export function hasStataExtension(filename: string): boolean {
  const lower = filename.toLowerCase();
  return STATA_FILE_EXTENSIONS.some(ext => lower.endsWith(ext));
}

// ─── Rich path resolver ───────────────────────────────────────────────────────

/**
 * Outcome of a rich path resolution attempt.
 *
 * - `exact`     – the on-disk casing matches the requested path exactly.
 * - `case_only` – a unique case-insensitive match was found; `path` is the
 *                 real on-disk path, `requested` is the original input.
 * - `ambiguous` – two or more case-insensitive matches exist, or the
 *                 bounded case-variant search was cut short (see
 *                 `MAX_CASE_VARIANT_BACKTRACK_READS`) and could not rule
 *                 more out; caller should warn and pick none.
 * - `missing`   – no match found at all.
 */
export type PathCaseOutcome =
    | { kind: 'exact';     path: string }
    | { kind: 'case_only'; path: string; requested: string }
    | {
        kind: 'ambiguous';
        requested: string;
        matches: string[];
        /**
         * The bounded case-variant search was cut short; `matches` lists
         * only what it found (possibly fewer than two).
         */
        truncated?: true;
    }
    | { kind: 'missing';   requested: string };

/**
 * Filesystem interface injected for testing. Matches the Node `fs` module
 * subset used by `resolve_path_rich`.
 */
export interface RichResolveFs {
    readdirSync(
        p: string,
        opts: { withFileTypes: true },
    ): Array<{
        name: string;
        isFile(): boolean;
        isDirectory(): boolean;
        isSymbolicLink(): boolean;
    }>;
    existsSync(p: string): boolean;
    /** Stat a path, following symlinks. Throws on dangling symlinks. */
    statSync(p: string): { isFile(): boolean; isDirectory(): boolean };
}

/**
 * Directory reads `resolve_path_rich` may spend backtracking into
 * case-variant sibling directories, beyond the one read per component
 * that the exact-first walk needs. Symlinks can alias one directory
 * under several casings (`a -> .` beside `A -> .`), which would
 * otherwise double the work at every component.
 */
export const MAX_CASE_VARIANT_BACKTRACK_READS = 256;

/** One directory entry as returned by `RichResolveFs.readdirSync`. */
type RichDirent = ReturnType<RichResolveFs['readdirSync']>[number];

export interface RichResolveOptions {
    /** Append `.do` when the final component has no extension (default true). */
    try_do_fallback?: boolean;
    /**
     * What the final path component must resolve to (default `'file'`).
     *
     * `'directory'` (used for Stata `cd` targets, issue #252) matches the leaf
     * via directory entries (`entry_is_dir`) instead of files, never applies
     * the `.do` fallback, and — outside all workspace roots — requires
     * `statSync(...).isDirectory()` rather than plain existence so a file named
     * like the target is not accepted as a directory. File mode is unchanged.
     */
    target_kind?: 'file' | 'directory';
    /**
     * Directories that form the workspace boundary. The walk starts at the
     * deepest root that is a prefix of `resolved_fs_path`. Paths outside all
     * roots get plain existence semantics (no case handling).
     */
    workspace_roots?: string[];
    /**
     * Injected filesystem for tests. Defaults to Node `fs` with
     * `{ withFileTypes: true }`.
     */
    fs?: RichResolveFs;
    /**
     * Path rules to apply (default: the host's). On `win32` the root
     * containment check ignores the drive letter's case, and both the
     * paths given to `fs` and the resolved paths returned are in
     * canonical form (`C:\dir\file.do`, see `./fs-path`). Elsewhere
     * paths use `/`.
     */
    platform?: PathPlatform;
}

/**
 * Build a production `RichResolveFs` backed by the real Node `fs` module.
 * Tests always inject `options.fs` and never hit this path.
 */
function make_default_fs(): RichResolveFs {
    return {
        readdirSync: (p: string, opts: { withFileTypes: true }) =>
            node_fs.readdirSync(p, opts) as Array<{
                name: string;
                isFile(): boolean;
                isDirectory(): boolean;
                isSymbolicLink(): boolean;
            }>,
        existsSync: (p: string) => node_fs.existsSync(p),
        statSync: (p: string) => node_fs.statSync(p),
    };
}

/**
 * How long after a directory last changed its listing may be cached.
 * A change within the same timestamp tick as an earlier read would not
 * move the directory's timestamps, so a listing read this soon after a
 * change is read again next time (as git treats "racily clean" files).
 * Two seconds covers the coarsest common timestamp (FAT).
 */
const DEFAULT_LISTING_SETTLE_MS = 2000;

/** What tells one state of a directory from another. */
export interface ListingStat {
    dev: bigint;
    ino: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
}

interface CachedListing {
    mtime_ns: bigint;
    ctime_ns: bigint;
    entries: ReturnType<RichResolveFs['readdirSync']>;
}

/**
 * A Node-backed `RichResolveFs` that reuses a directory's listing while
 * the directory is unchanged, for `sight check`: every target resolves
 * the calls of the files above it again, and each case-aware resolution
 * lists every directory on its path, so a large directory would
 * otherwise be listed once per call per target.
 *
 * Each reuse first reads the directory's identity and timestamps, so a
 * file created, removed or renamed in it since the last listing is seen
 * at once, as with the plain Node `fs`. Listings are kept per directory
 * (device and inode), not per path, so several paths to one directory
 * share one. Existence and stat checks are not cached.
 *
 * Not cached at all: a directory with no inode number, and the root of
 * a volume (its device differs from its parent's), whose timestamps
 * some filesystems (FAT) never move. The cache relies on the
 * filesystem moving a directory's timestamps when its entries change.
 */
export function create_listing_cache_resolve_fs(
    options: {
        settle_ms?: number;
        /** Reads a directory's identity and timestamps (for tests). */
        stat?: (dir_path: string) => ListingStat;
    } = {},
): RichResolveFs {
    const settle_ns = BigInt(
        options.settle_ms ?? DEFAULT_LISTING_SETTLE_MS) * 1_000_000n;
    const base = make_default_fs();
    const the_listings = new Map<string, CachedListing>();
    const read_stat = options.stat ??
        ((dir_path: string) => node_fs.statSync(dir_path, { bigint: true }));
    const is_volume_root = (dir_path: string, stat: ListingStat): boolean => {
        const parent = node_path.dirname(dir_path);
        if (parent === dir_path) {
            return true;
        }
        try {
            return read_stat(parent).dev !== stat.dev;
        } catch {
            return true;
        }
    };
    return {
        readdirSync: (p, opts) => {
            let stat: ListingStat;
            try {
                stat = read_stat(p);
            } catch {
                return base.readdirSync(p, opts);
            }
            if (stat.ino === 0n) {
                return base.readdirSync(p, opts);
            }
            const key = `${stat.dev}:${stat.ino}`;
            const cached = the_listings.get(key);
            if (
                cached !== undefined &&
                cached.mtime_ns === stat.mtimeNs &&
                cached.ctime_ns === stat.ctimeNs
            ) {
                return cached.entries;
            }
            const entries = base.readdirSync(p, opts);
            const read_ns = BigInt(Date.now()) * 1_000_000n;
            if (read_ns - stat.mtimeNs >= settle_ns &&
                read_ns - stat.ctimeNs >= settle_ns &&
                !is_volume_root(p, stat)) {
                the_listings.set(key, {
                    mtime_ns: stat.mtimeNs,
                    ctime_ns: stat.ctimeNs,
                    entries,
                });
            } else {
                the_listings.delete(key);
            }
            return entries;
        },
        existsSync: base.existsSync,
        statSync: base.statSync,
    };
}

/** What the filesystem said about one path: a value, or an error. */
type RememberedAnswer<T> = { value: T } | { error: unknown };

/**
 * A `RichResolveFs` that asks `base` about a path at most once per
 * event-loop callback, for the language server: one edit resolves the
 * same few paths thousands of times, and each case-aware resolution
 * lists every directory on its path on the main thread.
 *
 * Answers are dropped when the running callback and the promise
 * continuations it leads to have finished (`process.nextTick` runs
 * then), so before the next message, timer or disk read is handled.
 * Those from the callback's synchronous part go before its
 * continuations start, which costs a repeated read at most. A
 * file created, removed or renamed on disk is therefore seen by
 * everything that runs after the server hears of it, or after any wait
 * for I/O. `setImmediate` would be too late: the next queued message
 * can run first, and a "file created" event would be answered with the
 * old listing.
 *
 * A missing path and a failed read are remembered too. They are no less
 * true than a hit for that short a time, and on a slow or dead network
 * drive they are the answers that cost the most to repeat.
 */
export function create_turn_memo_resolve_fs(
    base: RichResolveFs = make_default_fs(),
): RichResolveFs {
    const the_memos: Array<Map<string, unknown>> = [];
    let is_clear_scheduled = false;
    const clear = (): void => {
        is_clear_scheduled = false;
        for (const my_memo of the_memos) {
            my_memo.clear();
        }
    };
    const remember = <T>(read: (p: string) => T): ((p: string) => T) => {
        const the_answers = new Map<string, RememberedAnswer<T>>();
        the_memos.push(the_answers);
        return p => {
            let answer = the_answers.get(p);
            if (answer === undefined) {
                try {
                    answer = { value: read(p) };
                } catch (error) {
                    answer = { error };
                }
                the_answers.set(p, answer);
                if (!is_clear_scheduled) {
                    is_clear_scheduled = true;
                    process.nextTick(clear);
                }
            }
            if ('error' in answer) {
                throw answer.error;
            }
            return answer.value;
        };
    };
    return {
        readdirSync: remember(
            p => base.readdirSync(p, { withFileTypes: true })),
        existsSync: remember(p => base.existsSync(p)),
        statSync: remember(p => base.statSync(p)),
    };
}

/**
 * View `fs` so every path it receives is in canonical form for
 * `platform` (see `./fs-path`). `resolve_path_rich` walks in
 * '/'-separated form; on Windows this hands the filesystem the same
 * `C:\dir\file.do` form as every other filesystem call in Sight.
 * Elsewhere `fs` is returned unchanged.
 */
function with_canonical_paths(
    fs: RichResolveFs,
    platform: PathPlatform,
): RichResolveFs {
    if (platform !== 'win32') {
        return fs;
    }
    const to_native = (fs_path: string): string =>
        canonical_fs_path(fs_path, platform);
    return {
        readdirSync: (p, opts) => fs.readdirSync(to_native(p), opts),
        existsSync: p => fs.existsSync(to_native(p)),
        statSync: p => fs.statSync(to_native(p)),
    };
}

// ─── Private helpers ──────────────────────────────────────────────────────────

/**
 * Fold an ASCII letter to lowercase. Non-ASCII characters are returned
 * unchanged. A–Z (65–90) fold to a–z (97–122); all others unchanged.
 */
function ascii_to_lower(c: string): string {
    const code = c.charCodeAt(0);
    // A–Z: 65–90 → a–z: 97–122
    if (code >= 65 && code <= 90) return String.fromCharCode(code + 32);
    return c;
}

const ASCII_UPPERCASE_PATTERN = /[A-Z]/g;

/**
 * Fold the ASCII letters of a path or URI to lowercase, leaving every
 * other character unchanged — the folding the case-insensitive path walk
 * applies. For path matching only; Stata source text is case-sensitive.
 */
export function ascii_case_fold(text: string): string {
    return text.replace(ASCII_UPPERCASE_PATTERN, ascii_to_lower);
}

/**
 * ASCII-only case-insensitive equality. Folds only A–Z / a–z; non-ASCII
 * compares byte-exactly.
 */
function ascii_ci_equal(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        const my_a = a[i]!;
        const my_b = b[i]!;
        if (my_a === my_b) continue;
        // Check if they differ only in ASCII case
        if (ascii_to_lower(my_a) !== ascii_to_lower(my_b)) return false;
    }
    return true;
}

/**
 * True if the path has a file extension (any `.something` after the last
 * path separator).
 */
function has_extension(name: string): boolean {
    const dot_idx = name.lastIndexOf('.');
    return dot_idx > 0; // dot_idx === 0 means hidden file like ".gitignore"
}

// ─── Symlink-aware entry helpers ──────────────────────────────────────────────
//
// The symlink-aware classification logic lives in
// `./symlink-aware-entry` so it is shared with the indexer, `sight
// check` source discovery, and path completion (issue #219).
// `RichResolveFs.statSync` satisfies the shared `StatSyncFs` seam, so
// these thin aliases keep the resolver's existing call sites unchanged.

const entry_is_dir = entry_is_directory_sync;
const entry_is_file = entry_is_file_sync;

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Resolve `resolved_fs_path` with case-insensitive fallback.
 *
 * The caller has already joined the path against the correct base directory.
 * This function classifies the result as exact / case_only / ambiguous /
 * missing by walking from the containing workspace root and consulting
 * directory listings at every component (never trusting `existsSync` for
 * casing). When the exact-cased directory at some component misses, the
 * walk backtracks into its case-variant siblings (`Scripts/` beside
 * `scripts/` on a case-sensitive filesystem), since those are one
 * directory on the case-insensitive machines where the code was written.
 *
 * Paths outside every `workspace_roots` entry (or when no roots are
 * supplied) fall back to plain existence semantics: `exact` if the file
 * exists (with `.do` fallback when `try_do_fallback` is true and the final
 * component has no extension), `missing` otherwise. Case-insensitive
 * resolution is workspace-bounded; callers should pass the analyzed file's
 * own root as a `workspace_roots` entry to enable case handling.
 */
export function resolve_path_rich(
    resolved_fs_path: string,
    options?: RichResolveOptions,
): PathCaseOutcome {
    // Tests inject `options.fs`; otherwise fall back to the Node `fs`
    // default. The default reads the real filesystem, so it only runs in
    // production / integration paths, never in the injected-fs unit tests.
    const platform = options?.platform ?? process.platform;
    const the_fs: RichResolveFs = with_canonical_paths(
        options?.fs ?? make_default_fs(),
        platform,
    );
    const target_kind = options?.target_kind ?? 'file';
    // Directory targets (cd) never get a `.do` extension fallback.
    const try_do_fallback =
        target_kind === 'directory' ? false : (options?.try_do_fallback ?? true);
    const the_roots = options?.workspace_roots ?? [];

    // Walk in '/'-separated form on every platform (tests use '/' on all
    // platforms). On Windows the drive letter is upper-cased on both the
    // path and the roots, so `c:\proj\a.do` is inside the root `C:\proj`;
    // the rest of the path keeps its case for the case-only walk below.
    const sep = '/';
    const norm_path = slashed_comparison_path(resolved_fs_path, platform);
    // Paths leaving this function are in canonical form: native
    // separators and an upper-case drive letter on Windows, '/' elsewhere.
    const finish = (fs_path: string): string =>
        canonical_fs_path(fs_path, platform);

    // ── Find the best (longest) containing workspace root ────────────────────
    let chosen_root: string | null = null;
    let chosen_root_len = -1;
    for (const my_root of the_roots) {
        const my_norm = slashed_comparison_path(my_root, platform);
        // The path must start with the root followed by '/' (or equal it)
        const my_prefix = my_norm.endsWith(sep)
            ? my_norm
            : my_norm + sep;
        if (
            norm_path.startsWith(my_prefix) &&
            my_norm.length > chosen_root_len
        ) {
            chosen_root = my_norm;
            chosen_root_len = my_norm.length;
        }
    }

    // ── Outside all workspace roots (or no roots supplied) ───────────────────
    // Plain-existence semantics: no directory enumeration, no case handling.
    // Case-insensitive resolution is workspace-bounded; callers should pass
    // the analyzed file's own root as a workspace_roots entry when they want
    // case handling. Without roots we cannot know which volume to probe.
    if (chosen_root === null) {
        if (target_kind === 'directory') {
            // Directory target: require it to exist AND be a directory, so a
            // file named like the target is not accepted as a cd destination.
            // No case handling outside roots (we cannot probe a volume), and
            // never a `.do` fallback for directories.
            if (the_fs.existsSync(norm_path)) {
                try {
                    if (the_fs.statSync(norm_path).isDirectory()) {
                        return { kind: 'exact', path: finish(norm_path) };
                    }
                } catch {
                    // Dangling/inaccessible → treat as missing.
                }
            }
            return { kind: 'missing', requested: resolved_fs_path };
        }
        // Try exact path first.
        if (the_fs.existsSync(norm_path)) {
            return { kind: 'exact', path: finish(norm_path) };
        }
        // Apply .do fallback when the final component has no extension.
        if (try_do_fallback) {
            const my_final = norm_path.split(sep).at(-1) ?? '';
            if (!has_extension(my_final)) {
                const my_do_path = norm_path + '.do';
                if (the_fs.existsSync(my_do_path)) {
                    return { kind: 'exact', path: finish(my_do_path) };
                }
            }
        }
        return { kind: 'missing', requested: resolved_fs_path };
    }

    // ── Confirm the root itself exists ───────────────────────────────────────
    // (existsSync is allowed here — we are confirming the canonical root, not
    // classifying any component's casing)
    if (!the_fs.existsSync(chosen_root)) {
        return { kind: 'missing', requested: resolved_fs_path };
    }

    // Split the remainder below the root into components
    const root_prefix = chosen_root.endsWith(sep)
        ? chosen_root
        : chosen_root + sep;
    const remainder = norm_path.slice(root_prefix.length);
    if (remainder.length === 0) {
        // The path IS the workspace root; treat as exact if it exists
        return { kind: 'exact', path: finish(chosen_root) };
    }
    // A trailing or doubled separator (`cd "raw/"`) names no component.
    const the_components = remainder
        .split(sep)
        .filter(my_component => my_component.length > 0);
    if (the_components.length === 0) {
        return { kind: 'exact', path: finish(chosen_root) };
    }

    // ── Walk components ──────────────────────────────────────────────────────
    // Join a directory path and a single component, avoiding double separators
    // when current_dir is the filesystem root (e.g. "/" → "/ws", not "//ws").
    const join_path = (dir: string, name: string): string =>
        dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;

    // Resolve `the_components[comp_idx..]` below `current_dir`.
    // `had_case_mismatch` records whether an earlier component needed
    // ci-resolution (which makes any hit case_only).
    //
    // A case-sensitive filesystem can hold directories whose names differ
    // only in case (`Scripts/` beside `scripts/`). On the case-insensitive
    // machines where such projects are written they are ONE directory, so
    // the walk backtracks: when the exact-cased directory's subtree misses,
    // each case-variant sibling is tried. Exact stays preferred — the
    // siblings are consulted only after the exact subtree misses.
    //
    // Reads are budgeted: one per component (all the exact-first descent
    // needs, so anything it reaches is never cut off) plus
    // MAX_CASE_VARIANT_BACKTRACK_READS for backtracking. Past the budget,
    // unexplored branches are not read, and the search reports ambiguous
    // rather than claim a unique hit or a definite miss.
    let directory_reads_left =
        the_components.length + MAX_CASE_VARIANT_BACKTRACK_READS;
    let budget_exhausted = false;
    const walk = (
        current_dir: string,
        comp_idx: number,
        had_case_mismatch: boolean,
    ): PathCaseOutcome => {
        const my_component = the_components[comp_idx]!;
        const my_is_final = comp_idx === the_components.length - 1;
        if (directory_reads_left <= 0) {
            budget_exhausted = true;
            return { kind: 'missing', requested: resolved_fs_path };
        }
        directory_reads_left--;
        let my_entries: RichDirent[];
        try {
            my_entries = the_fs.readdirSync(current_dir, {
                withFileTypes: true,
            });
        } catch {
            return { kind: 'missing', requested: resolved_fs_path };
        }

        if (!my_is_final) {
            // ── Non-final: must find a directory ─────────────────────────────
            // Exact-before-case priority; symlinks are followed via
            // entry_is_dir so a symlinked directory is treated as a directory.
            const my_exact = my_entries.find(
                e => e.name === my_component &&
                    entry_is_dir(e, join_path(current_dir, e.name), the_fs),
            );
            if (my_exact !== undefined) {
                const my_outcome = walk(
                    join_path(current_dir, my_exact.name),
                    comp_idx + 1,
                    had_case_mismatch,
                );
                if (my_outcome.kind !== 'missing') {
                    return my_outcome;
                }
            }
            // Case-insensitive directory matches (symlinks followed). Every
            // branch that resolves contributes its hits; a single hit is the
            // author's intended file, two or more are ambiguous.
            const the_hits: string[] = [];
            for (const my_entry of my_entries) {
                if (
                    my_entry.name === my_component ||
                    !ascii_ci_equal(my_entry.name, my_component) ||
                    !entry_is_dir(
                        my_entry,
                        join_path(current_dir, my_entry.name),
                        the_fs,
                    )
                ) {
                    continue;
                }
                const my_outcome = walk(
                    join_path(current_dir, my_entry.name),
                    comp_idx + 1,
                    true,
                );
                if (my_outcome.kind === 'ambiguous') {
                    the_hits.push(...my_outcome.matches);
                } else if (my_outcome.kind !== 'missing') {
                    the_hits.push(my_outcome.path);
                }
                // Two hits prove ambiguity; reading further siblings could
                // only spend the budget (and mislabel the result truncated).
                if (the_hits.length > 1) {
                    return {
                        kind: 'ambiguous',
                        requested: resolved_fs_path,
                        matches: the_hits,
                    };
                }
            }
            // A search the budget cut short is inconclusive, so it reports
            // ambiguous (flagged `truncated`): neither a lone hit nor (in
            // resolve_forward_call_rich) a lower-priority candidate may be
            // chosen in place of matches it never read. Branches that cannot
            // be read or stat'ed count as absent, as they do throughout the
            // walk and the shared symlink-aware entry helpers.
            if (budget_exhausted) {
                return {
                    kind: 'ambiguous',
                    requested: resolved_fs_path,
                    matches: the_hits,
                    truncated: true,
                };
            }
            if (the_hits.length === 1) {
                return {
                    kind: 'case_only',
                    path: the_hits[0]!,
                    requested: resolved_fs_path,
                };
            }
            // No directory match (count: 0)
            return { kind: 'missing', requested: resolved_fs_path };
        }

        // ── Final component ───────────────────────────────────────────────────
        // For directory targets (cd) the leaf must be a directory; otherwise a
        // file. The predicate follows symlinks via the shared entry helpers.
        const entry_matches_target = (
            e: RichDirent,
            full: string,
        ): boolean =>
            target_kind === 'directory'
                ? entry_is_dir(e, full, the_fs)
                : entry_is_file(e, full, the_fs);

        // Candidate names: the component itself, plus (when no extension and
        // try_do_fallback) the component + '.do'. Directory mode disables the
        // `.do` fallback, so the candidate list is just the component.
        const the_candidates: string[] = [my_component];
        if (try_do_fallback && !has_extension(my_component)) {
            the_candidates.push(`${my_component}.do`);
        }

        // Step 1: exact leaf match (candidates in order); symlinks followed so
        // a symlinked file/directory is treated as its target kind.
        for (const my_cand of the_candidates) {
            const my_exact_file = my_entries.find(
                e => e.name === my_cand &&
                    entry_matches_target(e, join_path(current_dir, e.name)),
            );
            if (my_exact_file !== undefined) {
                const my_full = join_path(current_dir, my_exact_file.name);
                if (had_case_mismatch) {
                    return {
                        kind: 'case_only',
                        path: my_full,
                        requested: resolved_fs_path,
                    };
                }
                return { kind: 'exact', path: my_full };
            }
        }

        // Step 2: case-insensitive leaf matches over the candidate set.
        // Collect all (distinct) entries whose names ci-match any candidate
        // and are of the target kind; symlinks are followed.
        const the_ci_files: string[] = [];
        const seen_names = new Set<string>();
        for (const my_cand of the_candidates) {
            for (const my_entry of my_entries) {
                if (
                    ascii_ci_equal(my_entry.name, my_cand) &&
                    entry_matches_target(
                        my_entry,
                        join_path(current_dir, my_entry.name),
                    ) &&
                    !seen_names.has(my_entry.name)
                ) {
                    seen_names.add(my_entry.name);
                    the_ci_files.push(
                        join_path(current_dir, my_entry.name),
                    );
                }
            }
        }

        if (the_ci_files.length === 1) {
            return {
                kind: 'case_only',
                path: the_ci_files[0]!,
                requested: resolved_fs_path,
            };
        }
        if (the_ci_files.length > 1) {
            return {
                kind: 'ambiguous',
                requested: resolved_fs_path,
                matches: the_ci_files,
            };
        }
        return { kind: 'missing', requested: resolved_fs_path };
    };

    const my_outcome = walk(chosen_root, 0, false);
    switch (my_outcome.kind) {
        case 'exact':
        case 'case_only':
            return { ...my_outcome, path: finish(my_outcome.path) };
        case 'ambiguous':
            return {
                ...my_outcome,
                matches: my_outcome.matches.map(finish),
            };
        case 'missing':
            return my_outcome;
    }
}

// ─── Host filesystem case-sensitivity detection ──────────────────────────────

/**
 * Cache for host case-sensitivity results, keyed by seed path.
 * Used only when `fs` is not injected; injected-fs tests bypass the cache
 * for determinism.
 */
const case_sensitivity_cache = new Map<string, boolean>();

/**
 * Detect whether the host filesystem is case-sensitive by flipping the case
 * of the first ASCII letter in the seed path and checking if the flipped path
 * exists.
 *
 * Returns:
 * - true (case-sensitive) if flipped path does NOT exist, or if no ASCII
 *   letter can be flipped (assume case-sensitive as default)
 * - false (case-insensitive) if flipped path DOES exist
 *
 * Results are cached per seed path when `fs` is not injected.
 * When `fs` is injected (for testing), the cache is bypassed for determinism.
 */
export function host_is_case_sensitive(
    seed_existing_dir: string,
    fs?: { existsSync(p: string): boolean },
): boolean {
    // If fs is injected, bypass the cache for determinism in tests
    if (fs !== undefined) {
        return check_case_sensitivity(seed_existing_dir, fs);
    }

    // Check the cache
    const cached = case_sensitivity_cache.get(seed_existing_dir);
    if (cached !== undefined) {
        return cached;
    }

    // Compute and cache the result
    const result = check_case_sensitivity(seed_existing_dir, {
        existsSync: p => node_fs.existsSync(p),
    });
    case_sensitivity_cache.set(seed_existing_dir, result);
    return result;
}

/**
 * Flip the case of a single ASCII letter in `char` (A–Z ↔ a–z).
 * Returns the flipped character, or `null` if `char` is not an ASCII letter.
 */
function flip_ascii_case(char: string): string | null {
    const code = char.charCodeAt(0);
    if (code >= 65 && code <= 90) return String.fromCharCode(code + 32);
    if (code >= 97 && code <= 122) return String.fromCharCode(code - 32);
    return null;
}

/**
 * Core logic: flip the case of the first ASCII letter found in the leaf
 * (last path segment) of `seed_existing_dir` and check if the flipped path
 * exists. This ensures the probe is on the same filesystem volume as the
 * seed, rather than reflecting a parent directory on a different mount.
 *
 * If the leaf has no ASCII letter, walk up to the nearest ancestor segment
 * that does. If no ASCII letter exists anywhere, assume case-sensitive.
 */
function check_case_sensitivity(
    seed_existing_dir: string,
    fs: { existsSync(p: string): boolean },
): boolean {
    const sep = '/';
    // Normalise Windows separators before splitting
    const norm_seed = seed_existing_dir.replace(/\\/g, sep);
    // Split into segments; filter empty strings from leading '/'
    const the_segments = norm_seed.split(sep);

    // Walk segments from leaf to root looking for one that has an ASCII letter
    for (let seg_idx = the_segments.length - 1; seg_idx >= 0; seg_idx--) {
        const my_seg = the_segments[seg_idx]!;
        // Find the first ASCII letter within this segment
        for (let char_idx = 0; char_idx < my_seg.length; char_idx++) {
            const my_char = my_seg[char_idx]!;
            const my_flipped = flip_ascii_case(my_char);
            if (my_flipped === null) continue;

            // Build the flipped segment
            const my_flipped_seg =
                my_seg.slice(0, char_idx) +
                my_flipped +
                my_seg.slice(char_idx + 1);

            // Reconstruct the path with the flipped segment
            const the_flipped_parts = [
                ...the_segments.slice(0, seg_idx),
                my_flipped_seg,
                ...the_segments.slice(seg_idx + 1),
            ];
            const my_flipped_path = the_flipped_parts.join(sep);

            if (fs.existsSync(my_flipped_path)) {
                return false; // case-insensitive
            }
            return true; // case-sensitive
        }
    }

    // No ASCII letter anywhere in path; assume case-sensitive
    return true;
}

/**
 * Return the deepest workspace root that strictly contains `dir_path`
 * (i.e. `dir_path` starts with `root + path.sep`, after normalising
 * separators). Returns `null` when no root contains `dir_path`.
 * Unlike `get_workspace_root_for_path` there is NO fallback to
 * `workspace_roots[0]` — callers can rely on `null` meaning "truly
 * outside every workspace root".
 */
function find_strict_containing_root(
    workspace_roots: string[],
    dir_path: string,
    platform: PathPlatform,
): string | null {
    // Normalise separators so POSIX paths match on all platforms, and
    // the drive letter's case on Windows.
    const norm_dir = slashed_comparison_path(dir_path, platform);
    let best_root: string | null = null;
    let best_length = -1;
    for (const my_root of workspace_roots) {
        const my_norm = slashed_comparison_path(my_root, platform);
        const my_prefix = my_norm.endsWith('/') ? my_norm : my_norm + '/';
        if (
            (norm_dir === my_norm || norm_dir.startsWith(my_prefix)) &&
            my_norm.length > best_length
        ) {
            best_root = my_root;
            best_length = my_norm.length;
        }
    }
    return best_root;
}

/**
 * True when a forward call is a static call worth resolving into a
 * callee edge: not macro-interpolated AND carrying non-empty path text.
 * The `raw_path` guard keeps a degenerate empty path from keying a
 * spurious caller-dir edge. Shared by every forward-call consumer so the
 * gate stays identical across the dependency graph, scope-resolver,
 * forward-scope resolver, and the debug log.
 */
export function is_resolvable_static_call(
    call: { is_static: boolean; raw_path: string },
): boolean {
    return call.is_static && call.raw_path.length > 0;
}

/**
 * Project a `PathCaseOutcome` to the filesystem path a callee should be
 * keyed by: the real on-disk-cased path for `exact`/`case_only`,
 * otherwise the `requested` (WD-joined) path for `ambiguous`/`missing`.
 * Shared by the dependency graph and the scope-resolver reverse-dep
 * keying so both agree.
 */
export function outcome_fs_path(outcome: PathCaseOutcome): string {
    return outcome.kind === 'exact' || outcome.kind === 'case_only'
        ? outcome.path
        : outcome.requested;
}

/**
 * True when a `case_only` outcome matched a DIRECTORY component
 * case-insensitively, not just the file name. Such an outcome depends on
 * which case-variant directories exist (a new `HELPERS/` or a symlink
 * `HELPERS -> Helpers` makes it ambiguous), which no Stata-file event
 * reports.
 */
export function case_only_matched_directory(
    outcome: { path: string; requested: string },
    platform: PathPlatform = process.platform,
): boolean {
    // The drive letter's case is not a directory-casing mismatch.
    const dir_of = (fs_path: string): string =>
        node_path.posix.dirname(slashed_comparison_path(fs_path, platform));
    return dir_of(outcome.path) !== dir_of(outcome.requested);
}

/**
 * Display strings for a `case_only` resolution's diagnostic: the path as
 * the source wrote it, paired with the on-disk path spelled with the same
 * number of trailing components (`scripts/tables/x.do` pairs with
 * `Scripts/tables/x.do`), whichever base — working directory, script
 * directory, or workspace root — the path resolved against. Absolute
 * paths and paths with `.`/`..` segments cannot be paired that way; both
 * sides are then shown relative to `display_dir`.
 */
export function case_mismatch_display_paths(
    raw_path: string,
    outcome: { path: string; requested: string },
    display_dir: string,
    platform: PathPlatform = process.platform,
): { requested: string; on_disk: string } {
    const the_path = path_module_for(platform);
    const my_normalized_raw = raw_path.replace(/\\/g, '/');
    const my_is_abs =
        the_path.isAbsolute(my_normalized_raw) ||
        /^[a-zA-Z]:\//.test(my_normalized_raw);
    const the_raw_parts = my_normalized_raw
        .split('/')
        .filter(my_part => my_part.length > 0);
    const my_count = the_raw_parts.length;
    // Drive letters are compared without regard to case on Windows.
    const the_requested_parts = slashed_comparison_path(
        outcome.requested,
        platform,
    ).split('/');
    const the_real_parts = slashed_comparison_path(outcome.path, platform)
        .split('/');
    // `requested` is the base joined with the as-written path, so its
    // trailing components are exactly the as-written ones; check rather
    // than assume, and fall back if a caller passed something else. The
    // base itself must match the disk exactly: when the miscasing is in
    // the base (a miscased working directory), the suffixes are spelled
    // alike and pairing them would hide the discrepancy.
    const my_base_count = the_requested_parts.length - my_count;
    const my_pairs =
        !my_is_abs &&
        my_count > 0 &&
        the_raw_parts.every(my_part => my_part !== '.' && my_part !== '..') &&
        my_base_count >= 0 &&
        the_real_parts.length === the_requested_parts.length &&
        the_requested_parts.slice(my_base_count).join('/') ===
            the_raw_parts.join('/') &&
        the_requested_parts.slice(0, my_base_count).join('/') ===
            the_real_parts.slice(0, my_base_count).join('/');
    if (my_pairs) {
        return {
            requested: the_raw_parts.join('/'),
            on_disk: the_real_parts.slice(-my_count).join('/'),
        };
    }
    const relative_to_display_dir = (fs_path: string): string =>
        the_path.relative(display_dir, fs_path).replace(/\\/g, '/') ||
        fs_path;
    return {
        requested: relative_to_display_dir(outcome.requested),
        on_disk: relative_to_display_dir(outcome.path),
    };
}

// ─── WD-join / script-relative / workspace-root fallback helper ──────────────

/**
 * Resolve a forward call through an ordered three-tier candidate chain.
 *
 * Candidates are tried in order; skipping duplicates and skipping WD/
 * workspace candidates when `raw_path` is absolute:
 *
 *   1. **WD-join** — `normalize(join(working_directory, raw_path))` when
 *      `working_directory` is set AND `raw_path` is relative.
 *   2. **Script-relative** — `path.resolve(caller_dir, raw_path)`.
 *      (`path.resolve` handles absolute `raw_path` correctly.)
 *   3. **Workspace-root-relative** — `normalize(join(root, raw_path))` where
 *      `root` is the deepest `options.workspace_roots` entry that contains
 *      `caller_dir`, when `raw_path` is relative and such a root exists and
 *      the candidate is not already in the list.
 *
 * Resolution loop rules:
 *   - `exact` or `case_only` → return immediately.
 *   - `ambiguous` → return immediately (NEVER fall through; this preserves
 *     the round-A fix: an ambiguous WD-join stays ambiguous).
 *   - `missing` → continue to next candidate.
 *   - After all candidates: return the FIRST candidate's outcome so the
 *     diagnostic's `requested` reflects the primary (WD-joined) attempt.
 *
 * All three consumers — forward-scope-resolver, dependency-graph, and
 * scope-resolver's reverse-dep helper — call this function so they all
 * agree on which URI is the callee.
 *
 * @param raw_path          - Path exactly as written in source.
 * @param caller_dir        - dirname of the caller file's fsPath.
 * @param working_directory - Effective WD at the call site, or undefined.
 * @param options           - workspace_roots and optional fs override.
 *                            `missed_candidates`, when provided, receives
 *                            every path that was probed and MISSED before
 *                            the winning resolution: each losing
 *                            candidate, its implicit `.do`-fallback
 *                            variant (when the leaf has no extension —
 *                            mirroring resolve_path_rich's internal
 *                            fallback), and the winning candidate's own
 *                            as-written form when the winner resolved
 *                            through the internal fallback or case
 *                            correction. The forward-closure memo (#234)
 *                            records these as dependents so that creating
 *                            a file at a higher-priority path evicts
 *                            closures that resolved through a fallback.
 */
export function resolve_forward_call_rich(
    raw_path: string,
    caller_dir: string,
    working_directory: string | undefined,
    options?: {
        workspace_roots?: string[];
        fs?: RichResolveFs;
        missed_candidates?: string[];
        /** Path rules to apply (default: the host's). */
        platform?: PathPlatform;
    },
): PathCaseOutcome {
    const platform = options?.platform ?? process.platform;
    const the_path = path_module_for(platform);
    const my_normalized_raw = raw_path.replace(/\\/g, '/');
    const my_is_abs =
        the_path.isAbsolute(my_normalized_raw) ||
        /^[a-zA-Z]:\//.test(my_normalized_raw);

    // ── Build ordered candidate list (deduped) ────────────────────────────
    const the_candidates: string[] = [];

    // Tier 1: WD-join (relative paths only)
    if (working_directory && !my_is_abs) {
        // `C:foo.do` on the working directory's drive is `foo.do` there.
        const my_wd_candidate = the_path.normalize(
            the_path.join(
                working_directory,
                drive_relative_rest(
                    my_normalized_raw, working_directory, platform,
                ),
            ),
        );
        the_candidates.push(my_wd_candidate);
    }

    // Tier 2: script-relative (path.resolve handles absolute raw_path)
    const my_script_relative = the_path.resolve(caller_dir, raw_path);
    if (!the_candidates.includes(my_script_relative)) {
        the_candidates.push(my_script_relative);
    }

    // Tier 3: workspace-root-relative (relative paths only, skip if no
    // workspace_roots or candidate already present).
    // STRICT containment: only add this candidate when caller_dir is
    // actually INSIDE a workspace root. Do NOT use
    // get_workspace_root_for_path here — it falls back to
    // workspace_roots[0] when nothing matches, which would add a
    // spurious candidate for callers outside the workspace.
    if (!my_is_abs && options?.workspace_roots?.length) {
        const my_strict_root = find_strict_containing_root(
            options.workspace_roots,
            caller_dir,
            platform,
        );
        if (my_strict_root !== null) {
            const my_root_candidate = the_path.normalize(
                the_path.join(
                    my_strict_root,
                    drive_relative_rest(
                        my_normalized_raw, my_strict_root, platform,
                    ),
                ),
            );
            if (!the_candidates.includes(my_root_candidate)) {
                the_candidates.push(my_root_candidate);
            }
        }
    }

    const my_rich_opts: RichResolveOptions = {
        try_do_fallback: true,
        workspace_roots: options?.workspace_roots,
        fs: options?.fs,
        platform,
    };

    // Report every probe variant of `candidate` that the winning path did
    // not satisfy: the candidate as written, plus its implicit
    // `.do`-fallback variant when the leaf has no extension (the same
    // fallback resolve_path_rich applies internally). A file appearing at
    // any of these would change what a fresh resolution returns.
    const push_missed_probes = (
        candidate: string,
        winning_path: string | undefined,
    ): void => {
        const collector = options?.missed_candidates;
        if (!collector) {
            return;
        }
        // The candidate won exactly as written: resolve_path_rich
        // short-circuits before probing the `.do` variant, so nothing
        // about this candidate was missed. (A candidate that differs
        // from the canonical winner only in drive-letter case or
        // separators skips this guard — that degrades to recording the
        // variants, i.e. harmless over-invalidation.)
        if (winning_path === candidate) {
            return;
        }
        const the_variants = [candidate];
        if (!has_extension(the_path.basename(candidate))) {
            the_variants.push(candidate + '.do');
        }
        for (const my_variant of the_variants) {
            if (my_variant !== winning_path) {
                collector.push(my_variant);
            }
        }
    };

    // ── Resolution loop ───────────────────────────────────────────────────
    let my_first_outcome: PathCaseOutcome | undefined;
    for (const my_candidate of the_candidates) {
        const my_outcome = resolve_path_rich(my_candidate, my_rich_opts);
        if (!my_first_outcome) {
            my_first_outcome = my_outcome;
        }
        if (my_outcome.kind === 'exact' || my_outcome.kind === 'case_only') {
            // The winner may have resolved through the internal `.do`
            // fallback or case correction — its as-written variants that
            // did NOT match are still misses worth reporting.
            push_missed_probes(my_candidate, my_outcome.path);
            return my_outcome;
        }
        // Ambiguous: STOP — never fall through (round-A fix preserved).
        if (my_outcome.kind === 'ambiguous') {
            return my_outcome;
        }
        // missing: continue to next candidate, reporting the misses so
        // callers can invalidate cached resolutions if a file appears.
        push_missed_probes(my_candidate, undefined);
    }

    // All candidates missing (or list was somehow empty): return the first
    // outcome so callers see the primary (WD-joined) `requested` path.
    if (my_first_outcome) {
        return my_first_outcome;
    }
    // Unreachable: the candidate list always has at least the script-relative
    // entry. Return a well-formed missing outcome to satisfy the type.
    return { kind: 'missing', requested: raw_path };
}

// ─── cd working-directory timeline (issue #252) ──────────────────────────────

/** One step of the effective-working-directory timeline. */
export interface CdTimelineEntry {
    /** Start position of the `cd` command that established `wd`. */
    cd_pos: Position;
    /** Effective WD after this `cd` (undefined => script-relative). */
    wd: string | undefined;
}

/** Source-ordered working-directory timeline produced by `build_cd_timeline`. */
export interface CdTimeline {
    /** Effective WD before the first `cd` (undefined => script-relative). */
    starting_wd: string | undefined;
    /** Entries in ascending `cd_pos` order. */
    entries: CdTimelineEntry[];
}

/** True when `a` is strictly before `b` (line, then character). */
function position_before(a: Position, b: Position): boolean {
    return a.line < b.line || (a.line === b.line && a.character < b.character);
}

/**
 * The effective working directory for a call at `pos`: the WD established by
 * the latest `cd` whose position is STRICTLY before `pos`, else the timeline's
 * starting WD. Ordering is by full source position (line, then character) — not
 * line alone — so it stays correct if a `cd` and a call ever share a line. (In
 * practice each top-level statement occupies its own line under the default
 * `#delimit cr`; `#delimit ;` multi-statement lines are not produced as cd
 * commands today — see detect_cd_command's known limitation.)
 */
export function wd_for_position(
    timeline: CdTimeline,
    pos: Position,
): string | undefined {
    let my_wd = timeline.starting_wd;
    for (const my_entry of timeline.entries) {
        if (position_before(my_entry.cd_pos, pos)) {
            my_wd = my_entry.wd;
        } else {
            // Entries are sorted ascending; once one is not before pos, none
            // after it can be either.
            break;
        }
    }
    return my_wd;
}

/**
 * Build the effective working-directory timeline for a file by walking its
 * top-level `cd` commands in source (position) order, resolving each target
 * directory against the filesystem so the WD carries the REAL on-disk casing.
 *
 * Using the real-cased directory prevents a cascade: if `cd "raw"` (on-disk
 * `Raw`) left the WD lower-cased, every later `do`/`run`/`include` resolved
 * through it would also be flagged as a case mismatch. Resolving once here
 * keeps later calls exact.
 *
 * Outcomes per static `cd`:
 *  - `exact`     → WD becomes the real path; no diagnostic.
 *  - `case_only` → WD becomes the real-cased path; emit `path_case_mismatch`.
 *  - `missing`   → WD becomes the normalized joined path (preserve the author's
 *                  intent so later calls resolve against where they MEANT to
 *                  be); emit a `missing_directory` warning.
 *  - `ambiguous` → WD is LEFT UNCHANGED (no safe choice); emit a warning.
 *
 * Non-static `cd` commands are ignored entirely (the analyzer only records
 * static ones), so dynamic/`capture`/bare `cd` never poison the timeline.
 *
 * The returned `diagnostics` are always computed; callers decide whether to
 * emit them (only the diagnostic-owner file at depth 0 should — every producer
 * that merely re-stamps forward calls discards them to avoid double emission).
 *
 * `depends_on_directory_casing` is true when some target resolved
 * `case_only` or `ambiguous`: the timeline then depends on which
 * case-variant directories exist, which no Stata-file event reports.
 */
export function build_cd_timeline(params: {
    starting_wd: string | undefined;
    caller_dir: string;
    cd_commands: CdCommand[];
    workspace_roots?: string[];
    fs?: RichResolveFs;
    /** Path rules to apply (default: the host's). */
    platform?: PathPlatform;
}): {
    timeline: CdTimeline;
    diagnostics: DirectiveDiagnostic[];
    depends_on_directory_casing: boolean;
} {
    const { starting_wd, caller_dir, cd_commands, workspace_roots, fs } = params;
    const platform = params.platform ?? process.platform;
    const the_path = path_module_for(platform);
    const the_diagnostics: DirectiveDiagnostic[] = [];
    const the_entries: CdTimelineEntry[] = [];
    let depends_on_directory_casing = false;

    // Process static cd commands in ascending position order. Tolerate an
    // absent list (defensive: some callers/mocks omit cd_commands).
    const the_statics = (cd_commands ?? [])
        .filter(c => c.is_static && c.raw_path.length > 0)
        .sort((a, b) =>
            position_before(a.range.start, b.range.start) ? -1 :
            position_before(b.range.start, a.range.start) ? 1 : 0,
        );

    let current_wd = starting_wd;
    for (const my_cd of the_statics) {
        // Stata resolves `cd` against the CURRENT working directory only (or an
        // absolute path) — NOT via do/run/include's script-relative or
        // workspace-root fallbacks. Build the single candidate accordingly so a
        // missing WD-relative target stays missing (and is diagnosed) instead
        // of silently snapping to a same-named directory beside the script.
        const my_normalized_raw = my_cd.raw_path.replace(/\\/g, '/');
        const my_is_abs =
            the_path.isAbsolute(my_normalized_raw) ||
            /^[a-zA-Z]:\//.test(my_normalized_raw);
        const my_candidate = my_is_abs
            ? the_path.normalize(my_normalized_raw)
            : current_wd
                ? the_path.normalize(the_path.join(
                    current_wd,
                    drive_relative_rest(
                        my_normalized_raw, current_wd, platform,
                    ),
                ))
                : the_path.resolve(caller_dir, my_cd.raw_path);
        const my_outcome = resolve_path_rich(my_candidate, {
            workspace_roots,
            fs,
            target_kind: 'directory',
            platform,
        });

        if (my_outcome.kind === 'exact') {
            current_wd = my_outcome.path;
        } else if (my_outcome.kind === 'case_only') {
            current_wd = my_outcome.path;
            depends_on_directory_casing = true;
            the_diagnostics.push(
                make_cd_case_mismatch_diagnostic(
                    my_cd, my_outcome, caller_dir, workspace_roots, platform,
                ),
            );
        } else if (my_outcome.kind === 'missing') {
            // Preserve the author's intent: later relative calls resolve against
            // where the cd MEANT to go, even though it is not on disk now.
            current_wd = my_outcome.requested;
            the_diagnostics.push({
                message:
                    `Cannot change directory: "${my_cd.raw_path}" ` +
                    `(directory not found)`,
                range: my_cd.range,
                severity: 'warning',
                kind: 'missing_directory',
                code: StataDiagnosticCode.CROSS_FILE_MISSING_FILE,
            });
        } else {
            // ambiguous: two or more case-insensitive matches, or a search
            // too large to finish — no safe choice. Leave the WD unchanged
            // so we do not poison later resolution.
            depends_on_directory_casing = true;
            the_diagnostics.push({
                message:
                    `Ambiguous directory for cd: "${my_cd.raw_path}" ` +
                    (my_outcome.truncated
                        ? `(too many case-variant directories to search)`
                        : `(multiple case-insensitive matches)`),
                range: my_cd.range,
                severity: 'warning',
                kind: 'missing_directory',
                code: StataDiagnosticCode.CROSS_FILE_MISSING_FILE,
            });
        }
        the_entries.push({ cd_pos: my_cd.range.start, wd: current_wd });
    }

    return {
        timeline: { starting_wd, entries: the_entries },
        diagnostics: the_diagnostics,
        depends_on_directory_casing,
    };
}

/** Build the `path_case_mismatch` diagnostic for a case-only `cd` target. */
function make_cd_case_mismatch_diagnostic(
    cd: CdCommand,
    outcome: { kind: 'case_only'; path: string; requested: string },
    caller_dir: string,
    workspace_roots: string[] | undefined,
    platform: PathPlatform,
): DirectiveDiagnostic {
    const the_path = path_module_for(platform);
    const my_display = case_mismatch_display_paths(
        cd.raw_path,
        outcome,
        caller_dir,
        platform,
    );
    const my_seed = workspace_roots
        ? (get_workspace_root_for_path(
            workspace_roots, outcome.path, platform,
        ) ?? the_path.dirname(outcome.path))
        : the_path.dirname(outcome.path);
    return {
        message:
            `Path "${my_display.requested}" does not match the directory ` +
            `on disk "${my_display.on_disk}"; Stata will not find it on ` +
            `case-sensitive filesystems (Linux). Update the path to match.`,
        range: cd.range,
        severity: 'warning',
        kind: 'path_case_mismatch',
        code: StataDiagnosticCode.PATH_CASE_MISMATCH,
        case_mismatch_seed_dir: my_seed,
    };
}

/**
 * Re-stamp each command-sourced forward call's `working_directory` from the
 * cd timeline (issue #252). Directive-sourced calls keep their WD unchanged
 * (directive behavior is intentionally untouched). Returns a new array; the
 * input calls are not mutated.
 */
export function apply_cd_timeline(
    forward_calls: ForwardCall[],
    timeline: CdTimeline,
): ForwardCall[] {
    return forward_calls.map(my_call => {
        if (my_call.source !== 'command') {
            return my_call;
        }
        return {
            ...my_call,
            working_directory: wd_for_position(timeline, my_call.range.start),
        };
    });
}
