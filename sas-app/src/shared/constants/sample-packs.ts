/**
 * Sample Pack Distribution Constants
 *
 * Each entry describes a versioned sample bundle hosted on GCP that the
 * drum-generator or instrument-generator plugin downloads on demand.
 *
 * The bundle layout is documented in
 * `sas-sample-generator/scripts/README-PACKS.md`. Each zip contains a root
 * `_pack-version.json` that is the source-of-truth for "what version is
 * installed" — we read it post-extract and again on every plugin activate.
 *
 * To release a new pack:
 *   1. cd sas-sample-generator && python scripts/build_pack.py --pack <kind> --version N
 *   2. gsutil cp dist/sas-<kind>-pack-vN.zip gs://docs-assets/
 *   3. Bump `expectedVersion` here, paste the new `sizeBytes` + `sha256` +
 *      `installedSizeBytes` (the script's `sizeBytesUncompressed`) from the
 *      build script output, update the `downloadUrl` to match the new N
 *   4. Commit + push; existing users auto-upgrade on next launch because
 *      `isSamplePackCurrent(packId)` returns false → CTA card prompts re-download.
 *
 * NEVER overwrite a published version — bump to a new one. The installed-marker
 * comparison is what detects a stale install.
 */

/** GCP bucket base URL (shared with the legacy loops sample-library). */
export const PACK_BASE_URL = 'https://storage.googleapis.com/docs-assets';

/**
 * Downloadable size variants of a pack. `large` = the full library (always the
 * top-level `downloadUrl`/`sizeBytes` default); `small` = the compact sampled
 * subset. The install marker records which one is on disk (`variant` field;
 * absent = 'large' — packs published before variants existed are all full).
 */
export type PackVariantName = 'small' | 'large';

/**
 * A downloadable size variant of a pack. `large` is the full library; `small`
 * is a lighter curated subset. The same install marker `version` applies to
 * both — the variant only changes WHICH zip you fetch, not the version-match
 * gate, so a user on either variant reads as "current".
 */
export interface PackVariant {
  /** Full URL to the variant's versioned zip on GCP. */
  downloadUrl: string;
  /** Zip size in bytes (verified post-download). 0 = not built/published yet. */
  sizeBytes: number;
  /** SHA-256 hex of the zip; verified if present. Omitted for streamed uploads. */
  sha256?: string;
  /**
   * Total bytes on disk once extracted/installed — `sizeBytesUncompressed`
   * from the bundle's `_pack-version.json`. The instrument pack expands 3.4×
   * (26.6 GB zip → ~85 GB installed), so this — not `sizeBytes` — is what the
   * user actually pays in disk space. Drives the pre-download free-space check;
   * when absent the installer floors it at `sizeBytes`.
   */
  installedSizeBytes?: number;
}

export interface PackConfig {
  /** Stable identifier; appears in IPC payloads, the version marker, and the URL. */
  packId: 'sas-drum-pack' | 'sas-instrument-pack' | 'sas-loop-library' | 'sas-patch-index-pack';
  /** The version this app build expects to find installed. Bump per release. */
  expectedVersion: string;
  /** Subdir under `<userData>/samples/` where the pack extracts. */
  installSubdir: 'drums' | 'instruments' | 'loops' | 'patch-index';
  /** Full URL to the versioned zip on GCP. The DEFAULT variant the app fetches. */
  downloadUrl: string;
  /**
   * Expected size of the downloaded zip in bytes. Verified post-download to
   * catch truncated responses early. Update from build_pack.py output.
   */
  sizeBytes: number;
  /**
   * SHA-256 hex of the zip. Verified post-download if present. Update from
   * build_pack.py output. Optional only for early development; ship every
   * production release with one.
   */
  sha256?: string;
  /**
   * Bytes on disk once installed (see PackVariant.installedSizeBytes). Keep it
   * in the DEFAULT variant so it spreads into the config alongside
   * `sizeBytes`/`sha256`.
   */
  installedSizeBytes?: number;
  /**
   * Optional size variants (v3+). `downloadUrl`/`sizeBytes`/`sha256` above are
   * the DEFAULT the app downloads (currently `large`). `variants` records every
   * published option so a future UI can offer small vs large. Today only
   * `large` is built; `small` URLs are scaffolded for a later curated build.
   */
  variants?: {
    large: PackVariant;
    small?: PackVariant;
  };
  /** Display name for the CTA card title. */
  displayName: string;
  /** One-line description shown under the download button. */
  description: string;
  /**
   * #608: the pack is a library: its folder carries `_library-index.json` (loop-library-index.ts: tempo, key,
   * duration, category per file), built in staging at install and served as the sample library (host.getSamples,
   * search_samples). Used by the loops plugin. The pack still installs as a folder like drums and instruments.
   */
  libraryIndex?: boolean;
}

// ============================================================================
// Pack 1: Drums
// ============================================================================
//
// Source layout in the zip:
//   _pack-version.json
//   <role>/<sample>.wav     e.g. kick/808-kick-01.wav
//
// Consumed by sas-app/src/plugins/builtin/drum-generator/src/kit-resolver.ts
// (flat-folder-per-role; each folder name IS the role).
// v3 drum pack, large variant (the full library) — published 2026-05-31 to GCP.
// 24 roles / 10,359 one-shots (incl. .txt prompt sidecars for the lexicon matcher).
const DRUM_PACK_V3_LARGE: PackVariant = {
  downloadUrl: `${PACK_BASE_URL}/sas-drum-pack-v3-large.zip`,
  sizeBytes: 1_386_775_319,
  sha256: '95c576c12dbd5eb1a171aecc0cc26da12eb6e42a6103a65a7c39d857e75ebda4',
  installedSizeBytes: 1_645_551_526, // sizeBytesUncompressed from the v3 _pack-version.json
};

export const DRUM_PACK: PackConfig = {
  packId: 'sas-drum-pack',
  expectedVersion: '3',
  installSubdir: 'drums',
  ...DRUM_PACK_V3_LARGE, // default = large
  displayName: 'Drum Sample Library',
  description: '24 roles — kicks, snares, hats, 808s, toms, cymbals, percussion & FX one-shots',
  variants: {
    large: DRUM_PACK_V3_LARGE,
    // small: a curated subset, not built yet — URL scaffolded for a later pass.
    small: { downloadUrl: `${PACK_BASE_URL}/sas-drum-pack-v3-small.zip`, sizeBytes: 0 },
  },
};

// ============================================================================
// Pack 2: Instruments
// ============================================================================
//
// Source layout in the zip:
//   _pack-version.json
//   <category>/<instrument-id>/
//     manifest.json
//     sources/<midi>.wav
//     zones/<midi>.flac
//
// Consumed by sas-app/src/plugins/builtin/instrument-generator/src/instrument-resolver.ts
// (16 categories: plucks, basses, pianos, ..., each with ~80-100 manifest-folder instruments).
// v3 instrument pack, large variant — zones-only (sources/ excluded; not used at
// runtime), streamed to GCP 2026-05-31. 28 categories / 5,475 multi-zone instruments
// (78,774 files, ~85 GB uncompressed → 26.6 GB ZIP64). sha256 omitted: streamed
// upload is size-verified; can add via a re-stream through shasum later.
const INSTRUMENT_PACK_V3_LARGE: PackVariant = {
  downloadUrl: `${PACK_BASE_URL}/sas-instrument-pack-v3-large.zip`,
  sizeBytes: 28_547_320_229,
  installedSizeBytes: 91_410_076_386, // sizeBytesUncompressed from the v3 _pack-version.json — 3.4× the zip
};

export const INSTRUMENT_PACK: PackConfig = {
  packId: 'sas-instrument-pack',
  expectedVersion: '3',
  installSubdir: 'instruments',
  ...INSTRUMENT_PACK_V3_LARGE, // default = large
  displayName: 'Instrument Sample Library',
  // The CTA sublabel is this description, so BOTH on-disk costs live HERE —
  // the per-variant download buttons show zip sizes, which understate the real
  // footprint (3.4× expansion).
  description:
    '28 categories, ~5,475 instruments — basses, leads, keys, plucks, strings, mallets, choir & more. ' +
    'Compact: 2.7 GB download (~8.5 GB on disk). Complete: 26.6 GB download (~85 GB on disk).',
  variants: {
    large: INSTRUMENT_PACK_V3_LARGE,
    // small: deterministic 10% sample of every category (whole instrument
    // folders; ~548 instruments). Built 2026-07-27 by build_pack.py
    // --variant small --sample-fraction 0.10 --sample-seed sas-v3 — a strict
    // subset of the large pack, so upgrading is a plain full-replace install.
    small: {
      downloadUrl: `${PACK_BASE_URL}/sas-instrument-pack-v3-small.zip`,
      sizeBytes: 2_861_346_891,
      sha256: '2ea32b09934c5b0e9abce3755bcb001dd00469d3f4ed59e4d94c360853bce484',
      installedSizeBytes: 9_165_917_496,
    },
  },
};

// ============================================================================
// Pack 3: Loops / factory sample library
// ============================================================================
//
// Source layout in the zip:
//   _pack-version.json
//   <bpm>/<loop>.wav        BPM-bucket folders: 90, 100, 110, 120, ...
//
// Migrated from the legacy sas-sample-library-v1.dmg (the loops plugin's
// factory library) to a versioned zip so PackDownloadService installs it like
// the drum/instrument packs. NOTE: loops currently browses the sample LIBRARY
// (samples table) rather than a folder-resolver, so wiring the loops plugin to
// consume this pack via the new system is the remaining W9 step.
export const LOOP_PACK: PackConfig = {
  packId: 'sas-loop-library',
  expectedVersion: '1',
  installSubdir: 'loops',
  downloadUrl: `${PACK_BASE_URL}/sas-loop-library-v1.zip`,
  sizeBytes: 1_052_490_172, // built 2026-05-25 from sas-sample-library-v1.dmg (879 wavs)
  sha256: '21674d3afd69e67b25f2bc630ce9ed1e0e4c98ade80a7d03e1f34fe76126ede5',
  installedSizeBytes: 1_422_625_250, // sizeBytesUncompressed from the v1 _pack-version.json
  displayName: 'Loop & Sample Library',
  description: 'Audio loops + one-shots organized by BPM — the loops plugin factory library',
  // #608: a folder pack whose `_library-index.json` is the sample library the loops plugin browses (host.getSamples).
  libraryIndex: true,
};

// ============================================================================
// Pack 4: Semantic patch index
// ============================================================================
//
// Source layout in the zip (built by sas-patch-service/scripts/build_index_pack.py):
//   _pack-version.json
//   manifest.json          model id, dims, probe list
//   patches.jsonl          per-patch metadata incl. fxp content sha256
//   pooled.f32 / obs.f32   raw little-endian Float32 CLAP vectors
//
// Consumed by src/main/services/patch-index-service.ts: intersected by content
// hash against the user's installed Surge XT library, ranked locally by cosine
// against gateway-embedded query vectors (semantic preset retrieval — the
// default preset-selection path; SAS_SEMANTIC_PATCHES=0 disables).
// NOT audio: no library index, folder-resolver style install.
export const PATCH_INDEX_PACK: PackConfig = {
  packId: 'sas-patch-index-pack',
  expectedVersion: '4',
  installSubdir: 'patch-index',
  // v4 (2026-07-17): same curation as v3 (3,523 human-index entries + 58 GATE-2-
  // curated generated patches, 26 blind-A/B won/tied anchors) — but the generated
  // patches' .fxp files are now CARRIED inside the pack (generated/ dir), since
  // they exist on no end-user machine. The client scans that dir alongside the
  // Surge library, so hash-intersection resolves them like any local patch.
  // Human patches remain index-only: users' own Surge installs supply the files.
  downloadUrl: `${PACK_BASE_URL}/sas-patch-index-pack-v4.zip`,
  sizeBytes: 44_365_377,
  sha256: 'afc18c5b4c42634073c8452223758f41f4b03d17f2fecb273a774c02ec366d21',
  installedSizeBytes: 50_967_321, // sizeBytesUncompressed from the v4 _pack-version.json
  displayName: 'Semantic Patch Index',
  description: 'Find synth sounds by describing them — semantic search index for the Surge XT patch library',
};

export const ALL_PACKS: readonly PackConfig[] = [DRUM_PACK, INSTRUMENT_PACK, LOOP_PACK, PATCH_INDEX_PACK];

export function getPackById(packId: string): PackConfig | undefined {
  return ALL_PACKS.find((p) => p.packId === packId);
}

/**
 * #608: the retired single Sample Library (the old `sample-pack:*` download, the `loops` family of pack_download) fed
 * the retired music database (D-672) and is not installed any more; its loops ship as the Loop & Sample Library.
 */
export const LIBRARY_PACK_NOT_YET =
  "The old Sample Library can't be installed any more. Install the Loop & Sample Library from the Loops panel instead.";
