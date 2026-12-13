/**
 * S-502 (L5 slice S7; S-486 D12, ADR 0008 amendment, App obligation 8): the client batch ids of the core's arrangement
 * document steps.
 *
 *   - An own step's id is `<launch nonce>:<counter>`. The nonce is minted once per process launch from the OS's
 *     entropy (`crypto.randomBytes`, 104 bits, of which the 20 base32 characters keep 100: at least the 96 the
 *     obligation asks for) and is NEVER persisted, so a relaunch can never reuse the last session's ids.
 *   - A remote chunk's id names the cloud batch and the op range it carries: `remote:<cloud batch id>:<first>-<last>`
 *     (0-based input op indexes, inclusive). It stays the same if the chunk size changes between versions, and a
 *     different range is a different id. A cloud batch id that does not fit the grammar or the 64 bytes is hashed
 *     (SHA-256, base32, 26 characters).
 *   - The grammar is the core's: 1-64 bytes of `[A-Za-z0-9._:-]` (anything else is `-32602 /batchId`).
 *
 * Pure apart from the nonce's entropy (injectable for tests). Never imported on a legacy project's path.
 */
import { createHash, randomBytes } from 'crypto';

/** The core's `batchId` grammar (D12, ADR 0006 D26's `group` grammar). */
export const BATCH_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
export const BATCH_ID_MAX_BYTES = 64;
/** The nonce's length in base32 characters (5 bits each: 100 bits, at least the obligation's 96). */
export const BATCH_NONCE_CHARS = 20;
/** The hashed cloud batch id's length in base32 characters (130 bits of SHA-256). */
const HASHED_CLOUD_ID_CHARS = 26;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32 (lower case, unpadded). */
export function base32(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function isBatchId(v: unknown): v is string {
  return typeof v === 'string' && BATCH_ID_PATTERN.test(v) && Buffer.byteLength(v, 'utf8') <= BATCH_ID_MAX_BYTES;
}

/** A fresh launch nonce: 20 base32 characters of the OS's entropy. */
export function mintLaunchNonce(entropy: (n: number) => Uint8Array = randomBytes): string {
  const nonce = base32(entropy(13)).slice(0, BATCH_NONCE_CHARS);
  if (nonce.length !== BATCH_NONCE_CHARS) throw new Error('mintLaunchNonce: the entropy source returned too few bytes');
  return nonce;
}

/**
 * The id of a remote chunk: `remote:<cloud batch id>:<firstOp>-<lastOp>`; a cloud id that cannot be carried as it is
 * (outside the grammar, or too long once the range is added) is hashed first.
 */
export function remoteChunkBatchId(cloudBatchId: string, firstOp: number, lastOp: number): string {
  if (!Number.isSafeInteger(firstOp) || !Number.isSafeInteger(lastOp) || firstOp < 0 || lastOp < firstOp) {
    throw new RangeError(`remoteChunkBatchId: bad op range ${firstOp}-${lastOp}`);
  }
  // r2 (N5): every batch with an empty id would share chunk ids (the next one BATCH_ID_REUSED).
  if (cloudBatchId.length === 0) throw new RangeError('remoteChunkBatchId: the cloud batch id is empty');
  const range = `${firstOp}-${lastOp}`;
  const plain = `remote:${cloudBatchId}:${range}`;
  if (isBatchId(plain)) return plain;
  const hashed = base32(createHash('sha256').update(cloudBatchId, 'utf8').digest()).slice(0, HASHED_CLOUD_ID_CHARS);
  return `remote:${hashed}:${range}`;
}

/** One launch's ids: `<nonce>:<counter>`, the counter from 1. */
export class BatchIdMinter {
  private counter = 0;
  readonly nonce: string;

  constructor(nonce: string = mintLaunchNonce()) {
    if (!/^[a-z2-7]{20}$/.test(nonce)) throw new Error('BatchIdMinter: the nonce must be 20 base32 characters');
    this.nonce = nonce;
  }

  /** The next own step's id. */
  next(): string {
    this.counter += 1;
    return `${this.nonce}:${this.counter}`;
  }
}

let launchMinter: BatchIdMinter | null = null;

/** This process launch's minter (created on first use, never persisted). */
export function launchBatchIdMinter(): BatchIdMinter {
  if (!launchMinter) launchMinter = new BatchIdMinter();
  return launchMinter;
}

/** Test seam. */
export function _setLaunchBatchIdMinterForTests(next: BatchIdMinter | null): void {
  launchMinter = next;
}

/**
 * r2 (N2, doc 12 §8.4): the four `arrangement.*` D12 methods take `batchId` + `firstBaseSeq` but REFUSE
 * `firstBaseEpoch` (`-32602`); the arrangement client never sends a request that carries one.
 */
export function epochOnArrangementStep(params: object): boolean {
  return Object.prototype.hasOwnProperty.call(params, 'firstBaseEpoch');
}
