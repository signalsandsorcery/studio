/**
 * Bundle integrity for `.sasproj` archives.
 *
 * Export stamps an md5 per bundled file into `manifest.checksums` (keyed by
 * archive-relative path). Import — and the standalone verify-backup tool —
 * recompute those md5s and compare, so a `.sasproj` damaged in storage or
 * transit (e.g. a truncated Google Drive sync) is caught instead of silently
 * importing corrupt data.
 *
 * Trust model: `project-data.json` is the anchor — a mismatch there is FATAL
 * (the whole project structure is untrustworthy). A corrupt or missing ASSET
 * (sample / audio file) degrades to a warning; the import proceeds without it,
 * mirroring the existing missing-asset tolerance.
 *
 * `manifest.json` itself is deliberately NOT in the map (it carries the map —
 * it can't checksum itself).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';

/** The archive path treated as the structural trust anchor. */
export const TRUST_ANCHOR_PATH = 'project-data.json';

export interface ChecksumVerifyResult {
  /** Non-null when a fatal (anchor) mismatch was found — import must abort. */
  fatalError: string | null;
  /** Non-fatal asset corruption / absence messages to surface to the user. */
  warnings: string[];
  /** Archive-relative paths whose verified bytes are missing or damaged. */
  skippedAssetPaths: string[];
}

/** md5 of a UTF-8 string (used for the in-memory project-data.json blob). */
export function md5OfString(value: string): string {
  return crypto.createHash('md5').update(value, 'utf8').digest('hex');
}

/**
 * Streaming md5 of a file's bytes. Lives here (crypto + fs only, no heavy
 * deps) so export/import can hash bundled files without dragging in
 * sample-ingestion-service's electron-store chain — and so both sides hash
 * with the identical function.
 */
export function md5OfFile(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk: string | Buffer) => {
      hash.update(chunk);
    });
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/**
 * Verify a manifest `checksums` map against the actual extracted files.
 *
 * `readMd5(archivePath)` returns the md5 of the extracted file, or `null` if
 * the file is missing. Kept as an injected function (no fs/zip I/O here) so the
 * logic is pure and unit-testable, and so both the import path (reads from a
 * temp dir) and the verify-backup tool (reads from a zip) can reuse it.
 *
 * Returns at the first fatal mismatch; collects all asset warnings otherwise.
 */
export async function verifyBundleChecksums(
  checksums: Record<string, string> | undefined,
  readMd5: (archivePath: string) => Promise<string | null>
): Promise<ChecksumVerifyResult> {
  const result: ChecksumVerifyResult = { fatalError: null, warnings: [], skippedAssetPaths: [] };
  if (!checksums) return result; // pre-checksum bundle (format v1 / early v2)

  for (const [archivePath, expectedMd5] of Object.entries(checksums)) {
    const actualMd5 = await readMd5(archivePath);
    if (actualMd5 === expectedMd5) continue;

    if (archivePath === TRUST_ANCHOR_PATH) {
      result.fatalError =
        'Backup integrity check failed: project-data.json is corrupt or truncated ' +
        '(checksum mismatch). The .sasproj may have been damaged in storage or transit.';
      return result;
    }

    result.skippedAssetPaths.push(archivePath);
    result.warnings.push(
      `Integrity warning: "${archivePath}" ${
        actualMd5 === null ? 'is missing from the archive' : 'failed its checksum (corrupt)'
      } — it will be skipped.`
    );
  }

  return result;
}
