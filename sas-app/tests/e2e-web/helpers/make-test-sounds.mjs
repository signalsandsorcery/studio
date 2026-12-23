/**
 * Writes a small stock library of made-up sounds, laid out as the real one: 24 kinds of drum hits, two flutes and two keys.
 * The page tests need sounds to play; the real packs are not part of the repository.
 *
 *   node tests/e2e-web/helpers/make-test-sounds.mjs dist/browser/sampler
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RATE = 44_100;
const KINDS = [
  'kick', 'snare-standard', 'snare-rim', 'snare-brush', 'clap', 'snap', 'hat-closed', 'hat-open', 'hat-pedal', 'ride', 'crash',
  'splash', 'tom-low', 'tom-mid', 'tom-high', 'cowbell', 'tambourine', 'shaker', 'conga', 'bongo', 'clave', 'triangle', '808', 'perc',
];

/** A 16-bit stereo WAV of `seconds`: a tone and some noise that die away. */
function wav(hz, seconds, decay, noise, seed) {
  const frames = Math.round(RATE * seconds);
  const out = Buffer.alloc(44 + frames * 4);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + frames * 4, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(2, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(RATE * 4, 28);
  out.writeUInt16LE(4, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(frames * 4, 40);
  let random = seed;
  for (let i = 0; i < frames; i++) {
    random = (Math.imul(random, 1_103_515_245) + 12_345) >>> 0;
    const tone = Math.sin((2 * Math.PI * hz * i) / RATE) * (1 - noise);
    const hiss = (random / 2 ** 31 - 1) * noise;
    // The last 5 ms go to zero, so that no sound ends in a click.
    const end = Math.min(1, (frames - i) / (RATE * 0.005));
    const value = Math.round((tone + hiss) * Math.exp((-decay * i) / RATE) * end * 0.6 * 32_767);
    out.writeInt16LE(value, 44 + i * 4);
    out.writeInt16LE(value, 46 + i * 4);
  }
  return out;
}

/** One pack: its sounds one after the other in one file, and where each lies. */
function pack(packId, category, key, sounds) {
  let offsetBytes = 0;
  const places = {};
  for (const { id, bytes, ...rest } of sounds) {
    places[id] = { offsetBytes, lengthBytes: bytes.length, ...rest };
    offsetBytes += bytes.length;
  }
  const bytes = Buffer.concat(sounds.map((sound) => sound.bytes));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, manifest: { packId, category, format: 'wav', byteSize: bytes.length, sha256, baseUrl: '/studio/sampler/', [key]: places } };
}

const drums = KINDS.flatMap((label, kind) => [1, 2].map((nth) => {
  const low = /kick|808|tom|conga|bongo/.test(label);
  const bytes = wav(low ? 50 + kind * 6 : 200 + kind * 90, low ? 0.4 : 0.2, low ? 12 : 30, low ? 0.05 : 0.6, kind * 2 + nth);
  return { id: `${label}-${nth}`, label, bytes };
}));
const instrument = (packId, label) => pack(packId, 'instruments', 'notes', [48, 60, 72].map((rootMidi) => (
  { id: String(rootMidi), label, rootMidi, bytes: wav(440 * 2 ** ((rootMidi - 69) / 12), 2, label === 'keys' ? 2 : 0.3, 0.01, rootMidi) })));

const [folder] = process.argv.slice(2);
if (!folder) throw new Error('Say where: node make-test-sounds.mjs <folder>');
mkdirSync(folder, { recursive: true });
const packs = [
  pack('test-drums', 'drums', 'slices', drums),
  instrument('studio-winds-1', 'flute'), instrument('studio-winds-2', 'flute'), instrument('studio-keys-1', 'keys'), instrument('studio-keys-2', 'keys'),
];
for (const { manifest, bytes } of packs) writeFileSync(join(folder, `${manifest.packId}.wav`), bytes);
writeFileSync(join(folder, 'packs.json'), JSON.stringify(packs.map(({ manifest }) => manifest)));
