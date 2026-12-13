/**
 * S-009 — WAVE_FORMAT_EXTENSIBLE (tag 0xFFFE, 40-byte fmt, JUNK chunk first):
 * 124 of Steve's 135 Splice/Ableton bounces use it. The decoder must resolve
 * the SubFormat, and a re-emitted file must never carry 0xFFFE with a 16-byte
 * fmt (some readers read that as zero frames).
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { makeWavBuffer } from './wav-fixture';
import { parseWavHeader, decodeSamples, chopWavRange, buildWavBuffer } from '../wav-loop-trim';

function toExtensible(pcm: Buffer, subTag = 1): Buffer {
  const ch = pcm.readUInt16LE(22);
  const sr = pcm.readUInt32LE(24);
  const bits = pcm.readUInt16LE(34);
  const data = pcm.subarray(44);
  const junk = Buffer.alloc(36);
  junk.write('JUNK', 0);
  junk.writeUInt32LE(28, 4);
  const fmt = Buffer.alloc(48);
  fmt.write('fmt ', 0);
  fmt.writeUInt32LE(40, 4);
  fmt.writeUInt16LE(0xfffe, 8);
  fmt.writeUInt16LE(ch, 10);
  fmt.writeUInt32LE(sr, 12);
  fmt.writeUInt32LE(sr * ch * (bits / 8), 16);
  fmt.writeUInt16LE(ch * (bits / 8), 20);
  fmt.writeUInt16LE(bits, 22);
  fmt.writeUInt16LE(22, 24);
  fmt.writeUInt16LE(bits, 26);
  fmt.writeUInt32LE(3, 28);
  fmt.writeUInt16LE(subTag, 32);
  Buffer.from([0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71]).copy(fmt, 34);
  const hdr = Buffer.alloc(8);
  hdr.write('data', 0);
  hdr.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE'), junk, fmt, hdr, data]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0);
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

describe('WAVE_FORMAT_EXTENSIBLE', () => {
  const pcm = makeWavBuffer({ sampleRate: 44100, channels: 2, bits: 24, segments: [{ durationSec: 0.1, amp: 0.5 }] });
  const ext = toExtensible(pcm);

  it('parseWavHeader resolves the SubFormat tag and walks past the JUNK chunk', () => {
    const fmt = parseWavHeader(ext);
    expect(fmt.audioFormat).toBe(1);
    expect(fmt.bitsPerSample).toBe(24);
    expect(fmt.dataStart).toBe(ext.length - (pcm.length - 44));
  });

  it('decodes the same samples as the plain-PCM twin', () => {
    const a = parseWavHeader(pcm);
    const b = parseWavHeader(ext);
    const sa = decodeSamples(pcm.subarray(a.dataStart, a.dataStart + a.dataSize), a);
    const sb = decodeSamples(ext.subarray(b.dataStart, b.dataStart + b.dataSize), b);
    expect(Array.from(sb)).toEqual(Array.from(sa));
  });

  it('chopWavRange re-emits a readable PCM (tag 1) file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-ext-'));
    const src = path.join(dir, 'ext.wav');
    const out = path.join(dir, 'out.wav');
    fs.writeFileSync(src, ext);
    await chopWavRange(src, out, 0, 0.05);
    const o = fs.readFileSync(out);
    expect(o.readUInt16LE(20)).toBe(1);
    expect(o.readUInt16LE(34)).toBe(24);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to emit an unreadable header', () => {
    const fmt = { ...parseWavHeader(pcm), audioFormat: 0xfffe };
    expect(() => buildWavBuffer(fmt, Buffer.alloc(6))).toThrow(/audioFormat/);
  });
});
