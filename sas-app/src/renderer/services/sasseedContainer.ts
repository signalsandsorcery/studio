// Pure-TS .sasseed container builder & forward-compat reader validator (<50 KB budget).
// Zero external npm dependencies; emits uncompressed STORE ZIP (magic 504b0304).
import {
  type ExpressionAxes,
  type OccupancyWindow,
  validateExpressionAxes,
  validateOccupancyWindows,
} from './browserExpressionAxes';

export const SASSEED_MAX_BYTES = 50 * 1024; // 51200 bytes
export const SASSEED_PPQ = 960;

export const KNOWN_SASSEED_EXTENSIONS = new Set([
  'runepact.rational_ticks.v1',
  'runepact.drum_pattern.v1',
  'runepact.expression_axes.v1',
]);

export interface SasseedManifest {
  readonly schemaVersion: number;
  readonly format: 'sasseed';
  readonly projectId: string;
  readonly projectName: string;
  readonly ppq: number;
  readonly extensionsUsed: readonly string[];
  readonly extensionsRequired: readonly string[];
  readonly createdAt: string;
}

export interface SasseedBuildInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly bpm: number;
  readonly beatsPerBar?: number;
  readonly drumPattern?: readonly number[];
  readonly expressionAxes?: ExpressionAxes;
  readonly occupancyWindows?: readonly OccupancyWindow[];
  readonly extensionsUsed?: readonly string[];
  readonly extensionsRequired?: readonly string[];
}

export interface SasseedVerifyResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly byteLen: number;
  readonly skippedOptionalExtensions: readonly string[];
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeU16(view: DataView, offset: number, val: number): void {
  view.setUint16(offset, val & 0xffff, true);
}

function writeU32(view: DataView, offset: number, val: number): void {
  view.setUint32(offset, val >>> 0, true);
}

function buildStoreZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const data = entry.data;
    const sum = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    writeU32(lv, 0, 0x04034b50);
    writeU16(lv, 4, 20);
    writeU16(lv, 8, 0);
    writeU32(lv, 14, sum);
    writeU32(lv, 18, data.length);
    writeU32(lv, 22, data.length);
    writeU16(lv, 26, nameBytes.length);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    writeU32(cv, 0, 0x02014b50);
    writeU16(cv, 4, 20);
    writeU16(cv, 6, 20);
    writeU16(cv, 10, 0);
    writeU32(cv, 16, sum);
    writeU32(cv, 20, data.length);
    writeU32(cv, 24, data.length);
    writeU16(cv, 28, nameBytes.length);
    writeU32(cv, 42, offset);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  writeU32(ev, 0, 0x06054b50);
  writeU16(ev, 8, entries.length);
  writeU16(ev, 10, entries.length);
  writeU32(ev, 12, centralSize);
  writeU32(ev, 16, offset);

  const out = new Uint8Array(offset + centralSize + eocd.length);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

export function verifySasseedReader(
  manifest: SasseedManifest,
  byteLen: number,
): SasseedVerifyResult {
  if (byteLen <= 0 || byteLen > SASSEED_MAX_BYTES) {
    return {
      ok: false,
      code: 'SASSEED_BUDGET_EXCEEDED',
      byteLen,
      skippedOptionalExtensions: [],
    };
  }
  if (manifest.format !== 'sasseed' || manifest.schemaVersion < 1) {
    return {
      ok: false,
      code: 'INVALID_SASSEED_MANIFEST',
      byteLen,
      skippedOptionalExtensions: [],
    };
  }
  if (manifest.ppq !== SASSEED_PPQ) {
    return {
      ok: false,
      code: 'INVALID_SASSEED_PPQ',
      byteLen,
      skippedOptionalExtensions: [],
    };
  }
  for (const ext of manifest.extensionsRequired ?? []) {
    if (!KNOWN_SASSEED_EXTENSIONS.has(ext)) {
      return {
        ok: false,
        code: `UNSUPPORTED_REQUIRED_EXTENSION:${ext}`,
        byteLen,
        skippedOptionalExtensions: [],
      };
    }
  }
  const skippedOptionalExtensions = (manifest.extensionsUsed ?? []).filter(
    (ext) => !KNOWN_SASSEED_EXTENSIONS.has(ext),
  );
  return {
    ok: true,
    code: null,
    byteLen,
    skippedOptionalExtensions,
  };
}

export function buildSasseedContainer(input: SasseedBuildInput): {
  fileName: string;
  bytes: Uint8Array;
  manifest: SasseedManifest;
  verify: SasseedVerifyResult;
  magicHex: string;
} {
  const axes: ExpressionAxes = input.expressionAxes ?? { energy: 0.65, density: 0.5, tension: 0.35 };
  const windows: readonly OccupancyWindow[] = input.occupancyWindows ?? [
    { startTick: 0, endTick: 960, voiceId: 'drums.kick', energy: 0.8 },
    { startTick: 960, endTick: 1920, voiceId: 'drums.snare', energy: 0.6 },
  ];
  const axesCheck = validateExpressionAxes(axes);
  if (!axesCheck.ok) {
    throw new Error(`${axesCheck.code}: ${axesCheck.detail ?? ''}`);
  }
  const winCheck = validateOccupancyWindows(windows);
  if (!winCheck.ok) {
    throw new Error(`${winCheck.code}: ${winCheck.detail ?? ''}`);
  }

  const manifest: SasseedManifest = {
    schemaVersion: 1,
    format: 'sasseed',
    projectId: input.projectId,
    projectName: input.projectName,
    ppq: SASSEED_PPQ,
    extensionsUsed: input.extensionsUsed ?? [
      'runepact.rational_ticks.v1',
      'runepact.drum_pattern.v1',
      'runepact.expression_axes.v1',
    ],
    extensionsRequired: input.extensionsRequired ?? ['runepact.rational_ticks.v1'],
    createdAt: new Date().toISOString(),
  };
  const seed = {
    id: input.projectId,
    name: input.projectName,
    bpm: input.bpm,
    beatsPerBar: input.beatsPerBar ?? 4,
    drumPattern: [...(input.drumPattern ?? [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])],
    expressionAxes: axes,
    occupancyWindows: windows,
  };

  const enc = new TextEncoder();
  const bytes = buildStoreZip([
    { name: 'manifest.json', data: enc.encode(JSON.stringify(manifest)) },
    { name: 'seed.json', data: enc.encode(JSON.stringify(seed)) },
  ]);
  const verify = verifySasseedReader(manifest, bytes.length);
  const magicHex = Array.from(bytes.subarray(0, 4))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const safeName = (input.projectName || 'studio-seed').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48);
  return {
    fileName: `${safeName || 'studio-seed'}.sasseed`,
    bytes,
    manifest,
    verify,
    magicHex,
  };
}
