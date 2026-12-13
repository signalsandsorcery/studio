/** Current Rust capture format validator, not a generic audio decoder. */
export interface FinalizedCaptureWav {
  container: 'RIFF' | 'RF64';
  encoding: 'pcm16' | 'pcm24' | 'float32';
  sampleRate: number;
  channels: number;
  frames: number;
  dataBytes: number;
  durationMs: number;
}
export class CaptureWavError extends Error {}
function reject(why: string): never { throw new CaptureWavError(why); }

/** Caller reads header and optional final pad byte from one verified, stable, nofollow descriptor.
 * File identity, ownership, link count, stable stat and scratch confinement belong to the store.
 * Never infer takeToken, chunkIndex, project identity or host/sample timing from these bytes.
 */
export function validateFinalizedCaptureWav(header: Buffer, fileBytes: bigint, padByte?: number): FinalizedCaptureWav {
  if (header.length < 80 || fileBytes < 80n || fileBytes > BigInt(Number.MAX_SAFE_INTEGER)) reject('Unsafe or incomplete capture file size.');
  const container = header.toString('latin1', 0, 4);
  if ((container !== 'RIFF' && container !== 'RF64') || header.toString('latin1', 8, 12) !== 'WAVE') reject('Not a supported capture WAV.');
  const chunk = header.toString('latin1', 12, 16);
  if (header.readUInt32LE(16) !== 28 || chunk !== (container === 'RF64' ? 'ds64' : 'JUNK')) reject('Invalid capture size reservation.');
  if (header.toString('latin1', 48, 52) !== 'fmt ' || header.readUInt32LE(52) !== 16 || header.toString('latin1', 72, 76) !== 'data') reject('Unsupported capture chunk layout.');
  const format = header.readUInt16LE(56);
  const channels = header.readUInt16LE(58);
  const sampleRate = header.readUInt32LE(60);
  const byteRate = header.readUInt32LE(64);
  const align = header.readUInt16LE(68);
  const bits = header.readUInt16LE(70);
  if ((channels !== 1 && channels !== 2) || sampleRate === 0 || align !== channels * (bits / 8) || byteRate !== sampleRate * align) reject('Invalid actual capture format.');
  const encoding = format === 1 && bits === 16 ? 'pcm16' : format === 1 && bits === 24 ? 'pcm24' : format === 3 && bits === 32 ? 'float32' : reject('Unsupported capture encoding.');
  const data32 = header.readUInt32LE(76);
  const riff32 = header.readUInt32LE(4);
  let dataBytes: bigint;
  if (container === 'RF64') {
    if (riff32 !== 0xffffffff || data32 !== 0xffffffff || header.readUInt32LE(44) !== 0) reject('Invalid RF64 sentinels/table.');
    dataBytes = header.readBigUInt64LE(28);
    if (header.readBigUInt64LE(20) !== fileBytes - 8n || header.readBigUInt64LE(36) !== dataBytes / BigInt(align)) reject('RF64 counts disagree.');
  } else {
    dataBytes = BigInt(data32);
    if (BigInt(riff32) !== fileBytes - 8n) reject('RIFF length disagrees with file.');
  }
  if (dataBytes % BigInt(align) !== 0n) reject('Capture payload is not frame aligned.');
  const pad = dataBytes & 1n;
  if (80n + dataBytes + pad !== fileBytes || (pad === 1n && padByte !== 0)) reject('Truncated, unfinalized or incorrectly padded capture.');
  const frames = Number(dataBytes / BigInt(align));
  return { container, encoding, sampleRate, channels, frames, dataBytes: Number(dataBytes), durationMs: frames * 1000 / sampleRate };
}
