/**
 * Sample Pack Constants
 *
 * Configuration for the sample pack download feature.
 * Update SAMPLE_PACK_VERSION when releasing new sample packs.
 */

/** Version of the sample pack to download - update this when new packs are released */
export const SAMPLE_PACK_VERSION = '1';

/** GCP bucket base URL for sample pack storage */
export const SAMPLE_PACK_BASE_URL = 'https://storage.googleapis.com/docs-assets';

/** DMG filename with version (macOS legacy) */
export const SAMPLE_PACK_DMG_FILENAME = `sas-sample-library-v${SAMPLE_PACK_VERSION}.dmg`;

/** Full URL to download the sample pack DMG (macOS legacy) */
export const SAMPLE_PACK_DMG_URL = `${SAMPLE_PACK_BASE_URL}/${SAMPLE_PACK_DMG_FILENAME}`;

/**
 * ZIP twin of the pack for platforms that can't mount DMGs (Windows).
 *
 * Reuses the already-published sas-loop-library-v1.zip: it was built FROM
 * sas-sample-library-v1.dmg (see LOOP_PACK in sample-packs.ts) and carries the
 * identical WAV content plus a harmless _pack-version.json the importer skips
 * (non-audio). No separate sample-library zip needs to be maintained; when the
 * pack version bumps, publish the new loop-library zip and this follows.
 */
export const SAMPLE_PACK_ZIP_FILENAME = `sas-loop-library-v${SAMPLE_PACK_VERSION}.zip`;

/** Full URL to download the sample pack ZIP (Windows) */
export const SAMPLE_PACK_ZIP_URL = `${SAMPLE_PACK_BASE_URL}/${SAMPLE_PACK_ZIP_FILENAME}`;

/** @deprecated Use SAMPLE_PACK_DMG_FILENAME instead */
export const SAMPLE_PACK_FILENAME = SAMPLE_PACK_DMG_FILENAME;

/** @deprecated Use SAMPLE_PACK_DMG_URL instead */
export const SAMPLE_PACK_URL = SAMPLE_PACK_DMG_URL;

/** Pack ID used for storage and identification */
export const SAMPLE_PACK_ID = 'sas-sample-library';

/** Display name for the sample pack */
export const SAMPLE_PACK_NAME = 'Signals & Sorcery Sample Library';

/** Description of the sample pack contents */
export const SAMPLE_PACK_DESCRIPTION = 'Curated royalty-free drums, bass, synth, and FX samples';

/** Size in bytes of the hosted sas-sample-library-v1.dmg (~1.07 GB). */
export const SAMPLE_PACK_SIZE_BYTES = 1_068_670_440;
