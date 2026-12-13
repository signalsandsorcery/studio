import { registerAnalyticsHandlers } from './handlers/analytics';
import { registerEngineControlHandlers } from './handlers/engine-control';
import { registerPackHandlers } from './handlers/packs';
import { registerUserSampleHandlers } from './handlers/user-samples';
import { registerContractAndBulkHandlers } from './handlers/contract-and-bulk';
import { registerSampleLibraryHandlers } from './handlers/sample-library';
import { registerProjectBindingHandlers } from './handlers/project-binding';
import { registerAudioTrackHandlers } from './handlers/audio-track';
import { registerSetupSystemHandlers } from './handlers/setup-system';
import { registerEngineLoadHandlers } from './handlers/engine-load';

// resetLoadToEngineState / getTrackLoadingState now live with the engine-load
// handlers; re-exported here so ipc.ts (which imports them from './setup-handlers')
// keeps working unchanged.
export { resetLoadToEngineState, getTrackLoadingState, getActiveSceneLoadingState } from './handlers/engine-load';

/**
 * Registers every "setup" IPC namespace. Now a thin façade: each namespace was
 * carved out of the original 7.4k-line god file into a focused handlers/ module
 * (god-file split W8). Production calls this exactly once (index.ts), and each
 * registerX module owns its own channels, so the old hand-maintained
 * SETUP_HANDLERS removeHandler() pre-pass (which had drifted ~48 channels out of
 * date) is gone.
 */
export function registerSetupHandlers() {
  // Environment / setup handlers (dialogs, sound settings, Surge XT, presets, installers)
  registerSetupSystemHandlers();

  // project-binding:* handlers (track/scene CRUD, MIDI/preset/tempo persistence)
  registerProjectBindingHandlers();

  // Engine-load handlers: deck-assignment + synth/audio/transition/sample
  // load-to-engine + render/export (share the engine-load closure state).
  registerEngineLoadHandlers();


  // Audio Track handlers (Migration 009)
  registerAudioTrackHandlers();


  // Analytics handlers - allow renderer to track events
  registerAnalyticsHandlers();

  // Audio Engine handlers (the legacy engine) + engine-state handlers
  registerEngineControlHandlers();

  // Sample Library Handlers (Migration 026)
  registerSampleLibraryHandlers();


  // Performance Deck handlers (Loop-B queue + musical position)

  // Sample-pack + versioned-pack download handlers
  registerPackHandlers();

  // User-imported sample library (Local Samples — import/manage user packs)
  registerUserSampleHandlers();

  // AI-powered generation handlers (contract-prompt:generate + bulk-add:generate)
  registerContractAndBulkHandlers();
}