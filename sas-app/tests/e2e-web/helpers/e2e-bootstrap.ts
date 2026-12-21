/**
 * Shared bootstrap helpers for dual-target Web Studio & Electron E2E specs.
 * Re-exports canonical helpers from `./studio-harness` to avoid duplication.
 */
export {
  WEB_LAB_URL,
  enableE2ETestMode,
  dismissProjectModal,
  bootstrapWorkstation,
} from './studio-harness';
