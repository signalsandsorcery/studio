/**
 * @jest-environment node
 *
 * S-199: every desktop arranger API call (S-591C: the bundle push's; the sync client is removed) says who calls — X-SAS-Client: desktop, X-SAS-Device: a
 * friendly OS label (never the hostname). The gateway records them once its migration 015 lands.
 */
import { clientAttributionHeaders, friendlyDeviceLabel } from '../client-attribution';

jest.mock('../../../../auth/clerk-oauth', () => ({ getValidAuthToken: async (): Promise<string> => 'tok' }));

describe('S-199: client attribution', () => {
  it('a friendly device label per OS — never a hostname', () => {
    expect(friendlyDeviceLabel('darwin')).toBe('Mac');
    expect(friendlyDeviceLabel('win32')).toBe('Windows');
    expect(friendlyDeviceLabel('linux')).toBe('Linux');
    expect(friendlyDeviceLabel('freebsd')).toBe('Desktop');
    expect(clientAttributionHeaders('darwin')).toEqual({ 'X-SAS-Client': 'desktop', 'X-SAS-Device': 'Mac' });
  });

  it('the bundle push\'s gateway calls carry them too', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const realFetch = global.fetch;
    global.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      const body = { bundle_id: 'b', state: 'sealed' };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    }) as unknown as typeof fetch;
    try {
      const { finalizePush } = await import('../../upload-client');
      await finalizePush('b-1');
    } finally {
      global.fetch = realFetch;
    }
    expect(calls[0].headers).toMatchObject({ ...clientAttributionHeaders(), Authorization: 'Bearer tok' });
  });
});
