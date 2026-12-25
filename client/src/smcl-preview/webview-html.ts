/**
 * Webview HTML Document Builder
 *
 * Assembles a complete HTML document for the SMCL preview webview,
 * including theme-aware CSS, Content Security Policy, and the
 * client-side script for cross-reference navigation.
 */

import { SmclHtmlResult } from './smcl-to-html.js';

export function build_webview_html(
    result: SmclHtmlResult,
    nonce: string,
    title: string
): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<title>${escape_attr(title)}</title>
<style nonce="${nonce}">
${SMCL_CSS}
</style>
</head>
<body>
<div class="smcl-document">
${result.html}
</div>
<script nonce="${nonce}">
${WEBVIEW_SCRIPT}
</script>
</body>
</html>`;
}

function escape_attr(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------------------------------------------------------------------------
// CSS
// ---------------------------------------------------------------------------

const SMCL_CSS = `
/* Base */
body {
    font-family: var(--vscode-editor-font-family, 'Courier New', monospace);
    font-size: var(--vscode-editor-font-size, 14px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    padding: 16px 24px;
    line-height: 1.3;
    max-width: 100ch;
}

/* Help-file title block (first {p2colset} block). */
.smcl-help-title {
    margin: 0.2em 0 1.2em 0;
    padding-bottom: 0.6em;
    border-bottom: 1px solid var(--vscode-panel-border);
}
.smcl-help-title-heading {
    font-size: 1.6em;
    font-weight: bold;
    margin: 0 0 0.2em 0;
}
.smcl-help-subtitle {
    margin: 0;
    font-size: 1.05em;
    color: var(--vscode-descriptionForeground, var(--vscode-foreground));
}
.smcl-help-manlink {
    margin: 0.5em 0 0 0;
    font-size: 0.9em;
    opacity: 0.85;
}

/* Headings */
.smcl-title {
    font-size: 1.3em;
    font-weight: bold;
    border-bottom: 1px solid var(--vscode-panel-border);
    padding-bottom: 6px;
    margin: 1.2em 0 0.6em 0;
}
.smcl-dlgtab {
    font-size: 1.1em;
    font-weight: bold;
    margin: 1em 0 0.4em 4ch;
    padding-bottom: 4px;
    border-bottom: 1px solid var(--vscode-panel-border, #444);
}

/* Horizontal rules */
hr.smcl-hline {
    border: none;
    border-top: 1px solid var(--vscode-panel-border);
    margin: 0.5em 0;
}
.smcl-hline-inline {
    color: var(--vscode-panel-border);
    line-height: 1;
}

/* Code / commands */
code.smcl-cmd,
code.smcl-opt {
    font-family: var(--vscode-editor-font-family, 'Courier New', monospace);
    font-size: 1em;
    background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.1));
    padding: 1px 4px;
    border-radius: 3px;
}

/* Color styles (log file output) */
.smcl-txt { color: var(--vscode-foreground); }
.smcl-cmd { font-weight: bold; }
.smcl-com { font-weight: bold; }
.smcl-res { font-weight: bold; color: var(--vscode-textLink-foreground, #0066cc); }
.smcl-err { color: var(--vscode-errorForeground, #cc0000); }
.smcl-inp { color: var(--vscode-terminal-ansiYellow, #cc6600); }
.smcl-hi  { color: var(--vscode-textLink-foreground, #0066cc); }

/* Paragraphs */
.smcl-p    { margin: 0.3em 0; }
.smcl-pstd { margin: 0.3em 0; padding-left: 4ch; padding-right: 2ch; }
.smcl-psee { margin: 0.3em 0; padding-left: 4ch; text-indent: 9ch; padding-right: 2ch; }
.smcl-phang  { margin: 0.3em 0; padding-left: 8ch; text-indent: -4ch; padding-right: 2ch; }
.smcl-phang2 { margin: 0.3em 0; padding-left: 12ch; text-indent: -4ch; padding-right: 2ch; }
.smcl-phang3 { margin: 0.3em 0; padding-left: 16ch; text-indent: -4ch; padding-right: 2ch; }
.smcl-pmore  { margin: 0.3em 0; padding-left: 8ch; padding-right: 2ch; }
.smcl-pmore2 { margin: 0.3em 0; padding-left: 12ch; padding-right: 2ch; }
.smcl-pmore3 { margin: 0.3em 0; padding-left: 16ch; padding-right: 2ch; }
.smcl-pin    { margin: 0.3em 0; padding-left: 8ch; padding-right: 2ch; }
.smcl-pin2   { margin: 0.3em 0; padding-left: 12ch; padding-right: 2ch; }
.smcl-pin3   { margin: 0.3em 0; padding-left: 16ch; padding-right: 2ch; }

/* Inline layout */
.smcl-bind { white-space: nowrap; }
.smcl-center { text-align: center; }
.smcl-right { text-align: right; }
.smcl-col { display: inline-block; }

/* Variable placeholders */
.smcl-varplaceholder { font-style: italic; }
.smcl-ifin, .smcl-weight { font-style: normal; }

/* Asis (preformatted) */
.smcl-asis {
    font-family: var(--vscode-editor-font-family, 'Courier New', monospace);
    white-space: pre;
}

/* Links */
a.smcl-help-link,
a.smcl-browse,
a.smcl-jumpto {
    color: var(--vscode-textLink-foreground);
    text-decoration: none;
    cursor: pointer;
}
a.smcl-help-link:hover,
a.smcl-browse:hover,
a.smcl-jumpto:hover {
    text-decoration: underline;
}
/* Table of contents bar */
.smcl-toc {
    padding: 6px 12px;
    margin-bottom: 12px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
    font-size: 0.9em;
    line-height: 1.8;
}
.smcl-toc-separator {
    color: var(--vscode-descriptionForeground, rgba(128, 128, 128, 0.7));
    margin: 0 2px;
}
a.smcl-stata {
    color: var(--vscode-textLink-foreground);
    text-decoration: none;
    cursor: default;
    opacity: 0.8;
}
.smcl-search-text {
    color: var(--vscode-foreground);
    opacity: 0.8;
}
.smcl-manlink,
.smcl-mansection {
    color: var(--vscode-foreground);
}

/* Synopt tables */
table.smcl-synopt-table {
    width: 100%;
    border-collapse: collapse;
    margin: 0.5em 0;
    table-layout: fixed;
}
table.smcl-synopt-table td,
table.smcl-synopt-table th {
    padding: 2px 8px;
    vertical-align: top;
    text-align: left;
    /* Override the document-level white-space:pre-wrap inside table
     * cells so the newline + spaces continuations in Stata's SMCL
     * source collapse into normal word-wrap. Without this, wrapped
     * descriptions are forced to a deep, confusing indent. */
    white-space: normal;
    overflow-wrap: break-word;
}
.smcl-synopt-col1 {
    width: 30%;
    /* Allow wide option labels (compound strings, etc.) to wrap to
     * a second line instead of overflowing into col2. */
    padding-left: 4ch;
}
.smcl-synopt-col2 {
    width: 70%;
}
tr.smcl-synopthdr th {
    font-weight: normal;
    font-style: italic;
    border-bottom: 1px solid var(--vscode-panel-border);
    padding-left: 4ch;
}
tr.smcl-synoptline td hr {
    border: none;
    border-top: 1px solid var(--vscode-panel-border);
    margin: 2px 0;
}
tr.smcl-syntab td {
    padding-top: 0.8em;
    padding-left: 2ch;
    font-weight: bold;
}
tr.smcl-synopt-row td {
    padding: 1px 8px;
}

/* Two-column layout tables */
table.smcl-p2col-table {
    width: 100%;
    border-collapse: collapse;
    margin: 0;
    table-layout: fixed;
}
table.smcl-p2col-table td {
    padding: 2px 8px;
    vertical-align: top;
    /* Same rationale as synopt cells: collapse source whitespace so
     * wrapped text wraps naturally and doesn't inherit the deep
     * indent from the raw SMCL source. */
    white-space: normal;
    overflow-wrap: break-word;
}
.smcl-p2col-col1 {
    width: 40%;
    padding-left: 4ch;
}
.smcl-p2col-col2 {
    width: 60%;
}

/* Document container */
.smcl-document {
    white-space: pre-wrap;
    word-wrap: break-word;
}

/* Scrollbar */
::-webkit-scrollbar {
    width: 10px;
}
::-webkit-scrollbar-track {
    background: var(--vscode-editor-background);
}
::-webkit-scrollbar-thumb {
    background: var(--vscode-scrollbarSlider-background);
}
::-webkit-scrollbar-thumb:hover {
    background: var(--vscode-scrollbarSlider-hoverBackground);
}
`;

// ---------------------------------------------------------------------------
// Client-side script for the webview
// ---------------------------------------------------------------------------

const WEBVIEW_SCRIPT = `
(function() {
    const vscode = acquireVsCodeApi();

    // Notify the extension once the document is fully parsed and
    // anchor targets exist in the DOM. The extension uses this to
    // perform a deferred scroll-to-anchor on first open instead of
    // relying on a fixed timeout.
    function notifyReady() {
        vscode.postMessage({ type: 'webviewReady' });
    }
    if (document.readyState === 'complete' ||
        document.readyState === 'interactive') {
        notifyReady();
    } else {
        document.addEventListener('DOMContentLoaded', notifyReady);
    }

    // ----------------------------------------------------------
    // Cross-reference link clicks
    // ----------------------------------------------------------

    // Capture phase: run before VS Code's native link interception
    // picks up the click. Combined with preventDefault +
    // stopPropagation, this keeps an .smcl-browse click from being
    // handled twice (once by the webview native handler and once by
    // our postMessage route).
    document.addEventListener('click', function(e) {
        const link = e.target.closest('a[data-smcl-topic]');
        if (link) {
            e.preventDefault();
            e.stopPropagation();
            const topic = link.getAttribute('data-smcl-topic');
            if (topic) {
                const anchor = link.getAttribute('data-smcl-anchor');
                var msg = { type: 'navigate', topic: topic };
                if (anchor) { msg.anchor = anchor; }
                vscode.postMessage(msg);
            }
            return;
        }

        var anchor = e.target.closest('a.smcl-jumpto');
        if (anchor) {
            var href = anchor.getAttribute('href');
            if (href && href.startsWith('#')) {
                e.preventDefault();
                e.stopPropagation();
                var target = document.getElementById(href.substring(1));
                if (target) {
                    target.scrollIntoView({ behavior: 'smooth' });
                }
            }
            return;
        }

        var browse = e.target.closest('a.smcl-browse');
        if (browse) {
            e.preventDefault();
            e.stopPropagation();
            var url = browse.getAttribute('href');
            if (url) {
                vscode.postMessage({ type: 'openExternal', url: url });
            }
            return;
        }
    }, true);

    // ----------------------------------------------------------
    // Scroll sync
    // ----------------------------------------------------------

    var ignoreNextScroll = false;
    var ignoreScrollTimer = null;
    var scrollRafPending = false;

    // Line elements in document order. A content change replaces the
    // whole page and restarts this script, so none of the caches below
    // can outlive the elements they describe. Positions are never
    // cached: resizing or a font change moves every line.
    var cachedLineElements = null;
    var lineStarts = [];
    var scannedCount = 0;
    var highestLine = -1;

    function getLineElements() {
        if (!cachedLineElements) {
            cachedLineElements = Array.from(
                document.querySelectorAll('[data-line]')
            );
        }
        return cachedLineElements;
    }

    // Last line element outside a table cell that starts above limit,
    // as an element index, or -1. Whatever comes before such an element
    // in document order also starts above it on screen, give or take
    // the few pixels by which fonts differ within a line, so a binary
    // search works. Cell contents break that rule: the second column
    // starts back at the top of the row, and a {synopthdr} that follows
    // other rows is drawn above them.
    function findAnchorAbove(limit) {
        var elements = getLineElements();
        var found = -1;
        var low = 0;
        var high = elements.length;
        while (low < high) {
            var middle = (low + high) >> 1;
            // Step back out of a cell, usually to its row. Elements
            // stepped over leave the range, so none is visited twice.
            var anchor = middle;
            while (anchor >= low && elements[anchor].closest('td, th')) {
                anchor--;
            }
            if (anchor < low) {
                low = middle + 1;
            } else if (
                elements[anchor].getBoundingClientRect().top < limit
            ) {
                found = anchor;
                low = middle + 1;
            } else {
                high = anchor;
            }
        }
        return found;
    }

    // Index from which getTopVisibleLine can scan without missing the
    // closest element. The viewport of slack is far more than the
    // font differences described above, so every element before the
    // returned one is farther away than the anchor nearest the top.
    function findScanStart() {
        var elements = getLineElements();
        var nearest = findAnchorAbove(0);
        if (nearest < 0) return 0;
        var nearestTop = elements[nearest].getBoundingClientRect().top;
        return Math.max(
            0, findAnchorAbove(nearestTop - window.innerHeight)
        );
    }

    function getTopVisibleLine() {
        var elements = getLineElements();
        if (elements.length === 0) return null;

        var bestElement = null;
        var bestDistance = Infinity;

        for (var i = findScanStart(); i < elements.length; i++) {
            var rect = elements[i].getBoundingClientRect();
            var distance = Math.abs(rect.top);
            if (distance < bestDistance) {
                bestDistance = distance;
                bestElement = elements[i];
            }
            if (rect.top > window.innerHeight) break;
        }

        if (!bestElement) return null;
        var line = lineOf(bestElement);
        return isNaN(line) ? null : line;
    }

    function lineOf(element) {
        return parseInt(element.getAttribute('data-line'), 10);
    }

    // Finds the element with the closest data-line <= targetLine that
    // comes before any later line, or null. Lines can step back (a
    // {findalias} substitution counts from 0 again), so the search runs
    // over lineStarts: the elements whose line is higher than every
    // line before them. That list grows only as far as it is needed.
    function findElementForLine(targetLine) {
        var elements = getLineElements();
        while (
            scannedCount < elements.length && highestLine <= targetLine
        ) {
            var element = elements[scannedCount++];
            var line = lineOf(element);
            if (line > highestLine) {
                highestLine = line;
                lineStarts.push(element);
            }
        }

        var low = 0;
        var high = lineStarts.length;
        while (low < high) {
            var middle = (low + high) >> 1;
            if (lineOf(lineStarts[middle]) <= targetLine) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        return low > 0 ? lineStarts[low - 1] : null;
    }

    // Preview → editor: use requestAnimationFrame (no setTimeout)
    window.addEventListener('scroll', function() {
        if (ignoreNextScroll) return;
        if (scrollRafPending) return;

        scrollRafPending = true;
        requestAnimationFrame(function() {
            scrollRafPending = false;
            var line = getTopVisibleLine();
            if (line !== null) {
                vscode.postMessage({ type: 'revealLine', line: line });
            }
        });
    });

    // Editor → preview: receive scrollToLine messages
    window.addEventListener('message', function(event) {
        var msg = event.data;
        if (msg.type === 'scrollToLine') {
            scrollToSourceLine(msg.line);
        }
        if (msg.type === 'scrollToAnchor') {
            var target = document.getElementById(msg.anchor);
            if (target) {
                target.scrollIntoView({ behavior: 'smooth' });
            }
        }
    });

    function scrollToSourceLine(targetLine) {
        if (getLineElements().length === 0) return;

        var bestElement = findElementForLine(targetLine);
        if (!bestElement) {
            window.scrollTo(0, 0);
            suppressScroll();
            return;
        }

        var rect = bestElement.getBoundingClientRect();
        var scrollTarget = window.scrollY + rect.top;
        window.scrollTo(0, scrollTarget);
        suppressScroll();
    }

    function suppressScroll() {
        ignoreNextScroll = true;
        if (ignoreScrollTimer) clearTimeout(ignoreScrollTimer);
        ignoreScrollTimer = setTimeout(function() {
            ignoreNextScroll = false;
            ignoreScrollTimer = null;
        }, 80);
    }
})();
`;
