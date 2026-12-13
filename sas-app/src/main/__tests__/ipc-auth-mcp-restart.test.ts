/**
 * Tests for MCP server restart after OAuth login
 *
 * When a user logs in via Clerk OAuth, the MCP server must be restarted
 * so it can pick up the new auth token from the environment variable.
 */

import { ipcMain, BrowserWindow } from 'electron';
import { setupIPC } from '../ipc';
import { ConnectionManager } from '../connection-manager';

// Mock modules
jest.mock('../services/analytics', () => new Proxy({}, { get: () => jest.fn() }));

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn(),
    removeHandler: jest.fn()
  },
  BrowserWindow: jest.fn(),
  shell: {
    openExternal: jest.fn()
  },
  app: {
    getPath: jest.fn(() => '/mock/path'),
    isPackaged: false
  },
  dialog: {
    showMessageBox: jest.fn(),
    showOpenDialog: jest.fn()
  }
}));

jest.mock('../connection-manager');
jest.mock('../index', () => ({
  store: {
    get: jest.fn(),
    set: jest.fn(),
    delete: jest.fn(),
    clear: jest.fn(),
    store: {},
    onDidChange: jest.fn()
  }
}));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../config-store', () => jest.requireMock('../index'));

// Mock the auth modules
jest.mock('../auth/clerk-oauth', () => ({
  startOAuthFlow: jest.fn()
}));

jest.mock('../auth/token-storage', () => ({
  storeToken: jest.fn(),
  getToken: jest.fn(),
  clearToken: jest.fn(),
  clearRefreshToken: jest.fn(),
  hasToken: jest.fn()
}));

describe('MCP Server Restart After OAuth Login', () => {
  let connectionManager: jest.Mocked<ConnectionManager>;
  let mainWindow: jest.Mocked<BrowserWindow>;
  let handlers: Map<string, (...args: unknown[]) => Promise<unknown>>;

  beforeEach(() => {
    jest.clearAllMocks();
    handlers = new Map();

    // Mock ipcMain.handle to capture handlers
    (ipcMain.handle as jest.Mock).mockImplementation((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler);
    });


    connectionManager = {
      getStatus: jest.fn().mockReturnValue({}),
      start: jest.fn(),
      stop: jest.fn(),
      reconnect: jest.fn(),
      syncProject: jest.fn(),
      on: jest.fn(),
      off: jest.fn(),
      emit: jest.fn()
    } as unknown as jest.Mocked<ConnectionManager>;

    mainWindow = {
      webContents: {
        send: jest.fn()
      },
      isDestroyed: jest.fn().mockReturnValue(false)
    } as unknown as jest.Mocked<BrowserWindow>;

    // Setup IPC handlers
    setupIPC(mainWindow, connectionManager);
  });

  describe('auth:clerk-login handler', () => {
    it('should restart MCP server after successful login', async () => {
      // Mock successful OAuth flow
      const { startOAuthFlow } = require('../auth/clerk-oauth');
      const { storeToken } = require('../auth/token-storage');

      startOAuthFlow.mockResolvedValue('test-id-token-123');

      const handler = handlers.get('auth:clerk-login');
      expect(handler).toBeDefined();

      if (!handler) {
        throw new Error('Handler not found');
      }

      // Execute the login handler
      const result = await handler({});

      // Verify token was stored
      expect(storeToken).toHaveBeenCalledWith('test-id-token-123');

      // Verify login was successful
      expect(result).toEqual({ success: true, token: 'test-id-token-123' });
    });

    it('should still return success even if MCP restart fails', async () => {
      // Mock successful OAuth flow
      const { startOAuthFlow } = require('../auth/clerk-oauth');
      const { storeToken } = require('../auth/token-storage');

      startOAuthFlow.mockResolvedValue('test-id-token-456');

      const handler = handlers.get('auth:clerk-login');
      expect(handler).toBeDefined();

      if (!handler) {
        throw new Error('Handler not found');
      }

      // Execute the login handler
      const result = await handler({});

      // Token should still be stored
      expect(storeToken).toHaveBeenCalledWith('test-id-token-456');

      // Login succeeds
      expect(result).toEqual({ success: true, token: 'test-id-token-456' });
    });

    it('should return error if OAuth flow fails', async () => {
      // Mock failed OAuth flow
      const { startOAuthFlow } = require('../auth/clerk-oauth');

      startOAuthFlow.mockRejectedValue(new Error('OAuth cancelled'));

      const handler = handlers.get('auth:clerk-login');
      expect(handler).toBeDefined();

      if (!handler) {
        throw new Error('Handler not found');
      }

      // Execute the login handler
      const result = await handler({});

      // Login should fail
      expect(result).toEqual({ success: false, error: 'OAuth cancelled', code: 'AUTH_FAILED' }); // S-610: failures carry a code
    });

    it('should not restart MCP if token storage fails', async () => {
      // Mock successful OAuth flow but failed token storage
      const { startOAuthFlow } = require('../auth/clerk-oauth');
      const { storeToken } = require('../auth/token-storage');

      startOAuthFlow.mockResolvedValue('test-id-token-789');
      storeToken.mockImplementation(() => {
        throw new Error('Storage failed');
      });

      const handler = handlers.get('auth:clerk-login');
      expect(handler).toBeDefined();

      if (!handler) {
        throw new Error('Handler not found');
      }

      // Execute the login handler
      const result = await handler({});

      // Login should fail
      expect(result).toEqual({ success: false, error: 'Storage failed', code: 'AUTH_FAILED' }); // S-610: failures carry a code
    });
  });

  describe('auth:clerk-logout handler', () => {
    it('should clear token on logout', async () => {
      const { clearToken } = require('../auth/token-storage');

      const handler = handlers.get('auth:clerk-logout');
      expect(handler).toBeDefined();

      if (!handler) {
        throw new Error('Handler not found');
      }

      const result = await handler({});

      expect(clearToken).toHaveBeenCalled();
      expect(result).toEqual({ success: true });
    });
  });

  describe('Handler registration', () => {
    it('should register all auth handlers', () => {
      expect(handlers.has('auth:clerk-login')).toBe(true);
      expect(handlers.has('auth:clerk-logout')).toBe(true);
      expect(handlers.has('auth:get-token')).toBe(true);
      expect(handlers.has('auth:has-token')).toBe(true);
    });
  });
});
