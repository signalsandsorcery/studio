/**
 * S-903 (D-721, D-499): the update notice's headless door. app_update_status answers what the last check saw,
 * releaseNotesUrl included, without a fetch; it is a machine tool (the same on core projects).
 */
import { describe, it, expect, jest } from '@jest/globals';

const status = {
  currentVersion: '5.1.0',
  lastCheckedAt: 1,
  offer: { currentVersion: '5.1.0', latestVersion: '6.0.0', downloadUrl: 'https://x/dmg', releaseNotesUrl: 'https://signalsandsorcery.com/release-notes/6.0.0.html' },
  dismissedVersion: null,
};
const getUpdateStatus = jest.fn(() => status);
jest.mock('../../services/update-checker', () => ({ getUpdateStatus }));

import { app_update_status, previewReleaseTools } from '../preview-release-tools';
import { classifyToolForCore } from '../tool-core-classification';

describe('app_update_status', () => {
  it('answers the offer with its release notes link, read-only, no fetch', async () => {
    expect(app_update_status.readOnly).toBe(true);
    expect(previewReleaseTools).toContain(app_update_status);
    expect(classifyToolForCore('app_update_status')).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
    const r = await app_update_status.handler({});
    expect(r).toMatchObject({ success: true, action: 'app_update_status', changes: status });
    expect(r.message).toContain('https://signalsandsorcery.com/release-notes/6.0.0.html');
  });

  it('no offer: says so', async () => {
    getUpdateStatus.mockReturnValueOnce({ ...status, offer: null } as never);
    const r = await app_update_status.handler({});
    expect(r.success).toBe(true);
    expect(r.message).toBe('No update on offer (this is 5.1.0).');
  });
});
