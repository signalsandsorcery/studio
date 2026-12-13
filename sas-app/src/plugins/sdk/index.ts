/**
 * Plugin SDK — Re-export shim
 *
 * All SDK exports now come from the published @signalsandsorcery/plugin-sdk package.
 * Built-in plugins import from this barrel ('../../sdk/') and get the package exports.
 *
 * This shim ensures zero changes to existing plugin import paths.
 */
export {
  TrackRow,
  type SDKTrackRowProps,
  useSceneState,
  VolumeSlider,
  PanSlider,
  SorceryProgressBar,
  InstrumentDrawer,
  type InstrumentDrawerProps,
} from '@signalsandsorcery/plugin-sdk';
