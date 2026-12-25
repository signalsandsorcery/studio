/**
 * @jest-environment node
 *
 * S-591: the feature census's static extractor counts what the app really has. Each section is checked against an
 * independent source (the registry and ledgers loaded by jest, or a plain text count of the file it walks), so a
 * collector that silently under-counts turns this red instead of hiding a lost feature in a scrub PR.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ToolRegistry } from '../../../src/main/services/tool-registry';
import { registerAllTools } from '../../../src/main/tools/register-all-tools';
import { CHANNEL_TOOL_MAP, EXCLUDED_CHANNELS } from '../../../src/main/tools/tool-coverage-ledger';
import { HOST_METHOD_TOOL_MAP, EXCLUDED_HOST_METHODS } from '../../../src/main/tools/plugin-host-coverage-ledger';
import { PREVIEW_LIMITATIONS } from '../../../src/shared/preview/preview-limitations';
import { RETIRED_TOOLS } from '../../../src/main/tools/tool-core-classification';
import {
  collectCliCommands,
  collectHostMethods,
  collectIpcChannels,
  collectPanels,
  collectPreload,
  collectPreview,
  collectSettingsSections,
  collectTools,
  SOURCES,
} from '../static-census';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { itWith } = require('../../../src/test/jest/left-out') as { itWith(files: string[], name: string, run: () => void): void };
// eslint-disable-next-line @typescript-eslint/no-var-requires -- the census's compare is a plain CommonJS module
const { compareStatic, compareLive } = require('../compare') as {
  compareStatic(a: unknown, b: unknown): { losses: string[]; added: string[]; changed: string[] };
  compareLive(a: unknown, b: unknown): { losses: string[]; added: string[]; changed: string[] };
};

const APP = path.resolve(__dirname, '..', '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(APP, rel), 'utf8');
const sorted = (xs: Iterable<string>): string[] => [...xs].sort();

// The census records the SHIPPED classification (census.js clears SAS_STORE_RECORDING: unset = recording on);
// jest.setup.js turns recording off for the unit gate, so these suites turn it on and restore '0' (its convention).
beforeAll(() => {
  process.env.SAS_STORE_RECORDING = '1';
});
afterAll(() => {
  process.env.SAS_STORE_RECORDING = '0';
});

describe('feature census: static extractor', () => {
  test('tools: exactly the ToolRegistry after registerAllTools (deferred, core-only and unavailable included)', () => {
    const { tools, retiredTools } = collectTools(APP);
    registerAllTools();
    const registry = ToolRegistry.getInstance();
    const viaList = registry.listTools({ includeDeferred: true, includeUnavailable: true }).map((t) => t.name);
    expect(tools.length).toBeGreaterThan(300);
    for (const name of viaList) expect(registry.has(name)).toBe(true);
    // Every listed tool is in the census, and every census tool is registered.
    expect(viaList.filter((n) => !tools.some((t) => t.name === n))).toEqual([]);
    expect(tools.filter((t) => !registry.has(t.name)).map((t) => t.name)).toEqual([]);
    expect(retiredTools).toEqual(sorted(Object.keys(RETIRED_TOOLS)));
    // A text count of registerAll/register calls in the registration file would not be a tool count; but each known
    // anchor must be present with the flags the registry holds.
    for (const name of ['scene_create', 'project_save', 'deck_play', 'tool_search', 'app_preview_limitations']) {
      const t = tools.find((x) => x.name === name);
      const def = registry.get(name);
      expect(t).toBeDefined();
      expect(t?.deferLoading).toBe(def?.deferLoading === true);
      expect(t?.readOnly).toBe(def?.readOnly === true);
    }
  });

  test('IPC channels: exactly the coverage ledger (which the coverage gate pins to the ipcMain.handle walk)', () => {
    const channels = collectIpcChannels(APP);
    expect(channels.length).toBeGreaterThan(250);
    expect(channels.map((c) => c.channel)).toEqual(sorted([...Object.keys(CHANNEL_TOOL_MAP), ...Object.keys(EXCLUDED_CHANNELS)]));
    expect(channels.filter((c) => c.ledger === 'unclassified')).toEqual([]);
    // Text cross-check: every literal ipcMain.handle('x' in src/main production code is in the census.
    const literal = new Set<string>();
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === '__tests__' || e.name.startsWith('.')) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.ts$/.test(e.name) && !e.name.endsWith('.d.ts')) {
          for (const m of fs.readFileSync(full, 'utf8').matchAll(/ipcMain\.handle\(\s*['"]([^'"]+)['"]/g)) literal.add(m[1]);
        }
      }
    };
    walk(path.join(APP, SOURCES.mainDir));
    expect(literal.size).toBeGreaterThan(200);
    expect([...literal].filter((c) => !channels.some((x) => x.channel === c))).toEqual([]);
  });

  test('preload: every literal ipcRenderer.invoke channel and every exposed namespace is counted', () => {
    const { api, invoked } = collectPreload(APP);
    const text = read(SOURCES.preload);
    const literal = new Set([...text.matchAll(/ipcRenderer\.(?:invoke|send|sendSync)\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]));
    expect(literal.size).toBeGreaterThan(200);
    expect(invoked).toEqual(sorted(literal));
    const worlds = [...text.matchAll(/exposeInMainWorld\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const w of worlds) expect(api.some((a) => a === w || a.startsWith(`${w}.`))).toBe(true);
    expect(api.filter((a) => a.startsWith('electronAPI.')).length).toBeGreaterThan(300);
  });

  test('PluginHost methods: exactly the host-method ledger', () => {
    const methods = collectHostMethods(APP, collectPreview(APP));
    expect(methods.length).toBeGreaterThan(150);
    expect(methods.map((m) => m.method)).toEqual(sorted([...Object.keys(HOST_METHOD_TOOL_MAP), ...Object.keys(EXCLUDED_HOST_METHODS)]));
    expect(methods.find((m) => m.method === 'startTrackRecording')?.previewLimitation).toBe('recording');
  });

  test('panels: one per `new …Plugin(` in src/plugins/index.ts, with the documented default-on set', () => {
    const panels = collectPanels(APP);
    const constructed = [...read(SOURCES.plugins).matchAll(/plugin:\s*new\s+\w+Plugin\(/g)].length;
    expect(panels.length).toBe(constructed);
    expect(panels.length).toBeGreaterThanOrEqual(15);
    expect(panels.every((p) => p.package.startsWith('@signalsandsorcery/') && typeof p.defaultEnabled === 'boolean')).toBe(true);
    const on = panels.filter((p) => p.defaultEnabled).map((p) => p.manifestExport);
    expect(sorted(on)).toEqual(
      sorted(['drumManifest', 'instrumentManifest', 'synthManifest', 'bassManifest', 'ensembleManifest', 'arpManifest', 'padManifest', 'loopsManifest'])
    );
  });

  test('settings sections: one per <CollapsibleSection in the Settings window, all resolved to text', () => {
    const sections = collectSettingsSections(APP);
    const count = [...read(SOURCES.settings).matchAll(/<CollapsibleSection\b/g)].length;
    expect(sections.length).toBe(count);
    expect(sections.filter((s) => s.startsWith('{'))).toEqual([]);
    expect(sections).toContain('What this preview does not do yet');
  });

  test('CLI: the own commands of the installed sas, each of a pair by itself, and no tool', () => {
    expect(collectCliCommands(APP)).toEqual(expect.arrayContaining(
      ['command add', 'command remove', 'events stream', 'health', 'jobs wait', 'list-actions', 'quit', 'run', 'start', 'status', 'tool_search'],
    ));
    expect(collectCliCommands(APP).filter((command) => /[^a-z _-]/.test(command))).toEqual([]);
  });

  test('preview limitations: every item, refused tools recorded', () => {
    const preview = collectPreview(APP);
    expect(preview.map((p) => p.id)).toEqual(sorted(PREVIEW_LIMITATIONS.map((p) => p.id)));
  });
});

describe('feature census: compare', () => {
  const base = {
    tools: [
      { name: 'a', core: 'core', coreDetail: null },
      { name: 'b', core: 'as-is', coreDetail: 'machine' },
    ],
    panels: [{ manifestExport: 'drumManifest', defaultEnabled: true }],
    settingsSections: ['About'],
  };

  test('nothing lost: no losses, additions reported', () => {
    const r = compareStatic(base, { ...base, settingsSections: ['About', 'New'] });
    expect(r.losses).toEqual([]);
    expect(r.added).toEqual(['settingsSections: New']);
  });

  test('a missing item, a core downgrade and a default-on panel turned off are losses', () => {
    const r = compareStatic(base, {
      tools: [{ name: 'b', core: 'unsupported', coreDetail: 'later' }],
      panels: [{ manifestExport: 'drumManifest', defaultEnabled: false }],
      settingsSections: [],
    });
    expect(r.losses).toEqual([
      'tools: a is missing',
      'tools: b: core class as-is -> unsupported (later)',
      'panels: drumManifest: default-on panel is no longer on by default',
      'settingsSections: About is missing',
    ]);
  });

  test('live: PASS -> FAIL and a missing check are losses; SKIPPED -> PASS is not', () => {
    const before = { checks: [{ id: 'x', status: 'PASS' }, { id: 'y', status: 'PASS' }, { id: 'z', status: 'SKIPPED-WITH-REASON' }] };
    const after = { checks: [{ id: 'x', status: 'FAIL', detail: 'boom' }, { id: 'z', status: 'PASS' }] };
    const r = compareLive(before, after);
    expect(r.losses).toEqual(['check x: PASS -> FAIL (boom)', 'check y is missing (was PASS)']);
    expect(r.changed).toEqual(['check z: SKIPPED-WITH-REASON -> PASS']);
  });

  itWith(['scripts/feature-census/baseline/static-baseline.json'], 'the committed baseline matches the tree (a scrub PR that loses a feature fails here first)', () => {
    const baselineFile = path.join(__dirname, '..', 'baseline', 'static-baseline.json');
    const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8')) as Record<string, unknown>;
    const current = {
      tools: collectTools(APP).tools,
      ipcChannels: collectIpcChannels(APP),
      hostMethods: collectHostMethods(APP, collectPreview(APP)),
      panels: collectPanels(APP),
      settingsSections: collectSettingsSections(APP),
      previewLimitations: collectPreview(APP),
    };
    const subset = Object.fromEntries(Object.keys(current).map((k) => [k, baseline[k]]));
    expect(compareStatic(subset, current).losses).toEqual([]);
  });
});
