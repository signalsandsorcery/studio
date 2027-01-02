/**
 * Calls of the app interface that Web Studio does not have. Each is refused by name, so a script or an agent that uses one
 * reads why instead of "is not a function". When one is built, take it out of this file.
 */
import { unsupportedOnWeb } from './unsupportedOnWeb';

/** The words, and the calls behind them. */
export const WEB_MISSING_CALLS: Readonly<Record<string, readonly string[]>> = {
  'Transition scenes': ['projectBinding.saveTargetScene'],
  'Scene generation status': ['projectBinding.updateSceneGenerationStatus'],
  'Desktop sound presets': ['loopProject.selectPresetByCategory', 'loopProject.shuffleTracktionPreset'],
  'The master monitor of the desktop engine': ['masterMonitor.syncChannels'],
  'The list of all audio tracks': ['audioTrack.getByProject'],
  'The clip launcher': ['clipLauncher.isEnabled', 'clipLauncher.getQuantisation'],
  'Audio textures': ['audioTexture.generate'],
  'The chat panel': ['chatPlugin.sendMessage', 'chatPlugin.sendClarificationResponse', 'chatPlugin.stop', 'chatPlugin.getHistory'],
  'Loading scenes onto a second deck': [
    'deckAssignment.getActive', 'deckAssignment.getAllActive', 'deckAssignment.markLoaded', 'deckAssignment.loadSceneToDeck',
  ],
  'The engine connection of the desktop app': ['connection.syncProject'],
  'The test tone': ['audio.testTone'],
  'Log files': ['logging.clear', 'logging.getDirectory'],
  'Skipping an update': ['versionUpdate.dismissVersion'],
  'The command line tools': [
    'bridge.install', 'bridge.uninstall', 'bridge.checkInstalled', 'bridge.openScriptsFolder', 'bridge.getInstructions',
  ],
  'Setting up desktop components': [
    'setup.checkStemModel', 'setup.installStemModel', 'setup.cancelStemModelInstall', 'setup.checkLuaSocket',
    'setup.checkLuaScripts', 'setup.checkSasRackLoaded', 'setup.installAudioTool', 'setup.stopAudioEngine',
  ],
  'Song films': [
    'songVisuals.read', 'songVisuals.chooseFilm', 'songVisuals.takeFilm', 'songVisuals.change', 'songVisuals.forget', 'songVisuals.stop',
    'songVisuals.revealFolder', 'songVisuals.onProgress', 'songVisuals.layAlong', 'songVisuals.still', 'songVisuals.frame', 'songVisuals.checkAddress', 'songVisuals.pathOfFile',
  ],
  'Converting an old project': ['convertCopy.dryRun', 'convertCopy.make', 'convertCopy.cancel'],
  'Downloading sample packs': [
    'pack.isCurrent', 'pack.getInstalledVersion', 'pack.getStatus', 'pack.cancelDownload', 'pack.getSampleRoot',
  ],
  'Installing panel plugins': ['pluginManager.get', 'pluginManager.installMissing'],
  'Tool connections': ['mcp.updateApiKey'],
};

/**
 * Left out on purpose. The page asks whether the first six are there before it shows their controls. The others would only
 * tell of work that never happens on Web.
 */
export const WEB_ABSENT_CALLS: readonly string[] = [
  'getLogPath', 'openLogFolder', 'pluginScan.cancel', 'mcp.getToolMismatches', 'mcp.getToolValidationReport', 'mcp.exportToolMappings',
  'pluginScan.onProgress', 'bulkAdd.onProgress', 'bulkAdd.onTracksPlanned', 'bulkAdd.onTrackUpdate', 'chatPlugin.onEvent',
  'synthTrack.onSynthTracksLoaded', 'engine.onTrackAssignedToDeck', 'engine.removeAllListeners', 'scanner.removeListeners',
  'surge.removeListeners', 'connection.removeListeners', 'setup.toolPortStatus',
  'fileMenu.onExportSong', // a browser has no menu bar of the app
  'binding.cancelSaveAs', // a Save As on the Web is done at once, or asks by itself
  'binding.exportProjectFile', // the menu shows "Export as One File..." on Desktop only
  'scene.getGlyphs', // Web's page has the whole song, and makes the pictures from it
];

/** Gives `api` a refusal for each missing call. One that it has is never replaced. */
export function refuseMissingCalls(api: object): void {
  const root = api as Record<string, unknown>;
  for (const [feature, calls] of Object.entries(WEB_MISSING_CALLS)) {
    for (const call of calls) {
      const [area, method] = call.split('.');
      const held = (root[area] ??= {}) as Record<string, unknown>;
      held[method] ??= unsupportedOnWeb(feature);
    }
  }
}
