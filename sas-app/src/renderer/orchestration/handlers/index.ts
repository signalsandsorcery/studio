/**
 * Built-in handler registry — maps every first-party domain event type
 * to its handler. The orchestrator merges this with any plugin-registered
 * handlers at runtime.
 */

import type { Handler } from '../types';
import type { DomainEventType } from '../../../shared/types/domain-events';

import {
  handleSceneCreated,
  handleSceneActivated,
  handleSceneDeleted,
  handleSceneQueued,
  handleSceneMuteChanged,
  handleSceneLevelChanged,
  handleSceneBarsChanged,
  handleSceneTimeSignatureChanged,
  handleSceneMusicalContextChanged,
  handleTrackSceneChanged,
} from './scene-handlers';

import {
  handleTrackCreated,
  handleTrackDeleted,
  handleTrackVolumeChanged,
  handleTrackPanChanged,
  handleTrackMuteChanged,
  handleTrackSoloChanged,
  handleTrackRenamed,
  handleTrackInstrumentChanged,
  handleTrackFxChanged,
  handleTrackFxChainLoaded,
  handleTrackMidiGenerated,
  handleTrackMidiWritten,
} from './track-handlers';

import {
  handleBpmChanged,
  handleTransportPlay,
  handleTransportStop,
  handleDeckSceneLoaded,
  handleDeckPlay,
  handleDeckStop,
  handleDeckStateChanged,
} from './transport-handlers';

import {
  handleSampleImported,
  handleSampleTrackCreated,
  handleProjectCreated,
  handleProjectSwitched,
  handleProjectSaved,
  handleProjectExported,
  handleProjectImported,
  handleProjectClosed,
  handleProjectDeleted,
  handleAudioRoutingApplied,
  handlePluginEnabled,
  handlePluginDisabled,
  handlePluginDataChanged,
  handlePresetLoaded,
  handleCoreDocumentChanged,
} from './misc-handlers';

import { handleWorkflowCompleted } from './workflow-handlers';

/**
 * The built-in handler map. Keys cover every `DomainEventType`. The
 * `Partial` type lets us add new event types incrementally without
 * blocking compilation, but a runtime test asserts the table is
 * complete (see UIOrchestrator.test.tsx).
 */
export const BUILTIN_HANDLERS: Partial<Record<DomainEventType, Handler>> = {
  'scene:created': handleSceneCreated as Handler,
  'scene:activated': handleSceneActivated as Handler,
  'scene:deleted': handleSceneDeleted as Handler,
  'scene:queued': handleSceneQueued as Handler,
  'scene:mute-changed': handleSceneMuteChanged as Handler,
  'scene:level-changed': handleSceneLevelChanged as Handler,
  'scene:bars-changed': handleSceneBarsChanged as Handler,
  'scene:time-signature-changed': handleSceneTimeSignatureChanged as Handler,
  'scene:musical-context-changed': handleSceneMusicalContextChanged as Handler,
  'track:scene-changed': handleTrackSceneChanged as Handler,
  'track:created': handleTrackCreated as Handler,
  'track:deleted': handleTrackDeleted as Handler,
  'track:volume-changed': handleTrackVolumeChanged as Handler,
  'track:pan-changed': handleTrackPanChanged as Handler,
  'track:mute-changed': handleTrackMuteChanged as Handler,
  'track:solo-changed': handleTrackSoloChanged as Handler,
  'track:renamed': handleTrackRenamed as Handler,
  'track:instrument-changed': handleTrackInstrumentChanged as Handler,
  'track:fx-changed': handleTrackFxChanged as Handler,
  'track:fx-chain-loaded': handleTrackFxChainLoaded as Handler,
  'track:midi-generated': handleTrackMidiGenerated as Handler,
  'track:midi-written': handleTrackMidiWritten as Handler,
  'bpm:changed': handleBpmChanged as Handler,
  'transport:play': handleTransportPlay as Handler,
  'transport:stop': handleTransportStop as Handler,
  'deck:scene-loaded': handleDeckSceneLoaded as Handler,
  'deck:play': handleDeckPlay as Handler,
  'deck:stop': handleDeckStop as Handler,
  'deck:state-changed': handleDeckStateChanged as Handler,
  'sample:imported': handleSampleImported as Handler,
  'sample-track:created': handleSampleTrackCreated as Handler,
  'project:created': handleProjectCreated as Handler,
  'project:switched': handleProjectSwitched as Handler,
  'project:saved': handleProjectSaved as Handler,
  'project:exported': handleProjectExported as Handler,
  'project:imported': handleProjectImported as Handler,
  'project:closed': handleProjectClosed as Handler,
  'project:deleted': handleProjectDeleted as Handler,
  'audio-routing:applied': handleAudioRoutingApplied as Handler,
  'plugin:enabled': handlePluginEnabled as Handler,
  'plugin:disabled': handlePluginDisabled as Handler,
  'plugin:data-changed': handlePluginDataChanged as Handler,
  'preset:loaded': handlePresetLoaded as Handler,
  'workflow:completed': handleWorkflowCompleted as Handler,
  'core:document-changed': handleCoreDocumentChanged as Handler,
};
