/**
 * U3 (Steve D-448, D-451, D-452): the labels and the folder of new-engine projects. Pure. S-880 P10a removed the
 * Settings engine switch (U1) and its IPC (guard: src/main/__tests__/no-engine-trial-ipc.p10a.test.ts); P10b removed
 * the mode-flag decision of what New makes (U2) and the switch-off refusal (U5): every New makes a core package.
 */

import * as newProjectEngineModule from '../new-project-engine';
import { NEW_ENGINE_FOLDER_NAME } from '../new-project-engine';
import * as session from '../core-project-session';
import { defaultCoreProjectsFolder, mergeProjectLists } from '../core-project-session';
import * as os from 'os';
import * as path from 'path';

describe('U3: labels and folder', () => {
  it('S-906: core rows carry no chip, legacy rows keep "Legacy engine" (and are refused)', () => {
    const merged = mergeProjectLists(
      [{ id: 'p1', name: 'Album', boundProjectPath: '/x/a.sasproj', updatedAt: '2026-11-01 10:00:00', fileExists: true }],
      [{ uuid: 'u1', path: '/m/New engine/Song.sasproject', name: 'Song', tempo: null, updatedAt: '2026-11-02T10:00:00Z', lastOpened: null, thumbnail: null }],
      () => true
    );
    const coreRow = merged.find((r) => r.kind === 'core');
    const legacyRow = merged.find((r) => r.kind === 'legacy');
    expect(coreRow).toMatchObject({ kind: 'core', openable: true });
    expect(coreRow).not.toHaveProperty('engineLabel');
    expect(coreRow).not.toHaveProperty('engineTooltip');
    expect(legacyRow).toMatchObject({ engineLabel: 'Legacy engine', openable: false });
  });

  it('new-engine packages default to a folder that says what it holds', () => {
    expect(NEW_ENGINE_FOLDER_NAME).toBe('New engine');
    expect(defaultCoreProjectsFolder()).toBe(path.join(os.homedir(), 'Music', 'Signals and Sorcery', 'New engine'));
  });
});

describe('S-880 P10b: no engine choice is left for New', () => {
  it('the mode-flag decision, the "new engine" request reader and the switch-off refusal are gone', () => {
    const exported = [...Object.keys(newProjectEngineModule), ...Object.keys(session)];
    for (const gone of ['NEW_ENGINE_LABEL', 'NEW_ENGINE_TOOLTIP', 'newProjectEngine', 'requestedEngineOf', 'NEW_ENGINE_SETTING_PATH', 'REFUSE_NEW_ENGINE_PROJECT_SWITCH_OFF', 'REFUSE_CORE_FLAG_OFF', 'ENGINE_SWITCH_TOAST']) {
      expect(exported).not.toContain(gone);
    }
  });
});
