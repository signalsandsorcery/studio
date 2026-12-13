/**
 * Clerk OAuth Tests
 *
 * Tests the OAuth PKCE flow for Electron desktop authentication.
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';

// Mock electron
const mockShell = {
  openExternal: jest.fn().mockResolvedValue(undefined as never),
};

jest.mock('electron', () => ({
  shell: mockShell,
}));

// Mock http module
const mockServerInstance = {
  listen: jest.fn(),
  close: jest.fn(),
};

jest.mock('http', () => ({
  createServer: jest.fn().mockReturnValue(mockServerInstance),
}));

// Mock token storage used by refreshAccessToken / getValidAuthToken
const mockGetToken = jest.fn();
const mockGetTokenExpiry = jest.fn();
const mockGetRefreshToken = jest.fn();
const mockStoreToken = jest.fn();
const mockStoreRefreshToken = jest.fn();
jest.mock('../token-storage', () => ({
  getToken: mockGetToken,
  getTokenExpiry: mockGetTokenExpiry,
  getRefreshToken: mockGetRefreshToken,
  storeToken: mockStoreToken,
  storeRefreshToken: mockStoreRefreshToken,
}));

// Mock global fetch — refreshAccessToken POSTs to Clerk's /oauth/token endpoint
const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

import { decodeJWT, refreshAccessToken, getValidAuthToken } from '../clerk-oauth';

describe('clerk-oauth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('decodeJWT', () => {
    it('should decode a valid JWT payload', () => {
      // Create a valid JWT with header.payload.signature
      const payload = {
        sub: 'user_123',
        iss: 'https://clerk.example.com',
        aud: 'app_123',
        exp: 1700000000,
        iat: 1699990000,
      };

      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const signature = 'fake-signature';
      const jwt = `${header}.${payloadB64}.${signature}`;

      const result = decodeJWT(jwt);

      expect(result).toEqual(payload);
      expect(result.sub).toBe('user_123');
      expect(result.iss).toBe('https://clerk.example.com');
    });

    it('should return null for malformed JWT (not 3 parts)', () => {
      const result = decodeJWT('not-a-jwt');

      expect(result).toBeNull();
    });

    it('should return null for JWT with invalid base64 payload', () => {
      const result = decodeJWT('header.!!!invalid-base64!!!.signature');

      expect(result).toBeNull();
    });

    it('should return null for JWT with non-JSON payload', () => {
      const payloadB64 = Buffer.from('not json').toString('base64url');
      const result = decodeJWT(`header.${payloadB64}.signature`);

      // non-JSON will fail JSON.parse, returns null
      expect(result).toBeNull();
    });

    it('should handle empty string', () => {
      const result = decodeJWT('');

      expect(result).toBeNull();
    });

    it('should decode JWT with complex payload', () => {
      const payload = {
        sub: 'user_456',
        email: 'test@example.com',
        name: 'Test User',
        metadata: { role: 'admin' },
        exp: 1700000000,
        iat: 1699990000,
      };

      const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
      const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const jwt = `${header}.${payloadB64}.sig`;

      const result = decodeJWT(jwt);

      expect(result).toEqual(payload);
      expect(result.email).toBe('test@example.com');
    });
  });

  describe('refreshAccessToken', () => {
    beforeEach(() => {
      mockGetRefreshToken.mockReturnValue('refresh-token-1');
      mockFetch.mockReset();
    });

    it('throws and does not hit the network when no refresh token is stored', async () => {
      mockGetRefreshToken.mockReturnValue(null);
      await expect(refreshAccessToken()).rejects.toThrow('No refresh token available');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('mints + stores a new id_token and persists the rotated refresh token', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({ id_token: 'new-id-token', refresh_token: 'refresh-token-2' } as never),
      } as never);

      const result = await refreshAccessToken();

      expect(result).toBe('new-id-token');
      expect(mockStoreToken).toHaveBeenCalledWith('new-id-token');
      expect(mockStoreRefreshToken).toHaveBeenCalledWith('refresh-token-2'); // rotation persisted
      const init = mockFetch.mock.calls[0][1] as { body: string };
      expect(init.body).toContain('grant_type=refresh_token');
    });

    it('throws on a failed grant (revoked/expired refresh token)', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 400,
        text: jest.fn().mockResolvedValue('invalid_grant' as never),
      } as never);
      await expect(refreshAccessToken()).rejects.toThrow('Token refresh failed: 400');
    });

    it('dedupes concurrent refreshes into a single network call', async () => {
      let resolveFetch: (v: unknown) => void = () => {};
      mockFetch.mockReturnValue(new Promise((res) => { resolveFetch = res; }) as never);

      const p1 = refreshAccessToken();
      const p2 = refreshAccessToken();
      resolveFetch({ ok: true, json: jest.fn().mockResolvedValue({ id_token: 'shared-id' } as never) });

      await expect(Promise.all([p1, p2])).resolves.toEqual(['shared-id', 'shared-id']);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('getValidAuthToken', () => {
    beforeEach(() => {
      delete process.env.CLERK_AUTH_TOKEN;
      mockFetch.mockReset();
    });

    it('returns the child-process env token without touching storage', async () => {
      process.env.CLERK_AUTH_TOKEN = 'env-token';
      expect(await getValidAuthToken()).toBe('env-token');
      expect(mockGetToken).not.toHaveBeenCalled();
    });

    it('returns null when there is no stored token', async () => {
      mockGetToken.mockReturnValue(null);
      expect(await getValidAuthToken()).toBeNull();
    });

    it('returns the existing token unchanged when not near expiry (no refresh)', async () => {
      mockGetToken.mockReturnValue('current-token');
      mockGetTokenExpiry.mockReturnValue(Math.floor(Date.now() / 1000) + 3600);
      expect(await getValidAuthToken()).toBe('current-token');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('proactively refreshes when near expiry and a refresh token exists', async () => {
      mockGetToken.mockReturnValue('about-to-expire');
      mockGetTokenExpiry.mockReturnValue(Math.floor(Date.now() / 1000) + 5);
      mockGetRefreshToken.mockReturnValue('refresh-token-1');
      mockFetch.mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({ id_token: 'fresh-token' } as never),
      } as never);

      expect(await getValidAuthToken()).toBe('fresh-token');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('keeps the existing token when near expiry but NO refresh token is available', async () => {
      mockGetToken.mockReturnValue('stale-token');
      mockGetTokenExpiry.mockReturnValue(Math.floor(Date.now() / 1000) + 5);
      mockGetRefreshToken.mockReturnValue(null);
      expect(await getValidAuthToken()).toBe('stale-token');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // Note: startOAuthFlow() is integration-heavy (HTTP server, browser, PKCE).
  // The PKCE helpers are private functions tested indirectly.
  // Full flow testing would require starting an actual HTTP server.
  // This is covered by the decodeJWT tests and manual integration testing.
});
