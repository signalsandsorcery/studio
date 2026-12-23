/**
 * S-389 — resources/mir/thresholds-v1.json: loading, the provenance-completeness guard, ref and
 * tolerance resolution, and the file-location precedence.
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  THRESHOLDS_VERSION,
  _resetThresholdsCacheForTesting,
  getThresholds,
  loadThresholdsFile,
  minConfidenceFor,
  numericThreshold,
  resolveThresholdRef,
  thresholdsFileCandidates,
  thresholdsFromDocument,
  toleranceFor,
  validateThresholdsDocument,
} from '../thresholds';

const SAS_APP_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const MONOREPO_ROOT = path.resolve(SAS_APP_ROOT, '..');
const REAL_FILE = path.join(SAS_APP_ROOT, 'resources', 'mir', 'thresholds-v1.json');

function realDoc(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(REAL_FILE, 'utf8')) as Record<string, unknown>;
}

afterEach(() => {
  delete process.env.SAS_MIR_THRESHOLDS_PATH;
  _resetThresholdsCacheForTesting();
});

describe('thresholds-v1.json (the shipped file)', () => {
  it('is valid: every number sits in a {value, basis, provenance} leaf', () => {
    const validation = validateThresholdsDocument(realDoc());
    expect(validation).toMatchObject({ ok: true, version: THRESHOLDS_VERSION });
  });

  it('resolves from this module in dev / jest and loads', () => {
    const t = loadThresholdsFile();
    expect(t.sourcePath).toBe(REAL_FILE);
    expect(t.leaves.size).toBeGreaterThanOrEqual(6);
  });

  it('every leaf has a provenance and a known basis; provisional leaves say so', () => {
    const t = loadThresholdsFile();
    for (const [leafPath, leaf] of t.leaves) {
      expect({ leafPath, provenance: leaf.provenance.trim().length > 0 }).toEqual({ leafPath, provenance: true });
      if (leaf.basis === 'provisional') expect(leaf.provenance).toMatch(/provisional/i);
    }
  });

  it('every mirrors_code leaf cites sas-app/<file>:<line>, and every cited line still holds the value', () => {
    const t = loadThresholdsFile();
    const citation = /sas-app\/([\w./-]+\.ts):(\d+)(?:-(\d+))?/gu;
    let checked = 0;
    for (const [leafPath, leaf] of t.leaves) {
      if (leaf.basis !== 'mirrors_code') continue;
      const cites = [...leaf.provenance.matchAll(citation)];
      expect({ leafPath, cites: cites.length > 0 }).toEqual({ leafPath, cites: true });
      const values = Array.isArray(leaf.value) ? leaf.value : [leaf.value];
      for (const cite of cites) {
        const file = path.join(MONOREPO_ROOT, 'sas-app', cite[1]);
        expect({ file, exists: fs.existsSync(file) }).toEqual({ file, exists: true });
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        const from = Number(cite[2]);
        const to = cite[3] ? Number(cite[3]) : from;
        const text = lines.slice(from - 1, to).join('\n');
        for (const v of values) {
          expect({ leafPath, cite: cite[0], holds: text.includes(String(v)) }).toEqual({ leafPath, cite: cite[0], holds: true });
        }
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(5);
  });
});

describe('validateThresholdsDocument (the guard)', () => {
  const leaf = { value: 1, basis: 'provisional', provenance: 'provisional, uncalibrated' };

  it('refuses a number outside a leaf', () => {
    const v = validateThresholdsDocument({ version: THRESHOLDS_VERSION, about: 'x', a: { b: 3 } });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors.join(' ')).toMatch(/a\.b: a number outside/);
  });

  it('refuses a leaf without provenance, with an unknown basis, or with extra keys', () => {
    const v = validateThresholdsDocument({
      version: THRESHOLDS_VERSION,
      about: 'x',
      a: { value: 1, basis: 'provisional', provenance: ' ' },
      b: { value: 1, basis: 'guess', provenance: 'p' },
      c: { ...leaf, note: 'n' },
    });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      const all = v.errors.join(' | ');
      expect(all).toMatch(/a: provenance is missing/);
      expect(all).toMatch(/b: basis must be one of/);
      expect(all).toMatch(/c: unexpected leaf keys note/);
    }
  });

  it('refuses a wrong version, a missing about, an empty group and a non-finite value', () => {
    const v = validateThresholdsDocument({ version: 'thresholds-v2', g: {}, n: { ...leaf, value: Number.NaN } });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      const all = v.errors.join(' | ');
      expect(all).toMatch(/version must be/);
      expect(all).toMatch(/about/);
      expect(all).toMatch(/g: an empty group/);
      expect(all).toMatch(/n: value is not finite JSON/);
    }
  });

  it('thresholdsFromDocument throws on an invalid document', () => {
    expect(() => thresholdsFromDocument({ version: THRESHOLDS_VERSION })).toThrow(/invalid thresholds-v1.json/);
  });
});

describe('lookups', () => {
  const t = (): ReturnType<typeof loadThresholdsFile> => loadThresholdsFile(REAL_FILE);

  it('resolveThresholdRef: a leaf by dotted path; refuses another version or a missing leaf', () => {
    expect(resolveThresholdRef(t(), 'thresholds-v1:clipping.max_pre_trim_peak_db')).toMatchObject({ ok: true, value: -0.1 });
    expect(resolveThresholdRef(t(), 'thresholds-v1:silence.max_peak_db')).toMatchObject({ ok: true, value: -90 });
    expect(resolveThresholdRef(t(), 'thresholds-v2:silence.max_peak_db')).toMatchObject({ ok: false });
    expect(resolveThresholdRef(t(), 'thresholds-v1:silence.nope')).toMatchObject({ ok: false });
    expect(resolveThresholdRef(t(), 'thresholds-v1:silence')).toMatchObject({ ok: false });
  });

  it('toleranceFor: tempo-1 bpm with its detector multiples; none where the file defines none', () => {
    expect(toleranceFor(t(), 'tempo-1', 'bpm')).toEqual({ abs: 1.5, multiples: [1, 2, 0.5], path: 'tolerances.tempo-1.bpm.abs' });
    expect(toleranceFor(t(), 'lufs-1', 'integratedLufs')).toEqual({ abs: 1, path: 'tolerances.lufs-1.integratedLufs.abs' });
    expect(toleranceFor(t(), 'structural-1', 'bpm')).toBeNull();
  });

  it('minConfidenceFor / numericThreshold', () => {
    expect(minConfidenceFor(t(), 'key-1')).toEqual({ value: 0.4, path: 'confidence.key-1.min' });
    expect(minConfidenceFor(t(), 'tempo-1')).toBeNull();
    expect(numericThreshold(t(), 'silence.max_peak_db')).toBe(-90);
    expect(numericThreshold(t(), 'tolerances.tempo-1.bpm.multiples')).toBeNull();
  });
});

describe('where the file is read from', () => {
  it('SAS_MIR_THRESHOLDS_PATH wins over the bundled locations', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's389-thresholds-'));
    const file = path.join(dir, 'thresholds-v1.json');
    const doc = realDoc();
    (doc.silence as Record<string, { value: number }>).max_peak_db.value = -80;
    fs.writeFileSync(file, JSON.stringify(doc));
    try {
      process.env.SAS_MIR_THRESHOLDS_PATH = file;
      expect(thresholdsFileCandidates()[0]).toBe(file);
      expect(numericThreshold(getThresholds(), 'silence.max_peak_db')).toBe(-80);
      // cached until reset
      fs.writeFileSync(file, JSON.stringify(realDoc()));
      expect(numericThreshold(getThresholds(), 'silence.max_peak_db')).toBe(-80);
      _resetThresholdsCacheForTesting();
      expect(numericThreshold(getThresholds(), 'silence.max_peak_db')).toBe(-90);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a packaged app reads <resourcesPath>/mir/ (package.json ships resources/mir/ there)', () => {
    const proc = process as NodeJS.Process & { resourcesPath?: string };
    const before = proc.resourcesPath;
    proc.resourcesPath = '/Applications/S.app/Contents/Resources';
    try {
      expect(thresholdsFileCandidates().map((f) => f.replace(/\\/g, '/'))).toContain('/Applications/S.app/Contents/Resources/mir/thresholds-v1.json');
    } finally {
      proc.resourcesPath = before;
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(SAS_APP_ROOT, 'package.json'), 'utf8')) as {
      build: { extraResources: Array<{ from: string; to: string; filter: string[] }> };
    };
    expect(pkg.build.extraResources).toContainEqual({ from: 'resources/mir/', to: 'mir/', filter: ['*.json'] });
  });

  it('a missing file is an error that names where it looked', () => {
    expect(() => loadThresholdsFile('/nonexistent/thresholds-v1.json')).toThrow(/not found/);
  });
});
