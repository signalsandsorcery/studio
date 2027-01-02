/**
 * Every action the page or a panel can ask of the Web host names the test that sees what it changes: the sound at the
 * output, the saved project after a reload, or the page. Reading back the call's own answer does not count: the scene
 * fader answered "saved" for months and nothing got quieter.
 */
import fs from 'node:fs';
import path from 'node:path';
import { declaredMethods, isAction } from './appInterface';
import { WEB_CALLS_PANELS_LACK, WEB_CALLS_REFUSED_BY_THEIR_FAMILY, WEB_CALLS_THAT_MAY_BE_EMPTY, WEB_REFUSED_CALLS } from '../webPanelCalls';
import { loadBrowserShim } from './loadBrowserShim';

const TESTS = path.resolve(__dirname, '../../../../tests');

/** A spec in tests/e2e-web, how the title of its test starts, and the actions whose effect that test sees. */
const SEEN: readonly (readonly [spec: string, title: string, actions: readonly string[]])[] = [
  ['account-isolation', 'logout and account changes isolate Web projects, scenes, tracks and cached values', [
    'auth.clerkLogout', 'store.set',
  ]],
  ['adapter-capabilities', 'an empty scene cannot claim a freeze while a populated scene renders real audio @web', [
    'projectBinding.freezeScene',
  ]],
  ['adapter-capabilities', 'unsupported tool and MCP edits leave an actual scene rename and its music intact @web', [
    'loopProject.updateSceneDisplayName',
  ]],
  ['alternatives-sound', 'alternatives: one plays per loop, a pin holds it, and Undo brings both back @web', [
    'pluginHost:groupTrackAlternatives', 'pluginHost:setAltGroupPinned',
  ]],
  ['audio-clip', 'audio-clip: a file placed on a track is heard, moved, saved and undone @web', [
    'pluginHost:setAudioOffsetSamples', 'pluginHost:writeAudioClip',
  ]],
  ['audio-clip', 'audio-clip: a trim is heard where it starts and ends, saved and undone @web', [
    'pluginHost:commitTrimWindow', 'pluginHost:setCuePoints', 'pluginHost:setRawAudioFilePath', 'pluginHost:setRawCuePoints',
    'pluginHost:setTrimWindow',
  ]],
  ['track-import', 'track-import: a part of another scene is imported, repeated, heard, saved and exported as MIDI @web', [
    'pluginHost:exportTracksAsMidiBundle', 'pluginHost:importTrack',
  ]],
  ['arranger-flow', 'play a real synth layer, follow its meter and playhead, then stop and leave Arrange', [
    'arrangement.leaveMode', 'arrangement.play', 'arrangement.stop',
  ]],
  ['arranger-flow', 'seed scenes, edit, undo, redo and reopen the saved timeline', [
    'arrangement.applyOps', 'arrangement.redo', 'arrangement.undo',
  ]],
  ['arranger-flow', 'seeking across a section boundary changes the audible layer without switching Compose', [
    'arrangement.seek', 'arrangement.setLevelStreaming', 'projectBinding.createScene',
  ]],
  ['arranger-loop', 'arranger-loop: the marked bars repeat, every pass the same to the sample @web', [
    'arrangement.setLoopRange',
  ]],
  ['scene-match', 'scene-match: the button makes two scenes equally loud in the song, Undo takes it back, and it is saved @web', [
    'arrangement.normalizeKickLevels', 'arrangement.setSceneGainsBypassed',
  ]],
  ['scene-match', 'scene-match: the level of one scene is heard and goes back to 0 dB, and nothing is measured while it plays @web', [
    'arrangement.setSceneGain',
  ]],
  ['deck-controls', 'deck: mute is silence, unmute brings the sound back, and Stop all stops the playhead @web', [
    'deck.mute', 'deck.stopAll', 'deck.unmute',
  ]],
  ['deck-controls', 'deck: a new tempo moves the playhead at that tempo, and is saved @web', [
    'deck.setBPM',
  ]],
  ['deck-controls', 'track control: level, pan and solo set through the page API are heard, and saved @web', [
    'trackControl.setPan', 'trackControl.setSolo', 'trackControl.setVolume',
  ]],
  ['deck-controls', 'deck: a panel that lets go of its bus is heard at full level again @web', [
    'pluginHost:disengagePanelBus',
  ]],
  ['panel-effects', 'panel effects: an EQ added and turned on the page is heard, switches off, undoes and is saved @web', [
    'pluginHost:setPanelBusFxEnabled', 'pluginHost:showPanelBusFxEditor',
  ]],
  ['panel-ducking-motion', 'panel ducking: Duck turned up on the page dips the bass on every kick, follows an edited kick, undoes and is saved @web', [
    'pluginHost:setPanelBusSidechain',
  ]],
  ['panel-ducking-motion', 'panel Motion: a two-beat gate is heard, changes only what it is given, undoes and is saved @web', [
    'pluginHost:setPanelBusMotion',
  ]],
  ['agent-effect-knobs', 'agent: a knob set on an effect of a track is heard, undoes and is saved @web', [
    'pluginHost:executeAppTool',
  ]],
  ['recorder-panel', 'recorder panel: turned on in Settings it records takes that are heard, and are listed after a reload @web', [
    'pluginHost:deckPlay', 'pluginHost:deckStop', 'pluginManager.setEnabled',
  ]],
  ['recorder-panel', 'recorder panel: the scene waits for the microphone, and does not start without one @web', [
    'pluginHost:prepareTrackRecording',
  ]],
  ['volume-curve', 'volume curve: a fade is heard in every loop, one bad point changes nothing, it undoes and is saved @web', [
    'pluginHost:setTrackVolumeAutomation',
  ]],
  ['panel-effects', 'panel effects: a reverb sounds on after the notes, and removing it stops that @web', [
    'pluginHost:loadPanelBusFx', 'pluginHost:removePanelBusFx', 'pluginHost:rescanAvailableFx',
  ]],
  ['panel-effects', "panel effects: a track's own effects are heard, copied with the track, undone and saved @web", [
    'pluginHost:copyTrackFxFrom', 'pluginHost:loadTrackExternalFx', 'pluginHost:moveTrackExternalFx',
    'pluginHost:removeTrackExternalFx', 'pluginHost:setTrackExternalFxEnabled', 'pluginHost:showTrackExternalFxEditor',
  ]],
  ['panel-effects', 'panel effects: they move, refuse what is not there, and go when the panel lets go of its bus @web', [
    'pluginHost:movePanelBusFx',
  ]],
  ['edit-history-flow', 'a description saved through the page API shows in the Contract input without a scene switch @web', [
    'projectBinding.saveSceneContractPrompt',
  ]],
  ['edit-history-flow', 'a new scene length keeps the tracks, clears the chords and says so', [
    'projectBinding.saveSceneChordProgression',
  ]],
  ['edit-history-flow', 'the Undo and Redo buttons follow the history: grey in a new project', [
    'undo.redo',
  ]],
  ['functional-smoke', 'desktop 1280x800: offline contract prompt persists C minor / 140 BPM across reload', [
    'contractPrompt.generate',
  ]],
  ['history-undo', 'history-undo: the grey Undo button and Undo in vain say that older steps are gone, only where some are @web', [
    'undo.olderStepsGone',
  ]],
  ['loop-markers', 'loop-markers: brackets dragged on the bar track loop only those bars, and a double-click clears them @web', [
    'pluginHost:writeMidiClip', 'scene.setLoopRange',
  ]],
  ['musical-context', 'musical-context: a tempo, key, chords and genre set through the page API are what the Chords section shows; a track locks the key @web', [
    'projectBinding.saveSceneGenre',
  ]],
  ['note-audition', 'a drawn note is heard at once and ends within a second; a muted track and a resize stay silent @web', [
    'pluginHost:auditionNote',
  ]],
  ['panel-saves', 'panel saves: a copy, a name, a role and cleared notes are still there after a reload @web', [
    'pluginHost:clearMidi', 'pluginHost:duplicateTrack', 'pluginHost:setTrackName', 'pluginHost:setTrackRole',
  ]],
  ['panel-saves', 'panel saves: data for a scene, for the project and a setting are kept, and deleted data stays deleted @web', [
    'pluginHost:deleteSceneData', 'pluginHost:setProjectData', 'pluginHost:setSceneData', 'pluginHost:settings.set',
  ]],
  ['panel-saves', 'panel saves: a track taken out of its alternatives is on its own after a reload @web', [
    'pluginHost:removeTrackAlternative',
  ]],
  ['project-files', 'Save As exports exact MIDI timing and an independent Arranger document that survive a clean reload', [
    'arrangement.enterMode',
  ]],
  ['project-files', 'open a renamed download in a clean profile', [
    'binding.openProjectFile', 'binding.saveProjectAs',
  ]],
  ['project-files', 'ordinary Save keeps a named clip and its notes across a full page reload', [
    'binding.saveProject',
  ]],
  ['project-lifecycle', 'project-lifecycle: create project binds and persists across reload @web', [
    'binding.newProject',
  ]],
  ['project-writers', 'a rejected track write rolls back scene deletion including its melody @web', [
    'projectBinding.deleteScene',
  ]],
  ['project-writers', 'a same-project edit invalidates stale Save, Save As, MIDI and undo without a project switch @web', [
    'scene.setBars',
  ]],
  ['project-writers', 'deck and editor report the same scene, tempo and tracks before and after reload @web', [
    'deck.setGlobalBPM', 'deck.setLoopBars', 'projectBinding.switchActiveScene',
  ]],
  ['project-writers', 'same-millisecond New and Save As preserve both original melodies and independent copies @web', [
    'binding.openProject',
  ]],
  ['rack-tools', 'master-fx: open drawer -> search -> add -> bypass -> reorder -> reload -> remove @web', [
    'masterMonitor.loadFx', 'masterMonitor.moveFx', 'masterMonitor.removeFx', 'masterMonitor.setFxEnabled', 'masterMonitor.showFxEditor',
  ]],
  ['recording', 'a take begins on the frame the loop began, and the microphone closes afterwards @web', [
    'audioDevice.setInput', 'pluginHost:markRecordingChunkBoundary', 'pluginHost:startTrackRecording',
    'pluginHost:stopTrackRecording',
  ]],
  ['recording', 'the input meter opens the microphone, shows a clip until it is cleared, and lets go; the latency is kept @web', [
    'audioDevice.clearInputClipIndicator', 'audioDevice.setRecordingLatencyOffset', 'audioDevice.stopInputMonitoring',
    'pluginHost:clearRecordingInputClipIndicator',
  ]],
  ['scene-copy', 'a double click on Duplicate makes one copy with its tracks in the source order @web', [
    'projectBinding.duplicateScene',
  ]],
  ['scene-switching', 'scene switching keeps the selected scene and its synth audio isolated @web', [
    'deck.play', 'deck.setActiveScene',
  ]],
  ['sound-history', 'sound-history: a sound from before Shuffle is put back from the History tab, and Undo takes that back @web', [
    'pluginHost:setPluginState', 'pluginHost:shufflePreset',
  ]],
  ['scene-export', 'scene-export: the Scenes list writes a WAV with the scene\'s bars, mix and level @web', ['audio.exportScene']],
  ['saved-sounds', 'saved-sounds: a sound is saved by name, put on a track of another project, undone, renamed and deleted @web', [
    'pluginHost:deletePluginPreset', 'pluginHost:renamePluginPreset', 'pluginHost:savePluginPreset',
  ]],
  ['stem-freeze', 'Changing the MIDI pitch moves a flute sample but leaves a drum one-shot unchanged', [
    'pluginHost:freezeTrack',
  ]],
  ['stem-freeze', 'Freeze all counts the scenes too, and Play stays off between them @web', [
    'projectBinding.beginFreezeOperation', 'projectBinding.endFreezeOperation',
  ]],
  ['stem-freeze', 'The badge on a row freezes the track to its WAV, and a second click plays the synth again @web', [
    'pluginHost:unfreezeTrack',
  ]],
  ['track-combinations', 'new Web project plays every generated MIDI track alone and in all combinations @web', [
    'trackControl.setMute',
  ]],
  ['track-mixer', 'mixer: a track fader plays the level its label shows, up to +6 dB, and silence at the bottom @web', [
    'pluginHost:setTrackVolume',
  ]],
  ['track-mixer', 'mixer: muting a panel is silence, soloing one silences the other @web', [
    'pluginHost:setPanelBusSolo',
  ]],
  ['track-mixer', 'mixer: the faders, buttons and meters on the page act on the sound @web', [
    'pluginHost:setPanelBusMute', 'pluginHost:setPanelBusVolume', 'scene.setLevel', 'undo.undo',
  ]],
  ['track-mixer', 'mixer: a track panned to one side is silent on the other, and even again in the middle @web', [
    'pluginHost:setTrackPan',
  ]],
  ['track-mixer', 'mixer: Anchor Mix moves every fader so that the anchor peaks at the target, as one Undo step @web', [
    'projectBinding.anchorMixApply', 'projectBinding.anchorMixPlan',
  ]],
  ['leave-at-once', 'they are there after the browser ended the page a moment later', ['pluginHost:noteEdit']],
  ['track-order', 'track-order: a row dragged to the top stays there after a reload @web', [
    'pluginHost:reorderTracks',
  ]],
  ['track-tools', 'track-tools: tracks made, muted, soloed and deleted through the page API are the rows shown @web', [
    'pluginHost:createTrack', 'pluginHost:deleteTrack', 'pluginHost:setTrackMute', 'pluginHost:setTrackSolo',
  ]],
  ['transport-stall', 'Studio loops on exact audio frames through main-thread stalls at', [
    'scene.setTimeSignature',
  ]],
  ['transport-tools', 'transport-tools: tempo through the page API, Play and Stop through the button @web', [
    'deck.stop', 'projectBinding.saveTempo',
  ]],
  ['sample-track', 'sample-track: a loop from disk is fitted, heard, saved, undone and previewed @web', [
    'pluginHost:createSampleTrack', 'pluginHost:deleteSampleTrack', 'pluginHost:fitSampleToScene',
    'pluginHost:importSamples', 'pluginHost:previewSample', 'pluginHost:showOpenDialog', 'pluginHost:stopPreview',
  ]],
  ['wasm-sampler', 'Grimoire plays real drum and pitched samples with no oscillator substitution @web', [
    'pluginHost:setTrackDrumKit', 'pluginHost:setTrackInstrumentSampler',
  ]],
  ['wasm-synth', 'Synth panel renders generated MIDI and shuffled presets through Grimoire WASM @web', [
    'pluginHost:persistTrackPresetState',
  ]],
  ['web-login', 'Copy login link puts the sign-in address on the clipboard, and says so when it cannot @web', [
    'auth.copyPendingAuthUrl',
  ]],
  ['web-login', 'Web sign-in falls back to a new tab without claiming the pop-up was blocked @web', [
    'auth.clerkLogin',
  ]],
  ['loop-effects', 'loop effects: a filtered copy of a loop fades out of the lows, is undone, and plays again after a reload @web', ['pluginHost:renderSampleEffect']],
  ['animate-panel', 'animate panel: turned on in Settings, a duck and a fade made by hand are heard, copied, undone and kept @web', [
    'pluginHost:setAnimation', 'pluginHost:removeAnimation',
  ]],
  ['song-lyrics', 'song lyrics: words typed for a section are kept, repeat with their role, and come back with a deleted section @web', [
    'pluginHost:setSectionLyrics', 'pluginHost:setSongDescription',
  ]],
  ['arranger-takes', 'arranger takes: the take chosen for a section is heard, saved, and put back in order in one step @web', ['arrangement.assignTakes']],
  ['song-export', 'song-export: notes and a loop from disk are drawn, played and written to one file @web', [
    'arrangement.export', 'arrangement.exportContext',
  ]],
  ['song-export', 'song-export: a cancelled export gives no file, and the next one does @web', ['arrangement.exportCancel']],
  ['page-actions', 'page actions: a project taken off the list is gone after a reload, and the open one keeps its tracks @web', ['binding.removeProject']],
  ['page-actions', 'page actions: a panel moved up in Settings stands above its neighbour, also after a reload @web', ['pluginManager.reorder']],
  ['page-actions', 'page actions: a section copied in the Arranger is one clipboard for the page and its API, and its paste is saved @web', [
    'arrangement.clipboardGet', 'arrangement.clipboardSet',
  ]],
  ['page-actions', 'page actions: a link in Settings opens its page in a new tab, and Studio stays @web', ['shell.openExternal']],
  ['page-actions', 'page actions: a panel says what it did in a message on the page @web', ['pluginHost:showToast']],
  ['own-samples', 'own samples: an instrument takes its key from the file name and plays; one whose file is gone is named @web', [
    'pluginHost:openSampleImportWizard', 'pluginHost:scanInstrumentLibrary',
  ]],
  ['web-actions', 'settings: a deleted one stays gone, and clearing them all leaves the songs and their tracks @web', [
    'store.clear', 'store.delete',
  ]],
  ['web-actions', 'a message of the app and one of a panel are shown with their words @web', ['toast.show']],
  ['web-actions', 'a restart of the audio engine stops the song, and Play brings the sound back @web', ['setup.restartAudioEngine']],
  ['web-actions', 'sound the browser stopped comes back when the page starts it or connects again @web', [
    'connection.reconnect', 'setup.startAudioEngine',
  ]],
  ['web-actions', 'the instrument picker offers the synths Web has, and another one is refused with the sound kept @web', [
    'pluginHost:loadSynthPlugin', 'pluginHost:setSynthParameters', 'pluginHost:setTrackInstrument',
  ]],
  ['web-actions', 'master effects: a saved chain put back is heard at the output, and still after a reload @web', [
    'masterMonitor.applyPersisted', 'masterMonitor.captureState',
  ]],
  ['crossfade-fader', 'crossfade fader: one drag moves both parts and is one Undo step, also after a reload @web', [
    'pluginHost:asOneUndoStep',
  ]],
  ['track-order', 'track-order: a row dragged to the top stays there after a reload @web', ['pluginHost:adoptSceneTracks']],
  ['web-actions', "a panel's raw sound state changes what a track plays, undoes, and is saved @web", ['pluginHost:setRawPluginState']],
  ['midi-generation', 'midi-generation: generator Create in both panels persists tracks & MIDI clips across reload @web', [
    'pluginHost:generateWithLLM', 'pluginHost:generateWithLLMTools', 'pluginHost:postProcessMidi',
  ]],
  ['web-actions', "what the AI read from a scene's words is kept with the scene, also after a reload @web", [
    'projectBinding.saveSceneExtractionAudit',
  ]],
  ['second-scene', 'second-scene: a part goes to the scene it was made for, also when the musician goes to another one meanwhile @web', [
    'pluginHost:inThisScene',
  ]],
  ['account-create', 'account-create: the model hears what kind of sound a synth part asks for, and the page API gets its answer @web', [
    'gateway.geminiChatCompletion', 'pluginHost:classifyPresetCategory',
  ]],
  ['account-create', 'account-create: Stop cuts the request to the model off, and the track keeps its notes @web', ['pluginHost.stopGeneration']],
  ['web-actions', 'master effects: Refresh in the drawer lists the effects again, and one of them can be added @web', [
    'masterMonitor.rescanAvailableFx',
  ]],
  ['web-actions', "a scene's own meter on the page moves while the scene plays, and rests when the page lets it go @web", [
    'scene.acquireLevelStream', 'scene.releaseLevelStream',
  ]],
  ['web-metronome', 'web-metronome: off by default, switched by the page API and by the button, kept across a reload', [
    'pluginHost:setMetronome',
  ]],
  ['web-transition-button', 'web-transition-button: no button on Web, and a transition scene of a song shows and is kept @web', ['projectBinding.createTransitionScene']],
  ['web-actions', 'a song renamed in the menu keeps its tracks and its place in the list, also after a reload @web', ['binding.renameProject']],
  ['web-actions', 'an exported song file opens as the same song: its scenes, their chords, and the notes @web', ['binding.exportSasplayFile']],
  ['web-actions', 'audio to rest, never while a song plays @web', ['deck.releaseAudioFocus']],
  ['web-actions', 'a panel opens the sounds of the synth for the track it names, and closes them @web', [
    'pluginHost:hideInstrumentEditor', 'pluginHost:showInstrumentEditor',
  ]],
  ['web-actions', 'service is kept, heard on a track, and there after a reload @web', ['pluginHost:generateAudioTexture']],
];

/** The actions no such test sees, each with why it matters. This only gets shorter: see UNSEEN_COUNT. */
const UNSEEN: Readonly<Record<string, readonly string[]>> = {
  'answers "no" and the page does the edit itself, which is what a browser needs': ['editMenu.native'],
};
/** Lower it with every name that leaves UNSEEN. Raising it needs a reason that a reviewer accepts. */
const UNSEEN_COUNT = 1;

/** What a call's own code does: `refuses` (in words), `fixed` (always "it worked", see webFixedAnswers.test.ts) or `other`. */
function kind(call: unknown): 'refuses' | 'fixed' | 'other' {
  const text = String(call).replace(/\s+/g, ' ');
  if (/unsupportedOnWebResult|unsupported: true/.test(text)) return 'refuses';
  return /^(async )?\([^()]*\) => (\{ \}|\(\{ success: true[^(){}]*\}\))$/.test(text) ? 'fixed' : 'other';
}

/** The panel calls that Web refuses or that have nothing to do; webPanelCalls.test.ts holds them to it. */
const PANEL_REFUSED = new Set([...WEB_REFUSED_CALLS, ...WEB_CALLS_PANELS_LACK, ...WEB_CALLS_REFUSED_BY_THEIR_FAMILY, ...Object.keys(WEB_CALLS_THAT_MAY_BE_EMPTY)]
  .filter((name) => name !== 'setTrackDrumKit') // Works for every drum sound the page has.
  .map((name) => `pluginHost:${name}`));

describe('every action on Web has a test that sees its effect, or is listed as unseen', () => {
  const seen = SEEN.flatMap(([, , actions]) => actions);
  const unseen = Object.values(UNSEEN).flat();
  const listed = [...seen, ...unseen];
  const app = declaredMethods().filter((name) => !name.includes('(type ') && isAction(name));
  const panel = declaredMethods('PluginHost', 'shared/types/plugin-sdk.types.ts')
    .filter((name) => !name.includes('(type ')).map((name) => `pluginHost:${name}`).filter((name) => isAction(name) && !PANEL_REFUSED.has(name));
  const kinds = new Map<string, ReturnType<typeof kind>>();

  beforeAll(() => {
    const api = loadBrowserShim<Record<string, unknown>>();
    for (const name of app) {
      const call = name.split('.').reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], api);
      if (typeof call === 'function') kinds.set(name, kind(call)); // A missing one is in webAppApiContract.test.ts.
    }
  });

  it('finds the actions, and tells a refusal and a fixed answer from the rest', () => {
    expect(app.length).toBeGreaterThan(150);
    expect(panel.length).toBeGreaterThan(40);
    expect(kinds.get('scene.setLevel')).toBe('other');
    expect(kinds.get('binding.exportSceneToAbleton')).toBe('refuses');
    expect(kinds.get('synthTrack.loadToEngine')).toBe('fixed');
    expect(kinds.get('window.close')).toBe('fixed');
  });

  it('has no action that is in no list', () => {
    const here = [...app.filter((name) => kinds.get(name) === 'other'), ...panel];
    expect(here.filter((name) => !listed.includes(name))).toEqual([]);
  });

  it('lists nothing twice, nothing that is refused or fixed, and nothing that is gone', () => {
    expect(listed.filter((name, i) => listed.indexOf(name) !== i)).toEqual([]);
    expect(listed.filter((name) => !panel.includes(name) && kinds.get(name) !== 'other')).toEqual([]);
  });

  it('never gets longer', () => expect(unseen).toHaveLength(UNSEEN_COUNT));

  it.each(SEEN.map(([spec, title]) => [spec, title]))('%s still has the test "%s"', (spec, title) => {
    const file = path.join(TESTS, 'e2e-web', `${spec}.spec.ts`);
    const text = fs.readFileSync(file, 'utf8');
    // A spec that runs the shared flows takes its titles from them.
    const flows = [...text.matchAll(/from '\.\.\/(flows\/[\w-]+)'/g)].map((m) => fs.readFileSync(path.join(TESTS, `${m[1]}.ts`), 'utf8'));
    expect([text, ...flows].some((source) => source.includes(title))).toBe(true);
    expect(text).not.toMatch(/\btest\.(skip|fixme|only)\(\s*['"`]/);
  });
});
