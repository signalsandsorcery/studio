import * as fs from 'fs';

/** How long the archive's bytes have after the packer said it was done. */
const LIMIT_MS = 10_000;

interface Node {
  files?: Record<string, Node>;
  size?: number;
  offset?: string;
  unpacked?: boolean;
}

/** The size the header promises: the header and every packed file after it. `null`: the header is not whole yet. */
function promised(archive: string): number | null {
  const bytes = fs.readFileSync(archive);
  if (bytes.length < 16) return null;
  const body = 8 + bytes.readUInt32LE(4);
  if (bytes.length < body) return null;
  const root = JSON.parse(bytes.toString('utf8', 16, 16 + bytes.readUInt32LE(12))) as Node;
  let end = 0;
  (function walk(n: Node): void {
    for (const child of Object.values(n.files ?? {})) {
      if (child.files) walk(child);
      else if (!child.unpacked && child.offset !== undefined) end = Math.max(end, Number(child.offset) + (child.size ?? 0));
    }
  })(root);
  return body + end;
}

/**
 * Waits until an archive is whole on disk. `createPackage` of @electron/asar resolves when it has handed its last bytes
 * to the write stream, not when they are written, so a test that reads the archive at once finds nothing where the last
 * files belong. Which of the two is first depends on how busy the machine is.
 */
export async function wholeAsar(archive: string): Promise<void> {
  const until = Date.now() + LIMIT_MS;
  for (;;) {
    const want = promised(archive);
    if (want !== null && fs.statSync(archive).size >= want) return;
    if (Date.now() > until) throw new Error(`The archive is not whole after ${LIMIT_MS} ms: ${archive}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
