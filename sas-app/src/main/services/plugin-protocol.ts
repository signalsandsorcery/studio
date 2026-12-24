/**
 * Plugin Protocol — Custom Electron Protocol for Plugin UI Bundles
 *
 * Registers a `sas-plugin://` protocol that serves files from the plugins
 * directory. This allows renderer-side code to load plugin UMD bundles
 * while respecting contextIsolation:true.
 *
 * URL format: sas-plugin://plugins/<plugin-id-path>/<file-path> (shared/plugin-panel-url.ts)
 * Example:    sas-plugin://plugins/@user/my-plugin/dist/ui.bundle.js
 * With ?panelOf=<id> the file is the plugin's `main`, wrapped for the page (renderer/services/panel-from-main.ts).
 *
 * Security:
 * - Path traversal prevention (resolved path must be inside plugins dir)
 * - Symlink rejection (realpath must stay inside plugins dir)
 * - Extension whitelist (.js, .css, .svg, .png, .json, etc.)
 * - Size limit (10MB per file)
 */

import { protocol, net } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { getPluginsDirectory, pluginFile, ALLOWED_EXTENSIONS } from './plugin-loader';
import { pathToFileUrl } from '../../shared/file-url';
import { PANEL_HOST, PANEL_OF } from '../../shared/plugin-panel-url';

/** Maximum file size served via the protocol (10MB) */
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

/**
 * Register the sas-plugin:// scheme as privileged.
 * MUST be called BEFORE app.whenReady().
 */
export function registerPluginScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'sas-plugin',
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
  console.log('[PluginProtocol] Scheme registered');
}

/**
 * Register the actual protocol handler.
 * MUST be called AFTER app.whenReady().
 */
export function registerPluginProtocol(): void {
  protocol.handle('sas-plugin', (request: Request): Response | Promise<Response> => {
    try {
      // Extract path directly from the raw URL to avoid URL parsing issues
      // (standard URL parsing treats parts before first / as hostname, losing plugin ID)
      // sas-plugin://plugins/plugin-name/dist/ui.bundle.js → plugin-name/dist/ui.bundle.js
      // sas-plugin://plugins/@scope/name/dist/ui.bundle.js → @scope/name/dist/ui.bundle.js
      const SCHEME_PREFIX = 'sas-plugin://';
      const rawPath = request.url.startsWith(SCHEME_PREFIX)
        ? request.url.substring(SCHEME_PREFIX.length)
        : '';
      const [address, panelOf] = rawPath.replace(/^\/+/, '').split(PANEL_OF);
      const relativePath = decodeURIComponent(address.startsWith(PANEL_HOST) ? address.slice(PANEL_HOST.length) : address);

      if (!relativePath) {
        return new Response('Bad Request: empty path', { status: 400 });
      }

      const pluginsDir = getPluginsDirectory();
      const fullPath = pluginFile(relativePath);

      // Security: resolve to absolute and verify it's inside plugins directory
      const resolvedPluginsDir = path.resolve(pluginsDir);
      const resolvedPath = path.resolve(fullPath);

      if (!resolvedPath.startsWith(resolvedPluginsDir + path.sep) && resolvedPath !== resolvedPluginsDir) {
        console.warn(`[PluginProtocol] Path traversal blocked: ${resolvedPath}`);
        return new Response('Forbidden', { status: 403 });
      }

      // Security: check extension whitelist
      const ext = path.extname(resolvedPath).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        console.warn(`[PluginProtocol] Blocked extension: ${ext}`);
        return new Response('Forbidden: file type not allowed', { status: 403 });
      }

      // Security: reject symlinks that escape the plugins directory
      if (fs.existsSync(resolvedPath)) {
        try {
          const realPath = fs.realpathSync(resolvedPath);
          if (!realPath.startsWith(resolvedPluginsDir + path.sep) && realPath !== resolvedPluginsDir) {
            console.warn(`[PluginProtocol] Symlink escape blocked: ${realPath}`);
            return new Response('Forbidden', { status: 403 });
          }
        } catch {
          return new Response('Not Found', { status: 404 });
        }
      }

      // Check file exists
      if (!fs.existsSync(resolvedPath)) {
        return new Response('Not Found', { status: 404 });
      }

      // Security: check file size
      const stats = fs.statSync(resolvedPath);
      if (stats.size > MAX_FILE_SIZE_BYTES) {
        console.warn(`[PluginProtocol] File too large: ${stats.size} bytes (max ${MAX_FILE_SIZE_BYTES})`);
        return new Response('File too large', { status: 413 });
      }

      if (panelOf !== undefined) {
        const code = fs.readFileSync(resolvedPath, 'utf8');
        return new Response(`__SAS_PANEL_FROM_MAIN__(${JSON.stringify(decodeURIComponent(panelOf))}, function (module, exports, require) {${code}\n});`, { headers: { 'Content-Type': 'text/javascript' } });
      }

      // Serve using Electron's net module for proper MIME type handling.
      // pathToFileUrl, not string concatenation: `file://C:\…` parses the
      // drive letter as the URL host, 404ing every plugin asset on Windows.
      return net.fetch(pathToFileUrl(resolvedPath));
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[PluginProtocol] Error serving ${request.url}: ${msg}`);
      return new Response('Internal Server Error', { status: 500 });
    }
  });

  console.log('[PluginProtocol] Protocol handler registered');
}
