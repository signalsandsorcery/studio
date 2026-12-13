/**
 * BPM Display Utilities
 *
 * Helpers for parsing and comparing extracted scene BPM values
 * against the global project tempo.
 */

/**
 * Parse an extracted BPM string to a number.
 * Returns null if the value is missing, empty, or not a valid positive number.
 */
export function parseExtractedBpm(extractedBpm: string | null | undefined): number | null {
  if (extractedBpm == null || extractedBpm.trim() === '') {
    return null;
  }
  const parsed = Number(extractedBpm);
  if (isNaN(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

/**
 * Check whether the scene's extracted BPM differs from the global project tempo.
 * Returns true only when both values are valid and they differ.
 */
export function isExtractedBpmDifferent(
  extractedBpm: string | null | undefined,
  projectTempo: number,
): boolean {
  const parsed = parseExtractedBpm(extractedBpm);
  if (parsed === null) {
    return false;
  }
  return parsed !== projectTempo;
}
