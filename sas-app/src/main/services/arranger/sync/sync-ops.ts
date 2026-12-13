/**
 * The gateway's arrangement `doc_hash` (S-065): SHA-256 of the canonical JSON. The export sidecar stamps it so a
 * reader can tell which document an export came from. S-591C removed the legacy cloud sync's op rules (collision
 * keys, rebase, batching) that lived here with that sync; their design is in git at tag pre-scrub-2026-12-04.
 */
import { createHash } from 'crypto';
import { canonicalJson, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';

/** The gateway's `doc_hash`: SHA-256 hex of the canonical JSON (sorted keys, no whitespace). */
export function docHash(doc: ArrangementDoc): string {
  return createHash('sha256').update(canonicalJson(doc), 'utf8').digest('hex');
}
