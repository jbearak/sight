# Configuration

The extension supports the following configuration options. All settings are prefixed with `sight.` and can be configured in VS Code's Settings UI or in your `settings.json` file.

## Contents

- [Diagnostics](#diagnostics)
  - [Forward Reference Detection](#forward-reference-detection)
- [Tuning autocomplete behavior](#tuning-autocomplete-behavior)
  - [Changing settings](#changing-settings)
  - [Stopping Tab from accepting suggestions](#stopping-tab-from-accepting-suggestions)
- [Indexing](#indexing)
- [ADO Paths](#ado-paths)
- [Comments](#comments)
- [Project Configuration File](#project-configuration-file)
- [See Also](#see-also)

## Diagnostics

Control how the LSP reports errors, warnings, and other diagnostics.

| Setting                                        | Type    | Default         | Description                                                                                                           |
| ---------------------------------------------- | ------- | --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `sight.diagnostics.enabled`                    | boolean | `true`          | Enable or disable all diagnostics                                                                                     |
| `sight.diagnostics.severity.undefinedMacro`    | enum    | `"warning"`     | Severity level for undefined macro references. Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"`    |
| `sight.diagnostics.severity.undefinedVariable` | enum    | `"off"`         | [Experimental] Severity level for undefined variable references. Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"` |
| `sight.diagnostics.severity.styleWarnings`     | enum    | `"information"` | Severity level for style warnings; no diagnostic uses it at present. Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"` |
| `sight.diagnostics.severity.malformedOperator` | enum    | `"warning"`     | Severity for malformed operator diagnostics (e.g., `= =` instead of `==`). Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"` |
| `sight.diagnostics.severity.spacedCompoundOperator` | enum | `"information"` | Severity for spaced compound operator diagnostics that Stata accepts as the compact form (e.g., `< =` → `<=`). Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"` |
| `sight.diagnostics.severity.invalidOperatorSequence` | enum | `"error"`     | Severity for invalid operator sequence diagnostics (e.g., `< \|`). Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"` |
| `sight.diagnostics.severity.cStyleLogicalInControlFlow` | enum | `"information"` | Severity for C-style logical operators (`&&`, `\|\|`) in if/else if control flow statements. These work but are stylistically discouraged. Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"` |
| `sight.diagnostics.severity.chainedComparison` | enum | `"warning"`     | Severity for suspicious chained comparisons (e.g., `a != b != c`). Stata evaluates comparisons left-to-right, not as a mathematical chain. Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"` |
| `sight.diagnostics.severity.literalMacroAdjacency` | enum | `"hint"`     | Severity for a literal placed directly against a macro reference in an expression (e.g., `a == 1\`b'`). Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"` |
| `sight.diagnostics.severity.emptyForvaluesRange` | enum | `"warning"`     | Severity for a `forvalues` range of numeric literals that runs no times (e.g., `forvalues i = 3/1`, where `a/b` counts up). Options: `"error"`, `"warning"`, `"information"`, `"hint"`, `"off"` |
| `sight.diagnostics.indentation`                | boolean | `false`         | Enable indentation diagnostics (missing indentation in blocks, unnecessary indentation after comments)                |

When the scope resolver can prove a referenced macro or variable exists but is
unreachable, Sight replaces the generic undefined-symbol diagnostic with a more
specific `OUT_OF_SCOPE_SYMBOL` message at the same severity. This applies when
the symbol is defined later in the same file, defined after the relevant call
site in another file, or excluded because local macros do not inherit through
`do`/`run`. If the underlying undefined diagnostic is disabled, the rewrite is
also suppressed.

<a name="why-indentation-diagnostics-disabled"></a>
> **Why Indentation Diagnostics Are Disabled by Default**
>
> Unlike Python, Stata ignores indentation - it's purely stylistic and doesn't affect code execution. Indentation diagnostics are disabled by default for several reasons:
>
> 1. **Stylistic, not semantic**: "Wrong" indentation won't break your code
> 2. **Legacy codebase noise**: Existing codebases may produce many warnings, causing alert fatigue
> 3. **Subjective preferences**: Teams may have different indentation conventions
> 4. **Opt-in philosophy**: Mature LSPs (TypeScript, ESLint) default stylistic rules to off
>
> To enable indentation diagnostics:
> - **VS Code**: Set `sight.diagnostics.indentation` to `true` in Settings
> - **Project config**: Add `[diagnostics] indentation = true` to `sight.toml`

### Forward Reference Detection

The LSP detects "forward references" - using a macro before it's defined in execution order. Stata executes code sequentially, so a macro doesn't exist until the line defining it runs.

**Local macros** must be defined before use within the same file:
```stata
// Warning: `fruit' is not yet defined
local result: list fruit - other
local fruit apple banana
local other banana
```

**Global macros in the same file** must also be defined before use:
```stata
// Warning: file_global is not yet defined
local result: list file_global - other
global file_global value
```

When a `foreach` or `forvalues` loop creates macro names from statically known
iterator values, Sight expands those concrete names and treats them as defined
from the `local` or `global` statement that creates them. A reference later in
the same loop body is in scope; a reference before that statement is still a
forward reference.

```stata
foreach g in age sex educ {
    summarize `g'
    local mean_`g' = r(mean)   // defines mean_age, mean_sex, mean_educ
}
display `mean_age'             // no "undefined macro" warning
```

This covers the common name-building forms — `` local `i' ``,
`` local `i'_suffix ``, `` local prefix_`i' `` — across `foreach VAR in <list>`,
`foreach VAR of local <macro>`, and `forvalues VAR = <range>` when the values
are statically known. When a value is dynamic (e.g. `` forvalues i = 1/`=_N' ``)
the loop is left alone and no names are expanded.

**Global macros from other files** also produce warnings unless the LSP can determine the relationship. By default (`crossFile.backwardDependencies: "auto"`), the LSP scans the workspace at startup to discover which files call which, and automatically resolves parent–child symbol inheritance. It also follows `do`, `run`, and `include` commands within each file for forward resolution. For cases where auto-detection doesn't work (e.g., dynamic paths with macros), you can use explicit directives (`sight: done-by`, `sight: included-by`, `sight: do`, `sight: run`, `sight: include`). The older `@lsp-` forms remain permanent aliases. The workspace indexer provides globals for completions and go-to-definition, but does not suppress undefined macro warnings. See [Cross-File Awareness](cross-file.md) for details.

**First definition wins**: When a macro is defined multiple times, references before the first definition produce warnings, but references after the first definition do not (even if they appear before later redefinitions).

**Locals from `syntax`**: Each argument and option a program's `syntax` declares defines a local, named in lowercase as Stata names it. An option without an argument that starts with a lowercase `no` defines the rest of its name: `syntax [, noCONStant nolog]` defines `` `constant' `` and `` `log' ``, not `` `noconstant' `` or `` `nolog' ``. An uppercase `NO` is part of the name (`NODetail` defines `` `nodetail' ``), and an option with an argument keeps its whole name (`notable(string)` defines `` `notable' ``).

**Macro-creating options**: The analyzer recognizes `local()` and `global()` options on built-in commands (`levelsof`, `glevelsof`) and user-defined programs (via `` c_local `option' `` and `` global `option' `` patterns matching syntax declarations).

**Temporary names**: `tempvar`, `tempname` and `tempfile` define a local for each name they list. `marksample touse` defines `` `touse' ``, which holds the name of the temporary marker variable it creates; its options (`novarlist`, `strok`, `zeroweight`) do not change the name. A name joined to a macro, as in `` marksample tt`i' ``, defines nothing that Sight can know. `mark`, `markout` and `svymarkout` define no local: `mark mk` creates the variable `mk`, and the other two only change an existing marker variable.

**Locals set by `c_local` with a fixed name**: After a call to a program that runs `c_local foo …`, `` `foo' `` is defined from the call on. Hover, go-to-definition and Find References treat the call as a definition of `foo`, in addition to any earlier definitions in the caller. A name joined to a macro, as in `` c_local foo`i' … ``, is known only when the program runs, so Sight defines nothing for it. The same applies to `local`, `global`, `tempvar`, `tempname`, `tempfile`, `args`, `gettoken` and `file read`: `` local foo`i' … `` defines no `foo`, so a later `` `foo' `` is still reported. It also applies to variable, scalar and matrix names: `` gen v`i' = … ``, `egen`, `input`, `rename`, `confirm variable`, `scalar` and `matrix` define no `v`.

<a id="locals-named-by-program-arguments"></a>
**Locals named by program arguments**: A program can set a local in its caller whose name the caller passes as an argument. After `_getrhs rhs`, `` `rhs' `` is defined when `_getrhs` does one of these:

- `args where` (at any position), then `` c_local `where' … ``;
- `` c_local `1' … `` (or `` `2' `` and so on), when nothing before it in the program may have changed the numbered locals (`tokenize` or an abbreviation down to `token`, `macro shift`, `local 1`, or `` local `name' ``). A change after the `c_local` ran does not undo it; a change in an earlier `if` or `else` branch counts as made;
- the first `gettoken where 0 : 0` in the program (first argument only), with no options or only a `parse()` that includes a space, then `` c_local `where' … ``.

This works for calls behind prefixes such as `quietly` or `capture`, to a program that Stata has defined at the call, as the resolved execution scope shows it (see [Cross-file](cross-file.md)): one defined earlier in the same file (also inside an `if` block), a program in a file that ran before the caller did, or one in a file the caller loaded on an earlier statement by `do`, `run` or `include` (at any depth: `run setup.do`, where `setup.do` runs `library.do`) or named in a `sight: do`/`run`/`include` directive. When none of those defines it, the call reaches the ado named after the program (`_getrhs.ado`) in the workspace or on the ado-path, which is what Stata loads. Paths are resolved as for other cross-file symbols, so `run a/lib.do` does not reach a program in `b/lib.do`. A call inside a program body runs whenever the program is called, so it reaches a program defined or loaded anywhere in the file. A program in a workspace `.do` file the caller never loads does not count, nor does one the same file defines only after a top-level call, or one a top-level `program drop` removed before the call. A program already defined at the call is used even when an ado is named after it, as in Stata: after `run overrides.do`, a call uses the `setter` that `overrides.do` defines, not `setter.ado`. The same rule decides which definition's fixed `c_local` names and `local()` options a call gets. The argument must be a plain name separated by spaces. Sight resolves nothing when the argument is a macro, a quoted string, missing, or joined to other text (`rhs,`), or when a macro comes before it, since the macro could expand to any number of words. It also skips a name the program defines a second time. Wherever the warning is suppressed, Go-to-definition, hover, completion and Find References treat the argument word at the call as the local's definition, also for a program reached through another loaded file.

**Mata `st_local` / `st_global`**: The analyzer recognizes the two-argument setter forms `st_local("name", value)` and `st_global("NAME", value)` inside Mata blocks — both the inline `mata:` form and `mata` … `end` / `mata { … }` blocks — and declares the named macro. The name must be a literal double-quoted identifier; dynamic names (variables, expressions, compound quotes, or embedded macro references) are not resolved. The one-argument read form `st_local("name")` does not declare anything. The declaration is forward-only: a reference before the setter is still flagged. For an inline `mata:` setter the macro only becomes visible after the inline statement ends, so a `` `name' `` reference within the same `mata:` unit — including the setter's own value argument (`mata: st_local("x", "`x'")`) — is reported undefined, matching Stata's macro expansion order; references after the statement resolve normally.

## Tuning autocomplete behavior

If autocomplete feels too aggressive, there are a few knobs to adjust.

- **When the completions menu appears.** By default it pops up almost instantly as you type.
  You can delay it, or turn automatic popups off entirely and trigger the menu manually with
  Ctrl+Space.
- **How completions get accepted.** By default both Enter and Tab accept the highlighted
  suggestion when the menu is open. You can turn off Enter (so Enter always inserts a newline),
  turn off Tab (so Tab always indents), or both.

### Changing settings

The first three knobs below are `editor.*` settings. Open the VS Code Settings UI either with
the keyboard (Cmd+, on macOS, Ctrl+, on Windows/Linux) or through the menu (Code → Settings →
Settings on macOS, File → Preferences → Settings on Windows/Linux). Paste the setting ID into
the search box at the top, then change the value inline.

| Setting | Default | What it does / how to change |
| --- | --- | --- |
| `editor.acceptSuggestionOnEnter` | `"on"` | `"on"` accepts on Enter; `"off"` makes Enter always insert a newline; `"smart"` only accepts when the suggestion would change the code. Set to `"off"` if you want Enter to always start a new line, even with the menu open. |
| `editor.quickSuggestionsDelay` | `10` ms | Raise this (e.g., `500`) to delay the popup so it doesn't appear mid-keystroke. Or set `editor.quickSuggestions` to `"off"` entirely and use Ctrl+Space to trigger suggestions on demand. |
| `editor.acceptSuggestionOnCommitCharacter` | `true` | Typing a "commit character" like `.`, `(`, or `:` *both* accepts the highlighted suggestion *and* inserts the character. Set to `false` if you'd rather those characters insert literally and only explicit keys (Tab / Enter) accept. |


### Stopping Tab from accepting suggestions

VS Code doesn't ship an `editor.acceptSuggestionOnTab` toggle — unbinding Tab is a keyboard
shortcut change rather than a setting. Open the Keyboard Shortcuts editor either with the
keyboard (Cmd+K Cmd+S on macOS, Ctrl+K Ctrl+S on Windows/Linux) or through the menu (Code →
Settings → Keyboard Shortcuts on macOS, File → Preferences → Keyboard Shortcuts on
Windows/Linux). Search for `acceptSelectedSuggestion` — the entry bound to Tab is the one you
want. Right-click it and choose **Remove Keybinding**. Tab will now indent even when the
completions menu is open, while Enter still accepts (unless you also changed
`editor.acceptSuggestionOnEnter`).

If you'd rather edit the JSON directly, open `keybindings.json` (from the Keyboard Shortcuts
editor, click the "Open Keyboard Shortcuts (JSON)" icon in the top right) and add:

```json
{
  "key": "tab",
  "command": "-acceptSelectedSuggestion",
  "when": "suggestWidgetVisible && textInputFocus && !editorReadonly"
}
```

The leading `-` removes Tab from that command specifically.

## Indexing

Configure workspace indexing behavior for cross-file features.

Automatic workspace scanning skips dot-prefixed descendant directories before
entering them. This keeps hidden worktrees (for example, `.claude/worktrees`)
and caches out of both `sight check` and the editor's workspace index. The same
rule applies to incremental indexing from file-watcher notifications. Hidden
source filenames such as `.helper.do` remain eligible for indexing.

The rule is relative to each selected workspace or configured ADO root: a root
can itself be hidden or live below hidden ancestors. To work on a hidden
worktree, open that worktree as a workspace folder or use it as the CLI's
`--workspace`. An explicitly selected CLI directory is also entered, with hidden
descendants skipped. Explicit CLI files, files opened directly in the editor,
and explicitly resolved cross-file dependencies remain available for analysis.

This automatic hidden-directory rule is independent of `exclude` patterns;
negated patterns do not re-enable hidden directory scanning.

| Setting                           | Type    | Default  | Description                                      |
| --------------------------------- | ------- | -------- | ------------------------------------------------ |
| `sight.indexWorkspace`            | boolean | `true`   | Enable workspace-wide symbol indexing            |
| `sight.indexing.maxFileSizeBytes` | number  | `500000` | Maximum file size in bytes for indexing (~500KB) |

## Excluding files and directories

### Gitignore rules

Sight respects `.gitignore` by default when discovering workspace files for
`sight check`, the language server's symbol index, and automatic caller
relationships. Files opened in the editor, explicitly named CLI files, and
dependencies resolved through commands or Sight directives remain available
for analysis.

| Setting | Type | Default | Description |
| ------- | ---- | ------- | ----------- |
| `sight.workspace.respectGitignore` | boolean | `true` | Respect `.gitignore` during automatic workspace discovery |

To disable this filtering for both the CLI and editor, set:

```toml
[workspace]
respectGitignore = false
```

For the editor only, use VS Code's `settings.json`:

```json
{
  "sight.workspace.respectGitignore": false
}
```

An explicit value in `sight.toml` overrides the editor setting. In `sight.toml`,
the `respect_gitignore` spelling is also accepted. Setting this to `false` keeps
Sight's configured exclusions and hidden-directory rules in effect.

Sight reads `.gitignore` at the workspace root and in descendant directories.
If the workspace is inside a Git repository, it also reads ancestor
`.gitignore` files up to the nearest directory containing a `.git` file or
directory. Without repository metadata, it starts at the workspace root. A
nested repository follows the selected workspace's ignore hierarchy unless
you select it as a separate workspace root. In overlapping workspace folders,
the deepest selected root determines the applicable rules.

Patterns match case-sensitively and use Gitignore syntax, including anchored
patterns, directory-only rules, and negation. A nested `.gitignore` cannot
re-include files beneath an ignored parent directory. Sight does not require
Git to be installed. It reads only `.gitignore`, ignores symlinked ignore
files, and does not consult global Git exclusions, `.git/info/exclude`, or the
tracked-file index. A matching file is skipped even if Git tracks it.

The policy applies only inside workspace folders. Configured ADO paths outside
the workspace keep their existing discovery behavior. Changes to relevant
`.gitignore` files or this setting refresh the editor's workspace index and
affected diagnostics.

### Configured exclusions

Exclude generated or vendored directories from analysis with workspace-relative
glob patterns. This is most useful for repositories that mix hand-written Stata
source with generated output (for example, downloaded `.do` files under
`output/`) that would otherwise dominate `sight check` results.

| Setting          | Type  | Default | Description                                                          |
| ---------------- | ----- | ------- | -------------------------------------------------------------------- |
| `sight.exclude`  | array | `[]`    | Workspace-relative glob patterns to skip during bulk analysis        |

You can set this in two places:

- **`sight.toml`** at the project root, as `workspace.exclude`. This is
  read by both the editor (LSP server) and the `sight check` CLI:

  ```toml
  [workspace]
  exclude = ["output/**", "**/_generated/**", "**/*.gen.do"]
  ```

- **VS Code settings** — your User `settings.json` or the project's Workspace
  settings (`.vscode/settings.json`) — as the `sight.exclude` key. This affects
  the **editor only**:

  ```jsonc
  {
    "sight.exclude": ["output/**", "**/_generated/**", "**/*.gen.do"]
  }
  ```

> **`sight check` (the CLI used in CI) reads only `sight.toml`** (or a file
> passed with `--config`). It does not read VS Code settings, which are
> client-side and reach only the running LSP server. So to exclude paths from CI
> runs, put them in `sight.toml`. When both are present for the editor, the LSP
> server lets `sight.toml` take precedence over VS Code settings (see
> [Project Configuration File](#project-configuration-file)).

Behavior:

- **`sight check`** does not read or report diagnostics for excluded paths when
  walking a directory (including the default workspace-root walk).
- The **workspace indexer** skips excluded paths when building cross-file
  context.
- **Explicitly-named files are always checked.** `sight check output/foo.do`
  analyzes that file even when `output/**` is excluded; exclusion only filters
  directory walks.
- **Files opened directly in the editor are still analyzed.** Exclusion governs
  bulk scanning and `sight check`, not in-editor live diagnostics — if you open
  a generated file you still get diagnostics and navigation for it.

Patterns use [picomatch](https://github.com/micromatch/picomatch) glob syntax
(`*`, `**`, `?`, `{a,b}`) and are matched relative to the workspace root. A
leading `!` re-includes a previously-excluded path (e.g.
`["output/**", "!output/manifest.do"]`).

`exclude` only applies to files inside your workspace folder. Sight also scans
your configured ADO paths, which normally live outside the workspace.
`exclude` has no effect on those external files. If an ADO path is inside the
workspace, the patterns apply to it. Auto-detected Stata install directories
support help lookups and are not scanned into the workspace symbol index.

## ADO Paths

Configure additional search paths for ADO files.

| Setting          | Type  | Default | Description                              |
| ---------------- | ----- | ------- | ---------------------------------------- |
| `sight.adoPaths` | array | `[]`    | Additional paths to search for ADO files |

Example:

```json
{
  "sight.adoPaths": [
    "/path/to/custom/ado",
    "/another/ado/directory"
  ]
}
```

### Auto-detected Stata install paths

In addition to the paths you configure, Sight automatically consults the standard Stata install and user ado directories when resolving help topics for the SMCL help viewer:

- **macOS:** `/Applications/Stata/ado/{base,site,updates}`, its `StataMP` / `StataSE` / `StataBE` / `StataIC` variants, the StataNow channel directory `/Applications/StataNow/ado/{base,site,updates}`, and `~/Library/Application Support/Stata/ado/{personal,plus}`.
- **Linux:** `/usr/local/stata<version>/ado/{base,site,updates}` and `/opt/stata<version>/…` for versions 13–20, plus unversioned `stata` directories.
- **Windows:** `Stata<version>\ado\{base,site,updates}` under each `Program Files` / `Program Files (x86)` directory that Windows reports via its environment variables.
- All platforms: the legacy `~/ado`, `~/ado/personal`, and `~/ado/plus` conventions.

Only directories that actually exist are used, and the auto-detected paths are only consulted for `.sthlp` lookups — they are not scanned into the workspace symbol index. Use `sight.adoPaths` to override or supplement this list when you install Stata in a non-standard location.

## Comments

Configure the line comment character used by VS Code's toggle comment shortcut.

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `sight.lineCommentStyle` | string | `"//"` | Line comment character used by the toggle comment shortcut. In Stata, `//` can appear anywhere on a line while `*` must be at the start of a line. Options: `"//"`, `"*"` |

To use `*` for comment toggling instead of `//`:

```json
{
    "sight.lineCommentStyle": "*"
}
```

## Project Configuration File

Sight reads `sight.toml` as the portable project configuration file. The LSP
discovers it by walking upward from the active workspace root; `sight check`
will use the same discovery from `--workspace`.

Project config wins over client/editor settings per key. Keys omitted from
`sight.toml` continue to come from editor settings or built-in defaults.

In a multi-root workspace, the project config is loaded only from the first
workspace folder and applied to every document; a separate `sight.toml` in
another folder is not resolved per-root. The server logs a note when it detects
multiple folders. Open one project per window, or place a single `sight.toml`
at a shared root, if you need distinct project settings.

`.sight.json` is no longer supported. Convert its contents to TOML syntax;
renaming the file is not enough because JSON and TOML are different languages.

### Naming convention and case aliasing

The canonical spelling for every setting is **camelCase** (e.g.
`crossFile.maxChainDepth`, `formatting.preserveAlignment`,
`diagnostics.severity.undefinedMacro`). This is the form used throughout this
documentation and matches comparable tools (Pyright, rust-analyzer,
typescript-language-server).

As a permanent guarantee, **every setting also accepts its `snake_case`
spelling as an equivalent alias, and vice-versa** — so you never have to
remember which form a given setting uses. `crossFile.maxChainDepth` and
`cross_file.max_chain_depth` are identical, as are `formatting.preserveAlignment`
and `formatting.preserve_alignment`. Section names alias too
(`crossFile` ≡ `cross_file`), and matching is case-insensitive overall
(`CrossFile` also works). You may even mix conventions within a single config.

This aliasing applies uniformly to **every** configuration entry point:
`sight.toml`, editor `settings.json` (VS Code), and the `initializationOptions`
non-VS-Code clients send (Neovim, Helix, Zed, Claude Code). When two spellings
of the same key appear together and neither is the canonical camelCase form,
both are ignored and a warning is emitted; when one of them is canonical, the
canonical spelling wins.

```toml
indexWorkspace = true
adoPaths = []
lineCommentStyle = "//"
debug = false

[workspace]
exclude = ["output/**"]
respectGitignore = true

[diagnostics]
enabled = true
indentation = false

[diagnostics.severity]
undefinedMacro = "warning"
undefinedVariable = "off"
styleWarnings = "information"
malformedOperator = "warning"
spacedCompoundOperator = "information"
invalidOperatorSequence = "error"
cStyleLogicalInControlFlow = "information"
mixedLogicalOperators = "warning"

[formatting]
indentSize = 4
indentStyle = "spaces"
lineWidth = 80
preferredCommentStyle = "line"
normalizeCommentStyle = false
commentLineWidth = 72
mode = "source-preserving"
preserveAlignment = true

[completion]
cacheSize = 200
prefixMaxItems = 200

[indexing]
maxFileSizeBytes = 500000

[crossFile]
indexWorkspace = true
maxIndexedFiles = 1000
assumeCallSite = "end"
backwardDependencies = "auto"
maxBackwardDepth = 10
maxForwardDepth = 10
maxChainDepth = 20
maxCalleeRevalidations = 10
maxCachedFiles = 2000
maxCachedScopes = 1000
maxCachedForwardClosures = 2000

[crossFile.diagnostics]
missingFile = "warning"
maxDepth = "information"
callSiteIdentification = "information"
caseMismatch = "auto"
```

| Option                                  | Type                 | Default         | Description                                                             |
| --------------------------------------- | -------------------- | --------------- | ----------------------------------------------------------------------- |
| `indexWorkspace`                        | boolean              | `true`          | Global workspace-indexing switch                                        |
| `adoPaths`                              | string array         | `[]`            | Additional ADO search paths                                             |
| `workspace.exclude`                     | string array         | `[]`            | Workspace-relative globs to skip during `sight check` and indexing      |
| `workspace.respectGitignore`             | boolean              | `true`          | Respect `.gitignore` during workspace discovery and indexing           |
| `lineCommentStyle`                      | `"//"` \| `"*"`      | `"//"`         | Line comment style used when formatting resolves `"line"`               |
| `debug`                                 | boolean              | `false`         | Send cross-file cache, dependency, and file-watch detail to the server log. Takes effect without a restart. Warnings and errors are logged either way. |
| `diagnostics.enabled`                   | boolean              | `true`          | Enable diagnostics                                                      |
| `diagnostics.indentation`               | boolean              | `false`         | Enable indentation diagnostics                                          |
| `diagnostics.severity.*`                | severity             | varies          | Severity for diagnostic families                                        |
| `formatting.*`                          | mixed                | varies          | Server formatting behavior                                              |
| `completion.cacheSize`                  | number               | `200`           | Completion cache size                                                   |
| `completion.prefixMaxItems`             | number               | `200`           | Maximum prefix-command completions                                      |
| `indexing.maxFileSizeBytes`             | number               | `500000`        | Maximum indexed file size                                               |
| `crossFile.backwardDependencies`        | `"auto"` \| `"explicit"` | `"auto"`    | `"auto"`: discover parents from workspace scan; `"explicit"`: require directives |
| `crossFile.indexWorkspace`              | boolean              | `true`          | Enable workspace-wide file indexing                                     |
| `crossFile.maxIndexedFiles`             | number               | `1000`          | Maximum files to index                                                  |
| `crossFile.maxBackwardDepth`            | number               | `10`            | Maximum recursion depth for backward directive resolution               |
| `crossFile.maxForwardDepth`             | number               | `10`            | Maximum recursion depth for forward scope resolution                    |
| `crossFile.maxChainDepth`               | number               | `20`            | Maximum combined depth for forward + backward resolution                |
| `crossFile.maxCalleeRevalidations`      | number               | `10`            | Maximum number of open callee documents to revalidate per caller change |
| `crossFile.maxCachedFiles`              | number               | `2000`          | LRU capacity of the parsed-file cache. A memory-safety backstop: eviction only costs recomputation, never correctness. Very low values degrade performance on deep chains. |
| `crossFile.maxCachedScopes`             | number               | `1000`          | LRU capacity of the resolved-scope cache                                 |
| `crossFile.maxCachedForwardClosures`    | number               | `2000`          | LRU capacity of the forward-closure memo (see docs/cross-file.md)        |
| `crossFile.assumeCallSite`              | `"end"` \| `"start"` | `"end"`         | Where to assume call site when not specified and inference fails        |
| `crossFile.diagnostics.missingFile`     | severity             | `"warning"`     | Severity for missing directive file diagnostics                         |
| `crossFile.diagnostics.callSiteIdentification` | severity      | `"information"` | Severity for call site identification diagnostics                       |
| `crossFile.diagnostics.caseMismatch`    | severity + `"auto"`  | `"auto"`        | Severity for case-only path mismatch diagnostics. `"auto"` maps to `information` on case-insensitive filesystems (macOS/Windows) and `warning` on case-sensitive ones (Linux/CI). Independent of `missingFile`; not suppressible via `sight: ignore` — silence with `"off"` or fix the path. |

Severity options: `"error"`, `"warning"`, `"information"`, `"off"` (alias:
`"info"` for `"information"`). `crossFile.diagnostics.caseMismatch` also
accepts `"auto"` (not valid for other cross-file severity keys).

Both `indexWorkspace` and `crossFile.indexWorkspace` default to `true`.
Workspace indexing runs only when both are enabled; setting either to `false`
disables it.

The shared canonical paths and permanent compatibility aliases are specified
in [Shared project configuration schema](shared-config-schema.md).

## See Also

Additional settings are documented alongside their features:
- [Formatting settings](formatting.md#configuration) - Indentation, line width, comment normalization
- [Send to Stata settings](send-to-stata.md#configuration-options) - Stata app, auto-save, cursor advancement, working directory
