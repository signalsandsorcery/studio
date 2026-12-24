import { createHash } from 'node:crypto';

/** A song for the player (.sasplay): its manifest and its files, a ZIP without compression. */
export interface Manifest {
  requiredFeatures: string[];
  assets: Record<string, { path: string; frames: number; sha256: string; provenance?: object }>;
  song: { scenes: Record<string, { displayName: string; asset: string }>; arrangement: { scene: string }[] };
}

export function readSong(bytes: Buffer): { manifest: Manifest; files: Map<string, Buffer> } {
  const files = new Map<string, Buffer>();
  for (let at = 0; bytes.readUInt32LE(at) === 0x04034b50;) {
    const [size, name] = [bytes.readUInt32LE(at + 18), bytes.readUInt16LE(at + 26)];
    files.set(bytes.subarray(at + 30, at + 30 + name).toString(), bytes.subarray(at + 30 + name, at + 30 + name + size));
    at += 30 + name + size;
  }
  return { files, manifest: JSON.parse(files.get('manifest.json')!.toString()) as Manifest };
}

/** The files that are not what the manifest says of them: none, in a whole song. */
export const spoiled = ({ manifest, files }: ReturnType<typeof readSong>): string[] =>
  Object.values(manifest.assets).filter(({ path, sha256 }) => createHash('sha256').update(files.get(path) ?? '').digest('hex') !== sha256).map(({ path }) => path);
