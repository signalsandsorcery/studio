/**
 * The local Web preview server answers for /studio as the production gateway does.
 *
 * The gateway serves the built Web app from one route (GET /studio and GET /studio/<path>):
 *   - a path that names a file inside the app's folder gets that file;
 *   - every other path gets index.html with status 200: /studio without the slash, a deep link, a path that
 *     decodes to somewhere outside the folder, and a missing file of any type. It never answers 404 there;
 *   - every one of those responses carries Cross-Origin-Opener-Policy: same-origin and
 *     Cross-Origin-Embedder-Policy: credentialless, so the page is cross-origin isolated.
 *
 * `vite preview` on its own sends neither header, and it answered 404 for /studio. A suite that passes against it
 * can still fail against the gateway: an embedded frame or a pop-up that isolation blocks, a missing file that
 * arrives as a page of HTML with status 200. This middleware runs before Vite's own, sets the headers, and points a
 * request that names no file at index.html by name, so the server sends that file whatever the request's Accept
 * header says (the gateway does not look at it either).
 *
 * What it does not mirror is listed in tests/e2e-web/gateway-parity.spec.ts.
 */
'use strict';

const fs = require('fs');
const path = require('path');

/** The gateway's headers on every /studio response. */
const STUDIO_ISOLATION_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
});

/**
 * A content policy that the browser only reports, for a run that shows what the page loads. Its text is the gateway's
 * own, given with the run; without one nothing is sent.
 */
const reportedPolicy = () => (process.env.STUDIO_REPORTED_POLICY
  ? { 'Content-Security-Policy-Report-Only': process.env.STUDIO_REPORTED_POLICY } : {});

/** '/studio/' for any spelling of the base ('/studio', 'studio/', '/studio/'). */
function normalBase(base) {
  const trimmed = String(base || '/').replace(/^\/+|\/+$/g, '');
  return trimmed ? `/${trimmed}/` : '/';
}

/**
 * What the gateway would send for `pathname` (already split from the query, still percent-encoded).
 * 'outside': not under the base, not the gateway's SPA route. 'file': a file of the app. 'index': the app's page.
 */
function resolveStudioRequest(root, base, pathname) {
  const prefix = normalBase(base);
  const bare = prefix === '/' ? '/' : prefix.slice(0, -1);
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return 'outside'; // a malformed escape: leave it to the server's own answer
  }
  if (decoded !== bare && !decoded.startsWith(prefix)) return 'outside';
  const spaPath = decoded === bare ? '' : decoded.slice(prefix.length);
  if (!spaPath) return 'index';
  const absoluteRoot = path.resolve(root);
  const candidate = path.normalize(path.join(absoluteRoot, spaPath));
  if (!candidate.startsWith(absoluteRoot + path.sep)) return 'index';
  let isFile = false;
  try {
    isFile = fs.statSync(candidate).isFile();
  } catch {
    isFile = false;
  }
  return isFile ? 'file' : 'index';
}

/** A connect-style middleware: (req, res, next). `root` is the built app's folder, `base` its URL prefix. */
function studioGatewayMirror({ root, base }) {
  const prefix = normalBase(base);
  return function studioGatewayMirrorMiddleware(req, res, next) {
    const url = String(req.url || '/');
    const at = url.search(/[?#]/);
    const pathname = at === -1 ? url : url.slice(0, at);
    const query = at === -1 ? '' : url.slice(at);
    const kind = resolveStudioRequest(root, prefix, pathname);
    if (kind === 'outside') return next();
    for (const [name, value] of Object.entries({ ...STUDIO_ISOLATION_HEADERS, ...reportedPolicy() })) res.setHeader(name, value);
    // The gateway's route is GET only. Other methods keep the preview server's own answer.
    if (kind === 'index' && req.method === 'GET') req.url = `${prefix}index.html${query}`;
    return next();
  };
}

/** The Vite plugin: the mirror goes in front of the preview server's own middlewares. */
function studioGatewayMirrorPlugin() {
  return {
    name: 'studio-gateway-mirror',
    configurePreviewServer(server) {
      const { root, base, build } = server.config;
      server.middlewares.use(studioGatewayMirror({ root: path.resolve(root, build.outDir), base }));
    },
  };
}

module.exports = {
  STUDIO_ISOLATION_HEADERS,
  normalBase,
  resolveStudioRequest,
  studioGatewayMirror,
  studioGatewayMirrorPlugin,
};
