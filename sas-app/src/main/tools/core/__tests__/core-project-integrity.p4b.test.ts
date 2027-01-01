/**
 * @jest-environment node
 *
 * S-871 P4b (D-499 headless): on a project of the engine core,
 *   - `project_dependencies` runs its CORE handler (the inventory from the document), never the legacy one: the music DB
 *     and the legacy engine throw if reached;
 *   - `project_verify_backup` runs as it is (`machine`) and verifies a `.sasproject` folder, read-only;
 *   - `project_export` runs the core's `project.export` (#233 item 10 follow-up; core-api-gap-handlers.ts);
 *   - the zip verify's scratch cleanup refuses every path but its own scratch folder.
 * Every call goes through the real ToolRegistry gate with the real tool definitions (the HTTP/CLI/MCP adapters wrap
 * the same `execute`). Packages are generated in jest tmp dirs; no real project is read.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { once } from 'node:events';
import archiver from 'archiver';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

interface ScanDescriptor {
  pluginId: string;
  name: string;
  manufacturer: string;
  type: string;
  category: string;
  version?: string;
}
const scan = {
  instruments: [] as ScanDescriptor[],
  fx: [] as ScanDescriptor[],
  byClassId: new Map<string, { descriptor: ScanDescriptor; instrument: boolean }>(),
  blacklisted: [] as string[],
  unsupported: [] as Array<{ name: string; reason: string }>,
  hang: false,
};
const never = (): Promise<never> => new Promise<never>(() => undefined);
jest.mock('../../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableInstruments: jest.fn(() => (scan.hang ? never() : Promise.resolve(scan.instruments))),
    getAvailableFx: jest.fn(() => (scan.hang ? never() : Promise.resolve(scan.fx))),
    getByClassId: jest.fn((id: string) => Promise.resolve(scan.byClassId.get(id.toLowerCase()))),
    getBlacklistedFiles: jest.fn(() => Promise.resolve(scan.blacklisted)),
    getUnsupportedPlugins: jest.fn(() => Promise.resolve(scan.unsupported)),
  },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { projectIntegrityTools, removeVerifyScratch, VERIFY_SCRATCH_PREFIX } from '../../project-integrity-tools';
import { _setDependencyScanBoundForTests } from '../core-project-integrity-handlers';
import { registerCorePanelDataPort } from '../../../services/core-panel-data-port';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { CORE_ROUTED_DOC_FREE, TOOL_CORE_CLASSIFICATION } from '../../tool-core-classification';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';

type Json = Record<string, unknown>;
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const registry = ToolRegistry.getInstance();
const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'cli' });

const AUDIO = Buffer.from('RIFF-pad-loop-bytes');
const ZONE = Buffer.from('RIFF-kick-bytes');
const IMPORTED = Buffer.from('RIFF-imported-not-placed');
const AUDIO_SRC = `audio/${sha(AUDIO)}.wav`;
const ZONE_SRC = `audio/${sha(ZONE)}.wav`;
const IMPORTED_SRC = `audio/${sha(IMPORTED)}.wav`;
const FX_CLASS = '0123456789abcdef0123456789abcdef';
const BUS_FX_CLASS = 'fedcba9876543210fedcba9876543210';
const STATE_REF = `plugin-state/${sha('tal-state')}.bin`;

let root: string;

function writePackage(pkg: string): void {
  const project = Buffer.from('{"id":"p"}');
  const files: Record<string, Buffer> = { 'project.json': project, [AUDIO_SRC]: AUDIO, [ZONE_SRC]: ZONE };
  for (const [rel, b] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(pkg, rel)), { recursive: true });
    fs.writeFileSync(path.join(pkg, rel), b);
  }
  const manifest = {
    schema: 'sas-project/1',
    formatVersion: 12,
    generation: 2,
    savedAt: '2026-11-24T00:00:00Z',
    appVersion: 't',
    coreVersion: 't',
    files: Object.fromEntries(Object.entries(files).map(([rel, b]) => [rel, { sha256: sha(b), size: b.length }])),
    logs: {},
    audio: { [sha(AUDIO)]: { mode: 'embedded', ext: 'wav' }, [sha(ZONE)]: { mode: 'external', ext: 'wav' } },
  };
  fs.writeFileSync(path.join(pkg, 'manifest.json'), JSON.stringify(manifest));
}

/** The S3 fixture song, plus what the inventory reads: records, an owner, FX, a sampler zone, an audio clip. */
function dependencyFake(): FakeCore {
  const fake = new FakeCore();
  const verse = (fake.project.decks as Json[])[0]?.scenes as Json[];
  const scene = verse[0] as Json;
  const tracks = scene.tracks as Json[];
  const bass = tracks[0] as Json;
  const bassChain = bass.chain as Json[];
  (bassChain[0] as Json).stateRef = STATE_REF;
  bass.meta = {
    'app.owner': 'sas-bass-plugin',
    'app.plugins': { [IDS.slotBassSynth]: { pluginId: 'VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b', name: 'TAL-BassLine-101', kind: 'instrument' } },
  };
  bassChain.push({ type: 'external', id: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd9', enabled: true, format: 'vst3', identifier: FX_CLASS, stateRef: null });
  const drums = tracks[1] as Json;
  drums.meta = { 'app.owner': 'sas-drum-plugin' };
  ((drums.chain as Json[])[0] as Json).zones = [{ sample: ZONE_SRC, rootKey: 36, minKey: 36, maxKey: 36, openEnded: false }];
  const busChain = ((scene.buses as Json[])[0] as Json).chain as Json[];
  busChain.push({ type: 'external', id: 'dddddddd-dddd-4ddd-8ddd-dddddddddd10', enabled: true, format: 'au', identifier: BUS_FX_CLASS, stateRef: null });
  const pad = ((verse[1] as Json).tracks as Json[])[0] as Json;
  pad.meta = { 'app.owner': 'sas-loops-plugin', 'app.sample': { sampleId: 's1', filename: 'pad.wav' } };
  pad.audioClips = [{ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', source: AUDIO_SRC, rate: 48_000, startFrames: 0, offsetFrames: 0, lengthFrames: 48_000, gainDb: 0 }];
  // Default synth tracks on the engine core use built-in Simulacrum (`sas.simulacrum`), which is never a third-party dependency.
  for (const sc of verse) {
    for (const tr of (sc as Json).tracks as Json[]) {
      for (const sl of (tr.chain as Json[]) ?? []) {
        if (typeof sl.identifier === 'string' && sl.identifier.startsWith('VST3-Surge XT-')) {
          sl.identifier = 'sas.simulacrum';
        }
      }
    }
  }
  return fake;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p4b-core-')));
  IntentLog.resetForTests();
  registry.clear();
  registry.registerAll(projectIntegrityTools);
  scan.instruments = [{ pluginId: 'VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b', name: 'TAL-BassLine-101', manufacturer: 'TAL', type: 'vst3', category: 'Synth', version: '1.9' }];
  scan.fx = [];
  scan.byClassId = new Map([[BUS_FX_CLASS, { descriptor: { pluginId: 'AudioUnit:Effects/aufx,Dly1,Ven1', name: 'Bus Delay', manufacturer: 'V', type: 'au', category: 'Fx' }, instrument: false }]]);
  scan.blacklisted = [];
  scan.unsupported = [];
  scan.hang = false;
  registerCorePanelDataPort({
    get: async (_c, scope, key) =>
      scope.kind === 'project' && key === 'projectSamples'
        ? {
            v: 1,
            samples: [
              { id: `core-sample:${sha(AUDIO)}`, source: AUDIO_SRC, rate: 48_000, frames: 48_000, channels: 2, filename: 'pad.wav', importedAt: 't' },
              { id: `core-sample:${sha(IMPORTED)}`, source: IMPORTED_SRC, rate: 48_000, frames: 100, channels: 2, filename: 'unused.wav', importedAt: 't' },
            ],
          }
        : null,
    getAll: async () => ({}),
    set: async () => undefined,
    delete: async () => undefined,
  });
});

afterEach(() => {
  uninstallFakeCore();
  registerCorePanelDataPort(null);
  _setDependencyScanBoundForTests(null);
  registry.clear();
  jest.restoreAllMocks();
  expect(root.startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('classification', () => {
  it('routes project_dependencies, runs project_verify_backup as-is (machine), routes project_export to the core', () => {
    expect(TOOL_CORE_CLASSIFICATION.get('project_dependencies')).toEqual({ core: 'native', route: 'core' });
    expect(TOOL_CORE_CLASSIFICATION.get('project_verify_backup')).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
    expect(TOOL_CORE_CLASSIFICATION.get('project_export')).toEqual({ core: 'native', route: 'core' });
    // Readers may export (ADR 0002 A5): it never writes the open document.
    expect(CORE_ROUTED_DOC_FREE.has('project_export')).toBe(true);
  });
});

describe('project_dependencies on a core project (from the document)', () => {
  it('lists instruments, effects, panels, samples, audio and states; the legacy handler and the DB never run', async () => {
    const pkg = path.join(root, 'Song.sasproject');
    writePackage(pkg);
    installFakeCore(dependencyFake(), { path: pkg });
    const r = await run('project_dependencies');
    expect(r.success).toBe(true);
    const c = r.changes as Json;
    // Surge XT (the default instrument, named by its plugin identifier) is skipped, as the legacy tool skips it.
    expect(c.thirdPartyInstruments).toEqual([
      expect.objectContaining({ pluginId: 'VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b', name: 'TAL-BassLine-101', format: 'VST3', kind: 'instrument', trackCount: 1, hasEmbeddedPatch: true, installed: true, availability: 'installed', version: '1.9', identity: 'record' }),
    ]);
    // By name: an unnamed class id sorts first.
    expect(c.thirdPartyEffects).toEqual([
      expect.objectContaining({ pluginId: FX_CLASS, identifier: FX_CLASS, kind: 'fx', installed: false, availability: 'not_installed', identity: 'identifier', trackCount: 1 }),
      expect.objectContaining({ pluginId: 'AudioUnit:Effects/aufx,Dly1,Ven1', name: 'Bus Delay', format: 'AudioUnit', kind: 'fx', trackCount: 0, slotCount: 1, availability: 'installed', identity: 'scan' }),
    ]);
    expect(c.missingCount).toBe(1);
    expect((c.generatorPlugins as Json[]).map((g) => g.pluginId).sort()).toEqual(['sas-bass-plugin', 'sas-drum-plugin', 'sas-loops-plugin']);
    expect(c.sampleCount).toBe(1);
    expect(c.embeddedStates).toBe(1);
    expect(c.audio).toEqual({
      blobs: [
        { source: IMPORTED_SRC, clips: 0, samplerZones: 0, projectSample: true, mode: 'unlisted' },
        { source: AUDIO_SRC, clips: 1, samplerZones: 0, projectSample: true, mode: 'embedded' },
        { source: ZONE_SRC, clips: 0, samplerZones: 1, projectSample: false, mode: 'external' },
      ].sort((a, b) => a.source.localeCompare(b.source)),
      clipCount: 1,
      samplerZoneCount: 1,
      externalCount: 1,
    });
    expect(c.projectSamples).toEqual({
      count: 2,
      unused: 1,
      items: [
        { id: `core-sample:${sha(AUDIO)}`, filename: 'pad.wav', source: AUDIO_SRC, inUse: true },
        { id: `core-sample:${sha(IMPORTED)}`, filename: 'unused.wav', source: IMPORTED_SRC, inUse: false },
      ],
    });
    expect(c.scanAvailable).toBe(true);
    expect(r.message).toMatch(/1 NOT available here/);
    expect(r.message).toMatch(/stored outside the project/);
  });

  it('blacklisted and incompatible plugins are told apart, as on the legacy path', async () => {
    installFakeCore(dependencyFake(), { path: path.join(root, 'none.sasproject') });
    scan.instruments = [];
    scan.blacklisted = ['/Library/Audio/Plug-Ins/VST3/TAL-BassLine-101.vst3'];
    const r = await run('project_dependencies');
    const inst = (r.changes as Json).thirdPartyInstruments as Json[];
    expect(inst[0]).toMatchObject({ availability: 'blacklisted', installed: false });
    scan.blacklisted = [];
    scan.unsupported = [{ name: 'TAL-BassLine-101', reason: 'Intel-only build' }];
    const r2 = await run('project_dependencies');
    expect(((r2.changes as Json).thirdPartyInstruments as Json[])[0]).toMatchObject({ availability: 'incompatible' });
    expect(r2.message).toMatch(/Intel-only build/);
  });

  it('a scan that does not answer in time: availability unknown, said in the reply, never "missing"', async () => {
    installFakeCore(dependencyFake(), { path: path.join(root, 'none.sasproject') });
    scan.hang = true;
    _setDependencyScanBoundForTests(20);
    const r = await run('project_dependencies');
    expect(r.success).toBe(true);
    const c = r.changes as Json;
    expect(c.scanAvailable).toBe(false);
    expect(c.missingCount).toBe(0);
    expect(((c.thirdPartyInstruments as Json[])[0] as Json).availability).toBe('unknown');
    expect(r.message).toMatch(/could not be read in time/);
  });
});

describe('project_verify_backup on a core project (machine, read-only)', () => {
  it('verifies a .sasproject folder through the registry; a damaged blob is reported', async () => {
    installFakeCore(new FakeCore(), { path: path.join(root, 'Open.sasproject') });
    const pkg = path.join(root, 'Backup.sasproject');
    writePackage(pkg);
    const ok = await run('project_verify_backup', { path: pkg });
    expect(ok.success).toBe(true);
    expect(ok.changes).toMatchObject({ ok: true, format: 'sasproject', hasChecksums: true, filesChecked: 3, blobsChecked: 2, externalAudio: [ZONE_SRC] });
    fs.writeFileSync(path.join(pkg, AUDIO_SRC), Buffer.from('X'.repeat(AUDIO.length)));
    const bad = await run('project_verify_backup', { path: pkg });
    expect(bad.changes).toMatchObject({ ok: false, corruptFiles: [AUDIO_SRC] });
    expect(bad.message).toMatch(/1 corrupt/);
  });

  it('verifies a project exported as one file, and refuses another zip in words', async () => {
    installFakeCore(new FakeCore(), { path: path.join(root, 'Open.sasproject') });
    const file = path.join(root, 'Backup.sasproject.zip');
    const { exportProjectArchive } = await import('../../../services/project-archive');
    expect(await exportProjectArchive(file, undefined, async (dest) => { writePackage(dest); return { success: true }; })).toMatchObject({ success: true });
    const r = await run('project_verify_backup', { path: file });
    expect(r).toMatchObject({ success: true, changes: { ok: true, format: 'zip', blobsChecked: 2 } });
    fs.writeFileSync(file, 'no zip');
    expect(await run('project_verify_backup', { path: file })).toMatchObject({ success: false, error: 'unsupported_value', message: expect.stringContaining('damaged') });
  });

  it.each([
    ['healthy', true, 'current', 2, true],
    ['same-size', false, 'current', 2, true],
    ['short', false, 'previous', 1, true],
    ['missing', false, 'previous', 1, true],
    ['named-damage', false, 'recovery', null, false],
    ['named-previous-journal', false, 'previous', 1, false],
    ['previous-lazy-damage', false, 'previous', 1, false],
  ])('separates complete integrity from open selection for %s', async (
    mode, ok, opensAt, openCandidateGeneration, structureOk
  ) => {
    const pkg = path.join(root, `${mode}.sasproject`);
    writePackage(pkg);
    const original = JSON.parse(fs.readFileSync(path.join(pkg, 'manifest.json'), 'utf8'));
    const previous = { ...original, generation: 1, files: { ...original.files } };
    if (mode === 'previous-lazy-damage') {
      fs.writeFileSync(path.join(pkg, AUDIO_SRC), Buffer.alloc(AUDIO.length, 51));
    } else {
      delete previous.files[AUDIO_SRC]; // prior project can predate the current recording
    }
    if (mode === 'named-previous-journal' || mode === 'previous-lazy-damage') {
      const prevProject = Buffer.from('{"id":"previous"}');
      const journal = path.join(pkg, '.commit', 'prev');
      fs.mkdirSync(journal, { recursive: true });
      fs.writeFileSync(path.join(journal, sha(prevProject)), prevProject);
      previous.files['project.json'] = { sha256: sha(prevProject), size: prevProject.length };
    }
    fs.writeFileSync(path.join(pkg, 'manifest.prev.json'), JSON.stringify(previous));
    if (mode === 'short') fs.writeFileSync(path.join(pkg, AUDIO_SRC), AUDIO.subarray(0, 2));
    if (mode === 'missing') fs.unlinkSync(path.join(pkg, AUDIO_SRC));
    if (mode === 'same-size') fs.writeFileSync(path.join(pkg, AUDIO_SRC), Buffer.alloc(AUDIO.length, 90));
    if (mode === 'named-damage' || mode === 'named-previous-journal' || mode === 'previous-lazy-damage') {
      fs.writeFileSync(path.join(pkg, 'project.json'), '{"damaged":true}');
    }
    const r = await run('project_verify_backup', { path: pkg });
    expect(r).toMatchObject({ success: true, changes: { ok, opensAt, openCandidateGeneration, structureOk } });
    if (mode === 'same-size' || mode === 'previous-lazy-damage') {
      expect(r.changes).toMatchObject({ ok: false, corruptFiles: expect.arrayContaining([AUDIO_SRC]),
        openCandidateBlobErrors: [AUDIO_SRC] });
      expect(r.message).toMatch(/first read/i);
    }
  });

  it.each([
    ['current', 'filename'],
    ['current', 'manifest'],
    ['previous', 'filename'],
    ['previous', 'manifest'],
  ])('reports a %s candidate with a %s hash mismatch independently', async (opensAt, mismatch) => {
    const pkg = path.join(root, `${opensAt}-${mismatch}.sasproject`);
    writePackage(pkg);
    const currentFile = path.join(pkg, 'manifest.json');
    const candidate = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
    const different = Buffer.alloc(AUDIO.length, 33);
    candidate.files[AUDIO_SRC].sha256 = sha(different);
    if (mismatch === 'filename') fs.writeFileSync(path.join(pkg, AUDIO_SRC), different);

    const generation = opensAt === 'current' ? 2 : 1;
    candidate.generation = generation;
    if (opensAt === 'previous') {
      const projectPath = path.join(pkg, 'project.json');
      const journal = path.join(pkg, '.commit', 'prev');
      fs.mkdirSync(journal, { recursive: true });
      const original = fs.readFileSync(projectPath);
      fs.writeFileSync(path.join(journal, candidate.files['project.json'].sha256), original);
      fs.writeFileSync(projectPath, original.subarray(0, 1));
      fs.writeFileSync(path.join(pkg, 'manifest.prev.json'), JSON.stringify(candidate));
      const current = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
      current.files['project.json'].sha256 = sha(Buffer.from('unavailable current save'));
      fs.writeFileSync(currentFile, JSON.stringify(current));
    } else {
      fs.writeFileSync(currentFile, JSON.stringify(candidate));
    }

    const verdict = await run('project_verify_backup', { path: pkg });
    expect(verdict).toMatchObject({
      success: true,
      changes: {
        ok: false,
        opensAt,
        openCandidateGeneration: generation,
        openCandidateBlobErrors: mismatch === 'filename' ? [AUDIO_SRC] : [],
      },
    });
    if (mismatch === 'filename') expect(verdict.message).toMatch(/first read/i);
    else expect(verdict.message).not.toMatch(/first read/i);
    if (opensAt === 'current') {
      expect(verdict.changes).toMatchObject({
        corruptFiles: [AUDIO_SRC],
        problems: [expect.objectContaining({
          path: AUDIO_SRC,
          detail: mismatch === 'filename'
            ? 'its sha256 does not match its content-addressed name'
            : 'its sha256 does not match the manifest',
        })],
      });
    }
  });

  it('keeps both backup formats on the same registered surface', async () => {
    installFakeCore(new FakeCore(), { path: path.join(root, 'Open.sasproject') });
    const pkg = path.join(root, 'Generated.sasproject');
    writePackage(pkg);
    const currentPath = path.join(pkg, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(currentPath, 'utf8'));
    fs.writeFileSync(path.join(pkg, 'manifest.prev.json'), JSON.stringify({ ...manifest, generation: 1 }));
    const healthy = await run('project_verify_backup', { path: pkg });
    expect(healthy).toMatchObject({ success: true, changes: {
      format: 'sasproject', ok: true, opensAt: 'current', generation: 2, openCandidateGeneration: 2,
    } });

    const missingPath = 'audio/' + sha('missing fixture clip') + '.wav';
    manifest.files[missingPath] = { sha256: sha('missing fixture clip'), size: 20 };
    fs.writeFileSync(currentPath, JSON.stringify(manifest));
    const older = await run('project_verify_backup', { path: pkg });
    expect(older).toMatchObject({ success: true, changes: {
      format: 'sasproject', ok: false, opensAt: 'previous', generation: 2, openCandidateGeneration: 1,
      missingFiles: [missingPath], changedDuringVerify: false,
    } });

    const legacy = path.join(root, 'Generated.sasproj');
    const stream = fs.createWriteStream(legacy);
    const closed = once(stream, 'close');
    const archive = archiver('zip');
    archive.on('error', error => stream.destroy(error));
    archive.pipe(stream);
    const data = JSON.stringify({ scenes: [], tracks: [], chordProgressions: [], audioTracks: [], sampleTracks: [] });
    const sample = 'samples/fixture.wav';
    const md5 = (bytes: string) => createHash('md5').update(bytes).digest('hex');
    archive.append(data, { name: 'project-data.json' });
    archive.append('damaged fixture sample', { name: sample });
    archive.append(JSON.stringify({
      formatVersion: 2,
      checksums: { 'project-data.json': md5(data), [sample]: md5('original fixture sample') },
      assets: { samples: [{ archivePath: sample }] },
    }), { name: 'manifest.json' });
    await Promise.all([archive.finalize(), closed]);
    const damaged = await run('project_verify_backup', { path: legacy });
    expect(damaged).toMatchObject({ success: true, changes: {
      ok: false, structureOk: true, checksumCoverage: 'complete', corruptFiles: [sample],
    } });
    expect(damaged.changes).not.toHaveProperty('opensAt');
  });

  it('a folder with no manifest is refused as not a project', async () => {
    const pkg = path.join(root, 'Empty.sasproject');
    fs.mkdirSync(pkg);
    const r = await run('project_verify_backup', { path: pkg });
    expect(r).toMatchObject({ success: false, error: 'unsupported_value' });
  });

  it('project_export on core reaches the core handler (no longer refused): freeze is refused there, worded', async () => {
    installFakeCore(new FakeCore(), { path: path.join(root, 'Open.sasproject') });
    const r = await run('project_export', { outputPath: path.join(root, 'x'), freeze: true });
    expect(r).toMatchObject({ success: false, error: 'freeze_unsupported' });
    expect(r.error).not.toBe('unsupported_in_core_project');
  });
});

describe('the zip verify scratch cleanup refuses everything but its own scratch folder', () => {
  it('removes a scratch folder directly under the temp root', async () => {
    const tmpRoot = path.join(root, 'tmp');
    fs.mkdirSync(tmpRoot);
    const dir = fs.mkdtempSync(path.join(tmpRoot, VERIFY_SCRATCH_PREFIX));
    fs.writeFileSync(path.join(dir, 'f'), 'x');
    expect(await removeVerifyScratch(dir, tmpRoot)).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('refuses a prefix-less folder, a nested folder, a bare prefix, a package, a symlink, a home and the temp root', async () => {
    const tmpRoot = path.join(root, 'tmp');
    fs.mkdirSync(tmpRoot);
    const other = path.join(tmpRoot, 'my-project');
    const nested = path.join(tmpRoot, 'x', `${VERIFY_SCRATCH_PREFIX}abc`);
    const bare = path.join(tmpRoot, VERIFY_SCRATCH_PREFIX);
    const pkg = path.join(tmpRoot, 'Song.sasproject');
    const link = path.join(tmpRoot, `${VERIFY_SCRATCH_PREFIX}link`);
    for (const d of [other, nested, bare, pkg]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'keep'), 'x');
    }
    fs.symlinkSync(other, link);
    // A decoy "home" in the jest dir: never the real (or lab) home, so a broken guard can only delete scratch.
    const home = path.join(root, 'home-decoy');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'keep'), 'x');
    for (const d of [other, nested, bare, pkg, link, home, tmpRoot, `${tmpRoot}/../tmp/${VERIFY_SCRATCH_PREFIX}..`]) {
      expect(await removeVerifyScratch(d, tmpRoot)).toBe(false);
    }
    for (const d of [other, nested, bare, pkg, home]) expect(fs.existsSync(path.join(d, 'keep'))).toBe(true);
    expect(fs.existsSync(link)).toBe(true);
  });

  it('a zip verify removes the scratch folder it made', async () => {
    const made: string[] = [];
    const real = fs.promises.mkdtemp.bind(fs.promises);
    jest.spyOn(fs.promises, 'mkdtemp').mockImplementation((async (prefix: string) => {
      const d = await real(prefix);
      made.push(d);
      return d;
    }) as unknown as typeof fs.promises.mkdtemp);
    const zip = path.join(root, 'not-a-zip.sasproj');
    fs.writeFileSync(zip, 'not a zip');
    const r = await run('project_verify_backup', { path: zip });
    expect(r.success).toBe(false);
    expect(made).toHaveLength(1);
    expect(path.basename(made[0] as string).startsWith(VERIFY_SCRATCH_PREFIX)).toBe(true);
    expect(fs.existsSync(made[0] as string)).toBe(false);
  });
});
