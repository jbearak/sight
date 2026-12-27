/** What open-app.ts bundles: the webview `App` and what mounts it. */
export { createElement } from 'react';
export { flushSync } from 'react-dom';
export { createRoot } from 'react-dom/client';
export {
    App,
} from '../../../../client/src/data-browser/webview/app';
export {
    CompactSelection,
    getCopyBufferContents,
    GridCellKind,
    report_region,
    the_grid,
} from './grid-stand-in';
