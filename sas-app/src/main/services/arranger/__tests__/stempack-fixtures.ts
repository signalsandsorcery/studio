/**
 * S-877 test helpers (not a suite): float WAVs whose stems sum to their mix, the stempack/0 JSON Schema (a copy of
 * sas-lab `stempack/schema/stempack-0.schema.json` at stempack 041ac55, sha256 afb8e275...), and the reference
 * validator when it is built on this machine.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Ajv2020 from 'ajv/dist/2020';

/** A 32-bit float WAV of interleaved samples. */
export function writeFloatWavSync(file: string, interleaved: Float32Array, channels: number, sampleRate: number): void {
  const data = Buffer.from(interleaved.buffer, interleaved.byteOffset, interleaved.byteLength);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(3, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * channels * 4, 28);
  head.writeUInt16LE(channels * 4, 32);
  head.writeUInt16LE(32, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([head, data]));
}

/** Stem `index`'s deterministic test signal (stereo, distinct per stem), at frame `f`. */
export function stemSignal(index: number, f: number, c: number, amp = 0.2): number {
  const w = (2 * Math.PI * (110 * (index + 1) + 7 * c)) / 48000;
  return amp * Math.sin(w * f + index) * (c === 0 ? 1 : 0.8);
}

/** Write N stereo stems and their exact float sum as the mix; returns the paths. */
export function writeStemsAndMix(dir: string, labels: string[], frames: number, sampleRate = 48000, amp = 0.2): { mix: string; stems: string[] } {
  const mixBuf = new Float32Array(frames * 2);
  const stems = labels.map((label, i) => {
    const buf = new Float32Array(frames * 2);
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < 2; c++) {
        const v = stemSignal(i, f, c, amp);
        buf[f * 2 + c] = v;
        mixBuf[f * 2 + c] += v;
      }
    }
    const p = path.join(dir, `${label}.wav`);
    writeFloatWavSync(p, buf, 2, sampleRate);
    return p;
  });
  const mix = path.join(dir, 'mix.wav');
  writeFloatWavSync(mix, mixBuf, 2, sampleRate);
  return { mix, stems };
}

let validator: ReturnType<Ajv2020['compile']> | null = null;
/** The stempack/0 JSON Schema, compiled strict (as the format repo's check_schema.mjs does). */
export function stempackSchemaValidator(): ReturnType<Ajv2020['compile']> {
  if (!validator) {
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'stempack-0.schema.json'), 'utf8'));
    validator = new Ajv2020({ allErrors: true, strict: true }).compile(schema);
  }
  return validator;
}

/** The format's source repo on this machine, when there is one (the copied schema is compared with it). */
export const STEMPACK_REPO = path.join(os.homedir(), 'sas-lab', 'stempack');

/** The reference `stempack` CLI, when built (release or debug), else null: its checks are skipped cleanly. */
export function stempackCli(): string | null {
  for (const p of ['target/release/stempack', 'target/debug/stempack']) {
    const f = path.join(STEMPACK_REPO, p);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/** `stempack validate <dir> --strict`: exit status and output. */
export function runStempackValidate(cli: string, dir: string): { ok: boolean; out: string } {
  try {
    const out = execFileSync(cli, ['validate', dir, '--strict'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, out };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}
