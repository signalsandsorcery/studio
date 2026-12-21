import assert from 'node:assert/strict';
import { test } from '@jest/globals';
import { createBrowserShimFallbacks } from '../browserShimFallbacks';

function makeFallbacks() {
  return createBrowserShimFallbacks({
    getAuthToken: async () => 'tok-test-123',
    getTransportState: () => ({ playing: false, bpm: 124, positionBeats: 4, beatsPerBar: 4 }),
    getActiveProjectId: () => 'proj-1',
  });
}

test('all missing namespaces exist and resolve safely without throwing', async () => {
  const fb = makeFallbacks();
  const { namespaces } = fb;

  // arrangement.*
  const arrKeys = [
    'getView',
    'getPosition',
    'applyOps',
    'undo',
    'undoRemote',
    'redo',
    'enterMode',
    'leaveMode',
    'play',
    'stop',
    'seek',
    'setLoop',
    'setLoopRange',
    'setLevelStreaming',
    'acknowledgeNewLayer',
    'renderStale',
    'normalizeKickLevels',
    'assignTakes',
    'setSceneGain',
    'setSceneGainsBypassed',
    'getPeaks',
    'clipboardGet',
    'clipboardSet',
    'exportContext',
    'export',
    'exportCancel',
    'chooseExportFolder',
    'on',
  ] as const;
  for (const key of arrKeys) {
    assert.equal(typeof namespaces.arrangement[key], 'function', `arrangement.${key}`);
  }
  await namespaces.arrangement.clipboardSet({ clips: [] });
  assert.deepEqual(await namespaces.arrangement.clipboardGet(), {
    success: true,
    clipboard: { clips: [] },
  });
  assert.equal(typeof namespaces.arrangement.on('pos', () => {}), 'function');

  // synthTrack.*
  assert.deepEqual(await namespaces.synthTrack.loadToEngine(), {
    success: true,
    tracksLoaded: 0,
    totalTracks: 0,
  });
  assert.deepEqual(await namespaces.synthTrack.invalidateEngineMap(), { success: true });
  assert.deepEqual(await namespaces.synthTrack.syncBulkTracks(), { success: true });

  // undo.*
  assert.equal(await namespaces.undo.canUndo(), false);
  assert.equal(await namespaces.undo.canRedo(), false);
  assert.equal((await namespaces.undo.undo()).success, false);
  assert.equal((await namespaces.undo.redo()).success, false);

  // document.*
  assert.deepEqual(await namespaces.document.getDirtyState(), {
    projectId: 'proj-1',
    dirty: false,
  });
  assert.equal(typeof namespaces.document.onDirtyChanged(() => {}), 'function');

  // reconcile.*
  assert.equal(await namespaces.reconcile.getAutoHeal(), false);
  assert.deepEqual(await namespaces.reconcile.setAutoHeal(true), {
    success: true,
    enabled: true,
  });
  assert.equal(await namespaces.reconcile.getAutoHeal(), true);
  assert.equal(typeof namespaces.reconcile.onAutoHealed(() => {}), 'function');

  // uiCommands.* & editMenu.*
  assert.deepEqual(await namespaces.uiCommands.postCatalogue(), { success: true });
  assert.deepEqual(await namespaces.uiCommands.reply(), { success: true });
  assert.equal(typeof namespaces.uiCommands.onRequest(() => {}), 'function');
  assert.equal(await namespaces.editMenu.native(), false);
  assert.equal(typeof namespaces.editMenu.onCommand(() => {}), 'function');

  // diagnostics.*
  assert.equal((await namespaces.diagnostics.getState()).mode, 'normal');
  assert.deepEqual(await namespaces.diagnostics.setMode('verbose'), {
    success: true,
    mode: 'verbose',
  });
  assert.equal((await namespaces.diagnostics.saveBundle()).success, false);

  // system.getTransportState
  assert.deepEqual(await namespaces.system.getTransportState(), {
    playing: false,
    bpm: 124,
    positionBeats: 4,
    beatsPerBar: 4,
  });

  // analytics.*
  assert.deepEqual(await namespaces.analytics.wizardStarted(), { success: true });
  assert.deepEqual(await namespaces.analytics.wizardCompleted(), { success: true });
  assert.deepEqual(await namespaces.analytics.wizardStep(), { success: true });
  assert.deepEqual(await namespaces.analytics.signupGateShown(), { success: true });
  assert.deepEqual(await namespaces.analytics.signupBrowserAbandoned(), { success: true });
});

test('auth, engine, projectBinding, and setup fallback extensions exist and are safe', async () => {
  const fb = makeFallbacks();

  // auth
  assert.equal(await fb.authExtensions.getToken(), 'tok-test-123');
  assert.equal(typeof fb.authExtensions.onLateCallback(() => {}), 'function');

  // engine
  assert.equal(typeof fb.engineExtensions.onProjectReset(() => {}), 'function');
  assert.equal(typeof fb.engineExtensions.onSceneActivated(() => {}), 'function');

  // projectBinding
  assert.equal(typeof fb.projectBindingExtensions.onFreezeAutoUnfrozen(() => {}), 'function');
  assert.equal(typeof fb.projectBindingExtensions.onFreezePlaybackStopped(() => {}), 'function');
  assert.equal(typeof fb.projectBindingExtensions.onFreezeTrackChanged(() => {}), 'function');

  // setup
  assert.equal(fb.setupExtensions.platform, 'web');
  assert.equal(typeof fb.setupExtensions.mcpDiscoveryFileHint, 'string');
  assert.deepEqual(await fb.setupExtensions.rescanSurgeXt(), {
    installed: true,
    loadable: true,
  });
  assert.equal((await fb.setupExtensions.openSoundSettings()).opened, false);
});
