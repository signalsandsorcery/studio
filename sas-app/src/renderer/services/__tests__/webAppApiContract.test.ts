/** Desktop's preload is the contract of `window.electronAPI`. This holds the Web host to it, call by call. */
import { declaredMethods } from './appInterface';
import { loadBrowserShim } from './loadBrowserShim';

/**
 * What the Web host does not have, each with why. A call the page makes to one of these is skipped by the page itself, so
 * nothing says it is missing: that is how the scene fader looked alive and did nothing. A name leaves this list when it
 * is built, and a new name in the preload fails here until somebody builds it or writes down why not.
 */
const GAPS: Readonly<Record<string, readonly string[]>> = {
  'not built yet, and the page offers it': [
    'transition.onRenderLockEvent', 'binding.onSaveProgress',
  ],
  'not built yet, and nothing on the page calls it': [
    'scene.getRenderConfig', 'scene.getBars', 'scene.getTimeSignature', 'projectBinding.createTransitionScene',
    'projectBinding.saveTargetScene', 'projectBinding.updateSceneGenerationStatus', 'binding.importProject',
    'loopProject.selectPresetByCategory', 'loopProject.shuffleTracktionPreset', 'bulkAdd.onProgress',
    'bulkAdd.onTracksPlanned', 'bulkAdd.onTrackUpdate', 'masterMonitor.syncChannels', 'audioTrack.getByProject',
    'synthTrack.onSynthTracksLoaded', 'clipLauncher.isEnabled', 'clipLauncher.getQuantisation', 'audioTexture.generate',
    'chatPlugin.sendMessage', 'chatPlugin.onEvent', 'chatPlugin.sendClarificationResponse', 'chatPlugin.stop',
    'chatPlugin.getHistory', 'conversationTracker.track', 'conversationTracker.generateReport',
    'deckAssignment.getActive', 'deckAssignment.getAllActive', 'deckAssignment.markLoaded',
    'deckAssignment.loadSceneToDeck',
  ],
  'the engine process, installed plug-ins, folders and set-up of a computer': [
    'engine.onDeckBoundary', 'engine.onTrackAssignedToDeck', 'engine.removeAllListeners', 'engineState.onPlaybackStalled',
    'engineState.onGraphReady', 'engineState.onPerformanceDeckStateChanged', 'pluginScan.onProgress', 'pluginScan.cancel',
    'scanner.removeListeners', 'surge.removeListeners', 'connection.syncProject', 'connection.removeListeners',
    'audio.testTone', 'getLogPath', 'openLogFolder', 'logging.clear', 'logging.getDirectory',
    'conversationTracker.getSessionFile', 'versionUpdate.dismissVersion', 'bridge.install', 'bridge.uninstall',
    'bridge.checkInstalled', 'bridge.openScriptsFolder', 'bridge.getInstructions', 'setup.checkStemModel',
    'setup.installStemModel', 'setup.cancelStemModelInstall', 'setup.checkLuaSocket', 'setup.checkLuaScripts',
    'setup.checkSasRackLoaded', 'setup.installAudioTool', 'setup.stopAudioEngine', 'convertCopy.dryRun',
    'convertCopy.make', 'convertCopy.cancel', 'pack.isCurrent', 'pack.getInstalledVersion', 'pack.getStatus',
    'pack.cancelDownload', 'pack.getSampleRoot', 'pluginManager.get', 'pluginManager.installMissing',
    'mcp.updateApiKey', 'mcp.getToolMismatches', 'mcp.getToolValidationReport', 'mcp.exportToolMappings',
  ],
};

describe('the Web host has every call of the app interface, or says why not', () => {
  const declared = declaredMethods().filter((p) => !p.includes('(type '));
  const listed = Object.values(GAPS).flat();
  let missing: string[] = [];

  beforeAll(() => {
    const api = loadBrowserShim<Record<string, unknown>>();
    const at = (p: string): unknown => p.split('.')
      .reduce<unknown>((o, key) => (o as Record<string, unknown> | undefined)?.[key], api);
    missing = declared.filter((p) => typeof at(p) !== 'function');
  });

  it('reads the interface', () => {
    expect(declared.length).toBeGreaterThan(300);
    expect(declared).toEqual(expect.arrayContaining(['scene.setLevel', 'undo.undo', 'pluginHost.invoke']));
  });

  it('has no missing call that is not listed', () => {
    expect(missing.filter((p) => !listed.includes(p))).toEqual([]);
  });

  it('lists nothing that is built, or that is no longer in the interface', () => {
    expect(listed.filter((p) => !missing.includes(p))).toEqual([]);
    expect(new Set(listed).size).toBe(listed.length);
  });
});
