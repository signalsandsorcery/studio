/**
 * A panel asks for its drawing only when it is wanted, with `require('./TheirPanel')`: the app's main process never
 * wants it. A browser has no `require`, and the page draws every panel, so there the drawing is a plain import.
 */
function webPanelsPlugin() {
  return {
    name: 'studio-web-panels',
    enforce: 'pre',
    transform(code, id) {
      if (!/[\\/]sas-[\w-]+[\\/]index\.ts$/.test(id)) return null;
      const asked = /\brequire\('(\.\/\w+)'\)/.exec(code);
      return asked && { code: `import * as itsDrawing from '${asked[1]}';${code.replace(asked[0], 'itsDrawing')}`, map: null };
    },
    renderChunk(code) {
      const left = /\brequire\(["']\.\/[^)]*\)/.exec(code);
      if (left) this.error(`The page would stop at ${left[0]}: a browser has no require.`);
      return null;
    },
  };
}

module.exports = { webPanelsPlugin };
