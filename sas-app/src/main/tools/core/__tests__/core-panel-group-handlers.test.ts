/**
 * @jest-environment node
 */
/** The words and settings of a panel's row, set by a tool, are what the panel then reads, through the real panel storage. */
import type { PanelDataStorage } from '../../../services/core-panel-data-storage';

jest.mock('../../../../audio-engine/engine-client', () => ({ getSharedEngine: jest.fn(async () => { throw new Error('no engine here'); }), onSharedEngineEvent: jest.fn(() => () => undefined) }));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) } }));
jest.mock('electron', () => ({ ipcMain: { handle: jest.fn(), on: jest.fn() }, BrowserWindow: { getAllWindows: () => [] }, app: { getPath: () => '/nonexistent', getVersion: () => '0', getName: () => 'test', isPackaged: false, getAppPath: () => '/nonexistent' } }));
const mockPanel: { storage: PanelDataStorage | null; drain: () => Promise<void>; refuse: string } = { storage: null, drain: async () => undefined, refuse: '' };
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, [sceneId, key, value]: [string, string, unknown]): Promise<unknown> => {
    const caller = { pluginId, actor: `plugin:${pluginId}` } as never, scope = { kind: 'scene' as const, sceneId };
    if (method === 'getSceneData') return mockPanel.storage!.get(caller, scope, key);
    if (method !== 'setSceneData') throw new Error(`unexpected ${method}`);
    if (mockPanel.refuse && key.endsWith(mockPanel.refuse)) throw new Error('The project is read-only.');
    await mockPanel.storage!.set(caller, scope, key, value);
    return mockPanel.drain();
  },
}));

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { coreAppDataOnClose } from '../../../services/core-app-data';
import { coreStepLabel } from '../../../services/core-step-labels';
import { makeCorePanelDataStorage } from '../../../services/core-panel-data-storage';
import { CoreEntityDataWriter } from '../../../services/core-entity-data';
import { ENSEMBLE_STYLES, PANEL_FAMILIES, panelGroupTools } from '../../panel-group-tools';

const [ARP, PAD, ENSEMBLE, BASS] = ['arp', 'pad', 'ensemble', 'bass'].map((name) => `@signalsandsorcery/${name}-generator`) as [string, string, string, string];
class OwnedFake extends FakeCoreS6 {
  own(trackId: string, owner: string): void { (this.track(trackId)!.track as Record<string, unknown>).meta = { 'app.owner': owner }; }
}
const registry = ToolRegistry.getInstance();
let writer: CoreEntityDataWriter;
/** Opens a project in which these panels own these tracks. */
const open = (owners: Record<string, string>) => { const fake = new OwnedFake(); for (const [track, owner] of Object.entries(owners)) fake.own(track, owner); installFakeCoreS6(fake); };
const run = (name: string, params: Record<string, unknown>): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent' });
const place = (owner: string, key: string) => [{ pluginId: owner, actor: `plugin:${owner}` } as never, { kind: 'scene' as const, sceneId: IDS.verse }, key] as const;
const panelReads = (owner: string, key: string) => mockPanel.storage!.get(...place(owner, key));
const panelWrites = async (owner: string, key: string, value: unknown) => { await mockPanel.storage!.set(...place(owner, key), value); await writer.drain(); };

beforeEach(() => {
  for (const how of ['warn', 'log'] as const) jest.spyOn(console, how).mockImplementation(() => undefined);
  IntentLog.resetForTests();
  let t = 0;
  writer = new CoreEntityDataWriter({ now: () => (t += 1_000), setTimer: (fn) => setTimeout(fn, 0), clearTimer: () => undefined, notify: () => undefined, warn: () => undefined });
  Object.assign(mockPanel, { storage: makeCorePanelDataStorage(writer), drain: () => writer.drain(), refuse: '' });
  registry.clear();
  registry.registerAll(panelGroupTools);
});
afterEach(() => { coreAppDataOnClose(); uninstallFakeCoreS6(); registry.clear(); jest.restoreAllMocks(); });

it('an arp set by any of its voices keeps the setting where the panel reads it, and the rest as it was', async () => {
  open({ [IDS.lead]: ARP, [IDS.drums]: ARP });
  await panelWrites(ARP, `track:${IDS.lead}:arpVoice`, { groupId: IDS.lead, voiceIndex: 0, label: 'top' });
  await panelWrites(ARP, `track:${IDS.drums}:arpVoice`, { groupId: IDS.lead, voiceIndex: 1, label: 'low' });
  expect(await run('panel_settings_get', { track: IDS.drums })).toMatchObject({ success: true, changes: { stored: false, prompt: '', settings: { voiceCount: 2, rate: '1/16', split: 'vertical', linkSounds: false } } });
  await panelWrites(ARP, `track:${IDS.lead}:arpConfig`, { voiceCount: 3, rate: '1/4', split: 'horizontal' });
  expect(await run('panel_settings_set', { track: IDS.drums, rate: '1/8', prompt: 'slow bells' })).toMatchObject({ success: true });
  expect(await panelReads(ARP, `track:${IDS.lead}:arpConfig`)).toEqual({ voiceCount: 3, rate: '1/8', split: 'horizontal', linkSounds: false });
  expect(await panelReads(ARP, `track:${IDS.lead}:prompt`)).toBe('slow bells');
  expect(await panelReads(ARP, `track:${IDS.drums}:arpConfig`)).toBeNull();
  expect(await run('panel_settings_get', { track: IDS.lead })).toMatchObject({ changes: { stored: true, prompt: 'slow bells', settings: { rate: '1/8' } } });
  // What Undo calls it: the settings and the words of this one call, and not the panel's own records before it.
  const names = Array.from({ length: 100 }, (_, seq) => coreStepLabel({ steps: [seq], target: seq }));
  expect(names.filter((name) => name === 'Change settings')).toHaveLength(2);
});

it('refuses what the panel does not have or cannot be, and changes nothing', async () => {
  open({ [IDS.lead]: PAD, [IDS.drums]: BASS });
  for (const params of [{ rate: '1/8' }, { voiceCount: 3, rate: '1/8' }, { voiceCount: 9 }, { voiceCount: 1.5 }, { rests: 'often' }, { voiceCount: 3, rests: 'often' }, {}]) {
    expect([params, (await run('panel_settings_set', { track: IDS.lead, ...params })).success]).toEqual([params, false]);
  }
  expect(await panelReads(PAD, `track:${IDS.lead}:padConfig`)).toBeNull();
  expect((await run('panel_settings_set', { track: IDS.drums, voiceCount: 2 })).success).toBe(false);
  expect((await run('panel_settings_set', { track: IDS.drums, prompt: 'deep' })).success).toBe(true);
  expect(await panelReads(BASS, `track:${IDS.drums}:prompt`)).toBe('deep');
});

it('an ensemble that changes its instruments takes a style they have', async () => {
  open({ [IDS.lead]: ENSEMBLE });
  await run('panel_settings_set', { track: IDS.lead, instrumentation: 'horns' });
  expect(await panelReads(ENSEMBLE, `track:${IDS.lead}:ensembleConfig`)).toMatchObject({ instrumentation: 'horns', style: 'stabs' });
  expect(await run('panel_settings_set', { track: IDS.lead, style: 'chorale' })).toMatchObject({ success: false, message: 'horns have no style "chorale".' });
  expect(await panelReads(ENSEMBLE, `track:${IDS.lead}:ensembleConfig`)).toMatchObject({ style: 'stabs' });
});

it('says what was kept when only half could be', async () => {
  open({ [IDS.lead]: PAD });
  mockPanel.refuse = ':prompt';
  expect(await run('panel_settings_set', { track: IDS.lead, voiceCount: 4, prompt: 'x' })).toMatchObject({ success: false, message: 'The settings are changed, the words are not. The project is read-only.' });
});

/** The panels own these values; here is a copy, because their source draws a page. */
it('has the values that the panels have', () => {
  const source = (file: string) => readFileSync(path.resolve(__dirname, '../../../../../..', file), 'utf8');
  const one = (text: string, pattern: RegExp): string => { const found = pattern.exec(text); if (!found) throw new Error(`no ${pattern}`); return found[1]!; };
  const words = (text: string) => [...text.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  const list = (text: string, name: string) => words(one(text, new RegExp(`${name}\\b[^=]*= \\[([^\\]]*)\\]`)));
  const count = (text: string, name: string) => Number(one(text, new RegExp(`${name} = (\\d+)`)));
  const [arp, pad, ensemble] = [ARP, PAD, ENSEMBLE].map((id) => PANEL_FAMILIES[id]!) as [typeof PANEL_FAMILIES[string], typeof PANEL_FAMILIES[string], typeof PANEL_FAMILIES[string]];

  const arpCore = source('sas-arpeggiator-plugin/src/arp-core.ts'), arpRun = source('sas-arpeggiator-plugin/src/arp-generation.ts');
  expect(arp.settings).toEqual({ voiceCount: { min: count(arpCore, 'ARP_MIN_VOICES'), max: count(arpCore, 'ARP_MAX_VOICES') }, rate: list(arpCore, 'ARP_RATES'), split: list(arpCore, 'ARP_SPLITS'), linkSounds: 'switch' });
  expect(arp.first).toEqual({ voiceCount: count(arpRun, 'DEFAULT_VOICE_COUNT'), rate: one(arpRun, /DEFAULT_RATE: ArpRate = '([^']+)'/), split: one(arpRun, /DEFAULT_SPLIT: ArpSplit = '([^']+)'/), linkSounds: false });

  const shapes = source('sas-pad-plugin/src/pad-patterns.ts'), padRun = source('sas-pad-plugin/src/pad-generation.ts');
  expect(pad.settings).toEqual({
    voiceCount: { min: count(padRun, 'PAD_MIN_VOICES'), max: count(padRun, 'PAD_MAX_VOICES') }, duration: list(shapes, 'PAD_DURATION_MODES'),
    patternId: [...shapes.matchAll(/^ {4}id: '([^']+)'/gm)].map((m) => m[1]), voicing: list(shapes, 'PAD_VOICING_MODES'), rests: list(shapes, 'PAD_RESTS_MODES'),
  });
  const start = one(padRun, /DEFAULT_PAD_CONFIG: PadConfig = \{([^}]*)\}/);
  expect(pad.first).toEqual({ voiceCount: Number(one(start, /voiceCount: (\d+)/)), duration: one(start, /duration: '(\w+)'/), patternId: one(shapes, /DEFAULT_PATTERN_ID = '([^']+)'/), voicing: one(start, /voicing: '(\w+)'/), rests: one(start, /rests: '(\w+)'/) });

  const players = source('sas-plugin-sdk/src/ensemble-core/instrumentation.ts'), voices = source('sas-plugin-sdk/src/ensemble-core/voice-spec.ts'), run = source('sas-ensemble-plugin/src/ensemble-generation.ts');
  const kinds = list(players, 'ENSEMBLE_INSTRUMENTATIONS'), styles = one(players, /STYLES_FOR_INSTRUMENTATION: [^{]*\{([^}]*)\}/), firsts = one(players, /DEFAULT_STYLE_FOR_INSTRUMENTATION: [^{]*\{([^}]*)\}/);
  expect(ensemble.settings).toMatchObject({ voiceCount: { min: count(voices, 'ENSEMBLE_MIN_VOICES'), max: count(voices, 'ENSEMBLE_MAX_VOICES') }, instrumentation: kinds });
  expect(ensemble.first).toMatchObject({ voiceCount: count(run, 'DEFAULT_VOICE_COUNT'), style: one(run, /DEFAULT_STYLE: EnsembleStyle = '(\w+)'/) });
  for (const kind of kinds) {
    expect([...ENSEMBLE_STYLES[kind]!].sort()).toEqual(words(one(styles, new RegExp(`${kind}: \\[([^\\]]*)\\]`))).sort());
    expect(ENSEMBLE_STYLES[kind]![0]).toBe(one(firsts, new RegExp(`${kind}: '(\\w+)'`)));
  }
  expect([...ensemble.settings.style as string[]].sort()).toEqual([...new Set(Object.values(ENSEMBLE_STYLES).flat())].sort());
});
