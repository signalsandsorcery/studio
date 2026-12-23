/**
 * #608: the stock folder packs (drums, instruments, the patch index) install on a core project and with no project
 * open: they are files under the app's sample-packs root, no database. A library pack (the loops library, which fed
 * the retired music database) and the user-pack writers stay refused, in words that say what to do (D-872).
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';

const mockStartDownload = jest.fn<(...a: unknown[]) => Promise<{ success: boolean; error?: string }>>();
jest.mock('../pack-download-service', () => ({ PackDownloadService: { startDownload: (...a: unknown[]) => mockStartDownload(...a) } }));
jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] }, app: { getPath: () => '/tmp' } }));

import { coreIpcRefusal } from '../project-write-gate';
import { setCurrentCoreProject } from '../core-project-state';
import { coreState } from './fixtures/core-s4-fake-core';
import { CORE_SAMPLE_TOOL_HANDLERS } from '../../tools/core/core-sample-handlers';
import { LIBRARY_PACK_NOT_YET } from '../../../shared/constants/sample-packs';

afterEach(() => {
  setCurrentCoreProject(null);
  mockStartDownload.mockReset();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const packDownload = CORE_SAMPLE_TOOL_HANDLERS.pack_download as (p: Record<string, unknown>) => Promise<any>;

describe('#608: a stock folder pack installs on core', () => {
  it('pack:start-download passes the gate with no project open and on a core project', () => {
    expect(coreIpcRefusal('pack:start-download')).toBeNull();
    setCurrentCoreProject(coreState());
    expect(coreIpcRefusal('pack:start-download')).toBeNull();
  });

  it('the user-pack writers stay refused, saying what to do instead', () => {
    for (const ch of ['sample-library:sync', 'sample-library:import-directory', 'sample-pack:start-download']) {
      const r = coreIpcRefusal(ch);
      expect(r).toMatchObject({ errorCode: 'library_import_not_on_new_engine' });
      expect(r?.message).toMatch(/isn't available yet; add the file to a track directly \(drag it onto a track, or use the import button\)/);
      expect(r?.message).not.toMatch(/current engine's projects/);
    }
  });

  it('pack_download (family versioned) starts the folder pack install on a core project', async () => {
    setCurrentCoreProject(coreState());
    mockStartDownload.mockResolvedValue({ success: true });
    const r = await packDownload({ packId: 'sas-drum-pack', family: 'versioned' });
    expect(r).toMatchObject({ success: true, action: 'pack_download', changes: { started: true } });
    expect(mockStartDownload).toHaveBeenCalledWith('sas-drum-pack', null);
  });

  it('pack_download refuses the retired library (family loops) without starting anything', async () => {
    setCurrentCoreProject(coreState());
    const r = await packDownload({ packId: 'sas-sample-library' });
    expect(r).toMatchObject({ success: false, message: LIBRARY_PACK_NOT_YET, error: 'library_pack_not_available' });
    expect(mockStartDownload).not.toHaveBeenCalled();
  });

  it('pack_download passes on the service\'s own refusal of a library pack, in its words', async () => {
    setCurrentCoreProject(coreState());
    mockStartDownload.mockResolvedValue({ success: false, error: LIBRARY_PACK_NOT_YET });
    const r = await packDownload({ packId: 'sas-loop-library', family: 'versioned' });
    expect(r).toMatchObject({ success: false, message: LIBRARY_PACK_NOT_YET });
  });
});
