/**
 * The files in a ZIP the musician picked. A phone hands over files and no folders, and a sample pack comes as a ZIP.
 * Only the list is read at first; a file is unpacked when its bytes are asked for, so a large pack does not fill the memory.
 */
import { extractAudioExtension } from '../../shared/utils/audio-extensions';

/** As much of a `File` as an import needs. */
export type PickedFile = Pick<File, 'name' | 'size' | 'arrayBuffer'>;
export type ZippedFile = PickedFile & { path: string };

const TAIL = 22 + 0xffff;
const AGAIN = 'Unpack it with the Files app, then choose the sounds themselves.';

export const isZip = (file: { name: string }): boolean => extractAudioExtension(file.name) === '.zip';
const viewOf = async (blob: Blob): Promise<DataView> => new DataView(await blob.arrayBuffer());

export async function filesInZip(zip: Blob & { name: string }): Promise<ZippedFile[]> {
  const unreadable = (): Error => Error(`${zip.name} could not be read as a ZIP. ${AGAIN}`);
  const start = Math.max(0, zip.size - TAIL);
  const tail = await viewOf(zip.slice(start));
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw unreadable();
  const count = tail.getUint16(end + 10, true);
  const [size, from] = [tail.getUint32(end + 12, true), tail.getUint32(end + 16, true)];
  // Zip64: the numbers stand elsewhere.
  if (count === 0xffff || from === 0xffffffff || from + size > zip.size) throw unreadable();
  const list = await viewOf(zip.slice(from, from + size));
  const files: ZippedFile[] = [];
  for (let at = 0, n = 0; n < count; n++) {
    if (at + 46 > list.byteLength || list.getUint32(at, true) !== 0x02014b50) throw unreadable();
    const [flags, method] = [list.getUint16(at + 8, true), list.getUint16(at + 10, true)];
    const [packed, whole] = [list.getUint32(at + 20, true), list.getUint32(at + 24, true)];
    const nameLength = list.getUint16(at + 28, true);
    const local = list.getUint32(at + 42, true);
    if (at + 46 + nameLength > list.byteLength) throw unreadable();
    const path = new TextDecoder().decode(new Uint8Array(list.buffer, at + 46, nameLength)).replace(/\\/g, '/');
    at += 46 + nameLength + list.getUint16(at + 30, true) + list.getUint16(at + 32, true);
    if (path.endsWith('/') || path.split('/').some(part => /^[._]/.test(part))) continue;
    if (flags & 1) throw Error(`${zip.name} has a password. ${AGAIN}`);
    const name = path.slice(path.lastIndexOf('/') + 1);
    files.push({ path, name, size: whole, arrayBuffer: () => unpack(zip, { name, method, packed, whole, local }) });
  }
  return files;
}

async function unpack(zip: Blob, one: { name: string; method: number; packed: number; whole: number; local: number }): Promise<ArrayBuffer> {
  const damaged = (): Error => Error(`${one.name} is damaged in the ZIP.`);
  const head = await viewOf(zip.slice(one.local, one.local + 30));
  if (head.byteLength < 30 || head.getUint32(0, true) !== 0x04034b50) throw damaged();
  const from = one.local + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  const body = zip.slice(from, from + one.packed);
  if (one.method === 0 && body.size === one.whole) return body.arrayBuffer();
  if (one.method !== 8) throw damaged();
  // Never more than the list says, whatever the packed bytes unfold to.
  const out = new Uint8Array(one.whole);
  let at = 0;
  const reader = body.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  for (;;) {
    const { done, value } = await reader.read().catch(() => { throw damaged(); });
    if (done) break;
    if (at + value.length > out.length) { void reader.cancel().catch(() => undefined); throw damaged(); }
    out.set(value, at);
    at += value.length;
  }
  if (at !== out.length) throw damaged();
  return out.buffer;
}
