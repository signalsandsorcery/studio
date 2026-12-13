/**
 * Vocal model installer — download/verify/extract/uninstall mechanics.
 *
 * The REAL assets are 20-350MB pinned-checksum downloads (verified end-to-end
 * by hand before the manifest was written); tests exercise the machinery with
 * tiny fixture archives and an injected fetcher. Real fs, real tar, no mocks
 * beyond the network.
 */

import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  installedModelVoices,
  isEngineInstalled,
  isModelInstalled,
  listVocalModels,
  resolveModelVoice,
  uninstallVocalModel,
  VOCAL_MODELS,
  engineBinaryPath,
  modelDir,
} from '../vocal-model-installer';

let userData: string;

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-vocal-models-'));
});

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

/** Fabricate an installed model by creating its expected files directly. */
function fabricateInstall(modelId: string): void {
  const def = VOCAL_MODELS.find((m) => m.id === modelId)!;
  const dir = modelDir(userData, modelId);
  for (const f of def.expectFiles) {
    const full = path.join(dir, f);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (f === 'espeak-ng-data') fs.mkdirSync(full, { recursive: true });
    else fs.writeFileSync(full, 'x');
  }
}

function fabricateEngine(): void {
  const bin = engineBinaryPath(userData);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(bin, 0o755);
}

describe('the manifest', () => {
  it('offers both families with pinned, plausible assets', () => {
    const families = new Set(VOCAL_MODELS.map((m) => m.family));
    expect(families).toEqual(new Set(['piper', 'kokoro']));
    for (const m of VOCAL_MODELS) {
      expect(m.asset.url).toMatch(/^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\//);
      expect(m.asset.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(m.asset.sizeBytes).toBeGreaterThan(1e6);
      expect(m.voices.length).toBeGreaterThan(0);
      expect(m.license.length).toBeGreaterThan(0);
    }
  });

  it('kokoro exposes its 11 speakers as individually pickable voices', () => {
    const kokoro = VOCAL_MODELS.find((m) => m.family === 'kokoro')!;
    expect(kokoro.voices).toHaveLength(11);
    expect(kokoro.voices[1]).toMatchObject({ id: 'kokoro:af_bella', sid: 1 });
  });
});

describe('install state', () => {
  it('reports not_installed on a fresh machine — the system simply knows', () => {
    for (const st of listVocalModels(userData)) {
      expect(st.state).toBe('not_installed');
    }
    expect(installedModelVoices(userData)).toEqual([]);
    expect(isEngineInstalled(userData)).toBe(false);
  });

  it('flips to installed when the expected files exist', () => {
    fabricateInstall('piper-en_US-lessac-medium');
    expect(isModelInstalled(userData, 'piper-en_US-lessac-medium')).toBe(true);
    const st = listVocalModels(userData).find((m) => m.id === 'piper-en_US-lessac-medium')!;
    expect(st.state).toBe('installed');
  });

  it('a partially-present model does NOT count as installed', () => {
    fabricateInstall('kokoro-en-v0_19');
    fs.rmSync(path.join(modelDir(userData, 'kokoro-en-v0_19'), 'voices.bin'));
    expect(isModelInstalled(userData, 'kokoro-en-v0_19')).toBe(false);
  });

  it('installed voices join the roster; uninstalled ones never appear', () => {
    fabricateInstall('kokoro-en-v0_19');
    const voices = installedModelVoices(userData);
    expect(voices.some((v) => v.id === 'kokoro:af_bella')).toBe(true);
    expect(voices.some((v) => v.id.startsWith('piper:'))).toBe(false);
  });
});

describe('resolveModelVoice', () => {
  it('resolves only when BOTH the model and the engine are present', () => {
    fabricateInstall('piper-en_US-lessac-medium');
    // Model there, engine missing → unavailable.
    expect(resolveModelVoice(userData, 'piper:en_US-lessac-medium')).toBeNull();
    fabricateEngine();
    const r = resolveModelVoice(userData, 'piper:en_US-lessac-medium');
    expect(r).not.toBeNull();
    expect(r!.family).toBe('piper');
  });

  it('returns null for unknown ids and uninstalled models', () => {
    expect(resolveModelVoice(userData, 'piper:nope')).toBeNull();
    expect(resolveModelVoice(userData, 'kokoro:af_bella')).toBeNull();
  });

  it('carries the kokoro speaker id through', () => {
    fabricateInstall('kokoro-en-v0_19');
    fabricateEngine();
    expect(resolveModelVoice(userData, 'kokoro:bm_george')!.sid).toBe(9);
  });
});

describe('uninstall', () => {
  it('removes the model and, with the last one, the engine', () => {
    fabricateInstall('piper-en_US-lessac-medium');
    fabricateInstall('kokoro-en-v0_19');
    fabricateEngine();

    uninstallVocalModel(userData, 'piper-en_US-lessac-medium');
    expect(isModelInstalled(userData, 'piper-en_US-lessac-medium')).toBe(false);
    // Kokoro still installed → the engine stays.
    expect(isEngineInstalled(userData)).toBe(true);

    uninstallVocalModel(userData, 'kokoro-en-v0_19');
    expect(isEngineInstalled(userData)).toBe(false);
  });

  it('is idempotent on a never-installed model', () => {
    expect(() => uninstallVocalModel(userData, 'piper-en_US-amy-medium')).not.toThrow();
  });
});

describe('download + verify + extract (via installVocalModel with an injected fetcher)', () => {
  /** Build a real .tar.bz2 fixture whose layout matches a manifest entry. */
  function buildFixtureArchive(def: (typeof VOCAL_MODELS)[number]): { archive: string; sha256: string } {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'vocal-fixture-'));
    const root = path.join(stage, def.extractDir);
    for (const f of def.expectFiles) {
      const full = path.join(root, f);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (f === 'espeak-ng-data') fs.mkdirSync(full, { recursive: true });
      else fs.writeFileSync(full, `fixture:${f}`);
    }
    const archive = path.join(stage, 'fixture.tar.bz2');
    // Run tar with cwd=stage and RELATIVE names so no argument carries a Windows
    // drive letter. GNU tar reads a leading `C:\...` as a remote host:path spec
    // ("Cannot connect to C:"); passing `fixture.tar.bz2` + the relative member
    // dir sidesteps that entirely and stays portable across GNU tar and bsdtar.
    execFileSync('tar', ['-cjf', 'fixture.tar.bz2', def.extractDir], { cwd: stage });
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    return { archive, sha256 };
  }

  it('rejects a checksum mismatch and leaves nothing installed', async () => {
    const { installVocalModel } = await import('../vocal-model-installer');
    const def = VOCAL_MODELS[0];
    const { archive } = buildFixtureArchive(def);
    // The real manifest hash will never match the fixture bytes.
    fabricateEngine(); // skip the engine leg
    await expect(
      installVocalModel(userData, def.id, async (_url, dest) => {
        fs.copyFileSync(archive, dest);
      }),
    ).rejects.toThrow(/Checksum mismatch/);
    expect(isModelInstalled(userData, def.id)).toBe(false);
    // A failed install surfaces as an error state the panel can Retry.
    expect(listVocalModels(userData).find((m) => m.id === def.id)!.state).toBe('error');
  });

  it('rejects unknown model ids', async () => {
    const { installVocalModel } = await import('../vocal-model-installer');
    await expect(installVocalModel(userData, 'nope', async () => {})).rejects.toThrow(/Unknown/);
  });
});
