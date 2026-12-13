export { buildContract, BRAIN_VERSION, computeStemGains } from './generate';
export {
  applyMatrixOps,
  buildEditPrompt,
  buildMatrixPrompt,
  lowerMatrix,
  MATRIX_TEMPLATE_ID,
} from './matrix';
export { remixContract } from './remix';
export {
  briefPlanNode,
  briefPromptLines,
  briefViolations,
  normalizeBrief,
  ACCENT_MAX_SECTIONS,
  ACCENT_MAX_SHARE,
  LEAD_MIN_SECTIONS,
  LEAD_MIN_SHARE,
  THEME_NOTE_MAX_CHARS,
  THEME_PLACEMENTS,
  THEME_PRIORITIES,
} from './brief';
export type {
  NormalizedBrief,
  NormalizedTheme,
  ThemeBrief,
  ThemeBriefEntry,
  ThemePlacement,
  ThemePriority,
} from './brief';
export { refreshContract, remapMatrix } from './refresh';
export { profileScene, profileBundle } from './profile';
export { buildSectionLanes, ENTRY_MODES } from './blocks';
export {
  buildAssetPalette,
  isAssetStem,
  pickPaletteVariant,
  ASSET_KINDS,
} from './assets';
export type { AssetKind, AssetPalette, AssetVariant } from './assets';
export { keyRelationship, parseKey, bucketForRole } from './theory';
export { TEMPLATES } from './templates';
export { makeRng } from './rng';
export type { BundleManifest, ManifestScene, ManifestStem } from './manifest';
export {
  arrangedRole,
  classifyRhythm,
  foldRhythm,
  isRestLabel,
  isRhythmCandidate,
  RHYTHM_HANDLE_BASE,
  RHYTHM_ROLE,
  RHYTHM_THRESHOLDS,
  stripRhythm,
} from './rhythm';
