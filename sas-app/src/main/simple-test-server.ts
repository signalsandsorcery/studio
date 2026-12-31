/**
 * Simple HTTP test server with IPC to renderer
 */

import * as http from 'http';
import { app, BrowserWindow } from 'electron';
import type { ConnectionManager } from './connection-manager';
import { isLocalOrigin } from './local-hosts';

interface SmokeCheckResult {
  status: 'pass' | 'fail' | 'skipped';
  details: Record<string, unknown>;
}

interface SmokeResult {
  status: 'pass' | 'fail';
  version: string;
  timestamp: string;
  checks: Record<string, SmokeCheckResult>;
  failedChecks: string[];
  duration: number;
}

const MAX_PORT_RETRIES = 5;

export class SimpleTestServer {
  private server: http.Server | null = null;
  private port = 7654;
  private connectionManager?: ConnectionManager;

  setConnectionManager(manager: ConnectionManager): void {
    this.connectionManager = manager;
  }

  private async checkAllSystemsConnected(): Promise<{ connected: boolean; errors: string[] }> {
    if (!this.connectionManager) {
      return { connected: false, errors: ['Connection manager not available'] };
    }

    const errors: string[] = [];
    
    try {
      // Add timeout for status check
      const statusPromise = this.connectionManager.getStatus();
      const timeoutPromise = new Promise<never>((_, reject) => 
        setTimeout(() => reject(new Error('Status check timeout')), 2000)
      );
      
      const status = await Promise.race([statusPromise, timeoutPromise]).catch(() => null);
      
      if (!status) {
        errors.push('Failed to get connection status');
        return { connected: false, errors };
      }

      // Note: MCP status is now internal - it auto-starts with the app
      // We only check user-facing services that can be fixed by user action

      // Check Bridge
      if (status.bridge !== 'connected') {
        errors.push(`Engine bridge is ${status.bridge}`);
      }

      // Broker removed - no longer check
    } catch (error) {
      console.error('[SimpleTestServer] Error checking systems:', error);
      errors.push('Error checking system status');
    }
    
    return {
      connected: errors.length === 0,
      errors
    };
  }

  async runSmokeChecks(): Promise<SmokeResult> {
    const startTime = Date.now();
    const checks: Record<string, SmokeCheckResult> = {};

    // 1. Audio Engine
    try {
      const { getAudioEngineManager } = await import('./services/audio-engine-manager');
      const manager = getAudioEngineManager();
      const status = await manager.getStatus();
      checks.audioEngine = {
        status: status.status === 'running' ? 'pass' : 'fail',
        details: status as unknown as Record<string, unknown>,
      };
    } catch (error: unknown) {
      checks.audioEngine = { status: 'fail', details: { error: String(error) } };
    }

    // 2. Audio Tool
    try {
      const { AudioToolInstallerService } = await import('./services/audio-tool-installer');
      const installStatus = AudioToolInstallerService.getInstallationStatus();
      if (installStatus.binaryExists) {
        const pingResult = await AudioToolInstallerService.ping();
        checks.audioTool = {
          status: pingResult.ok ? 'pass' : 'fail',
          details: { ...installStatus, ping: pingResult },
        };
      } else {
        checks.audioTool = {
          status: 'fail',
          details: { ...installStatus, error: 'Binary not found' },
        };
      }
    } catch (error: unknown) {
      checks.audioTool = { status: 'fail', details: { error: String(error) } };
    }

    // 3. Presets
    try {
      const { EnginePresetInstallerService } = await import('./services/engine-preset-installer');
      const presetStatus = EnginePresetInstallerService.getInstallationStatus();
      checks.presets = {
        status: presetStatus.installed ? 'pass' : 'fail',
        details: presetStatus as unknown as Record<string, unknown>,
      };
    } catch (error: unknown) {
      checks.presets = { status: 'fail', details: { error: String(error) } };
    }

    // 5. Native MCP server (DeclarAgent retired in Commit D — the
    // SasMcpServer instance is stored on globalThis after boot).
    try {
      const mcpServer = (globalThis as Record<string, unknown>).__sasNativeMcpServer as
        | { getPort: () => number }
        | undefined;
      checks.mcpServer = {
        status: mcpServer ? 'pass' : 'skipped',
        details: mcpServer
          ? { port: mcpServer.getPort(), transport: 'sse' }
          : { reason: 'not booted' },
      };
    } catch (error: unknown) {
      checks.mcpServer = { status: 'skipped', details: { error: String(error) } };
    }

    // 6. Window
    try {
      const windows = BrowserWindow.getAllWindows();
      const mainWindow = windows[0];
      checks.window = {
        status: mainWindow && !mainWindow.isDestroyed() ? 'pass' : 'fail',
        details: { windowCount: windows.length },
      };
    } catch (error: unknown) {
      checks.window = { status: 'fail', details: { error: String(error) } };
    }

    // Compute top-level status (mcpServer excluded — optional)
    const requiredChecks = ['audioEngine', 'audioTool', 'presets', 'window'];
    const failedChecks = requiredChecks.filter((k: string) => checks[k]?.status !== 'pass');

    return {
      status: failedChecks.length === 0 ? 'pass' : 'fail',
      version: app.getVersion(),
      timestamp: new Date().toISOString(),
      checks,
      failedChecks,
      duration: Date.now() - startTime,
    };
  }

  start(retryCount: number = 0): void {
    if (this.server) {
      console.log('[SimpleTestServer] Server already running');
      return;
    }

    this.server = http.createServer((req, res) => {
      const origin = req.headers.origin;
      const site = req.headers['sec-fetch-site'];
      const foreign = origin !== undefined ? !isLocalOrigin(origin) : site === 'cross-site';
      if (foreign) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Web pages from elsewhere may not ask this app.' }));
        return;
      }
      if (origin && isLocalOrigin(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

      if (req.method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
      }

      const url = req.url || '';

      // Health check
      if (url === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          server: 'simple-test-server',
          timestamp: new Date().toISOString()
        }));
        return;
      }

      // Smoke test endpoint — checks all bundled dependencies
      if (url === '/smoke' && req.method === 'GET') {
        this.runSmokeChecks()
          .then((result: SmokeResult) => {
            const statusCode = result.status === 'pass' ? 200 : 503;
            res.writeHead(statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
          })
          .catch((error: unknown) => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'fail', error: String(error) }));
          });
        return;
      }

      // 404 for everything else
      res.writeHead(404);
      res.end('Not found');
    });

    this.server.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && retryCount < MAX_PORT_RETRIES) {
        console.log(`[SimpleTestServer] Port ${this.port} in use, trying ${this.port + 1}...`);
        this.server = null;
        this.port++;
        this.start(retryCount + 1);
      } else {
        console.error(`[SimpleTestServer] Failed to start server:`, err.message);
        this.server = null;
      }
    });

    this.server.listen(this.port, '127.0.0.1', () => {
      console.log(`[SimpleTestServer] Server running at http://localhost:${this.port}`);
      console.log(`[SimpleTestServer] Health check: http://localhost:${this.port}/health`);
    });
  }

  stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
      console.log('[SimpleTestServer] Server stopped');
    }
  }
}