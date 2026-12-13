/**
 * Shared module-level constants for LoopProjectService and its method-group
 * mixins (god-file split W8). Lives in its own file so the mixins can import it
 * without a value-level cycle back through loop-project-service.ts.
 */

/** Debug flag - set to true to enable verbose logging */
export const DEBUG_LOOP_PROJECT_SERVICE = false;

// The loop project is not persisted: these stay no-op stubs. (The main-process swap-in required
// music-engine/loop-workstation-store, a module that no longer exists; nothing in main loads this file.)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const saveLoopProject: any = () => DEBUG_LOOP_PROJECT_SERVICE && console.warn('[LoopProjectService] Database not available in renderer');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const loadLoopProject: any = () => null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const getAllLoopProjects: any = () => [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const deleteLoopProject: any = () => false;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const loopProjectExists: any = () => false;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const updateLoopProjectMetadata: any = () => null;

