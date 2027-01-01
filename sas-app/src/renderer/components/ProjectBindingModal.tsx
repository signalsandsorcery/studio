/**
 * Project Binding Modal
 *
 * Shown while no project can be worked on:
 * - no project open: the Project Selector;
 * - the open project's engine is down: "Audio Engine Not Connected".
 *
 * S-591C removed the legacy strict-binding modes (bind prompt, awaiting save, project not found) and the
 * "Choose Different Project" unbind: they could only reach the retired music database (D-672).
 */

import React from 'react';
import { useBinding, BindingState, BoundProjectInfo } from '../contexts/BindingContext';
import { ProjectSelector } from './ProjectSelector';
import { useArcaneBackgrounds } from '../hooks/useArcaneBackgrounds';
import { isBrowserShimActive } from '../services/browserModeAuth';

/**
 * Modal mode based on binding state
 */
export type ModalMode =
  | 'disconnected'   // Audio engine not connected
  | 'select';        // Project selector (unbound, show list of projects)

interface ProjectBindingModalProps {
  /** Force a specific mode (optional, auto-detected from binding state if not provided) */
  mode?: ModalMode;

  /** Callback when binding succeeds */
  onBindSuccess?: () => void;
}

/**
 * Modal content for "Audio Engine Disconnected" scenario
 */
function DisconnectedContent({
  boundProject,
  onOpenProject,
  isLoading
}: {
  boundProject: BoundProjectInfo | null;
  onOpenProject: () => void;
  isLoading: boolean;
}): React.ReactElement {
  const projectName = boundProject?.projectName || 'Unknown';

  return (
    <div className="binding-modal-content disconnected">
      <h2>Audio Engine Not Connected</h2>

      <div className="binding-modal-body">
        <p>Bound project:</p>
        <div className="project-info">
          <span className="project-icon">📁</span>
          <span className="project-name">{projectName}</span>
        </div>
      </div>

      <div className="binding-modal-actions">
        <button
          className="btn btn-primary"
          onClick={onOpenProject}
          disabled={isLoading}
        >
          {isLoading ? 'Opening...' : 'Open Project'}
        </button>
      </div>
    </div>
  );
}

/**
 * Determine modal mode from binding state: the Project Selector when no project is open.
 */
function getModeFromState(state: BindingState): ModalMode | null {
  switch (state) {
    case 'BOUND_CONNECTED':
      return null; // No modal needed
    case 'UNBOUND':
      // Show project selector when unbound (whether connected or not)
      return 'select';
    case 'BOUND_DISCONNECTED':
      return 'disconnected';
    default:
      return null;
  }
}

/**
 * Project Binding Modal Component
 */
export function ProjectBindingModal({
  mode: forcedMode,
  onBindSuccess
}: ProjectBindingModalProps): React.ReactElement | null {
  const {
    state,
    boundProject,
    isLoading,
    launchBoundProject,
    refreshState
  } = useBinding();
  const { getBackgroundStyle } = useArcaneBackgrounds();

  // Determine mode
  const autoMode = getModeFromState(state);
  const mode = forcedMode || autoMode;

  // Don't show modal if no mode
  if (!mode) {
    return null;
  }

  // Handlers
  const handleOpenBound = async (): Promise<void> => {
    await launchBoundProject();
  };

  // Render appropriate content
  let content: React.ReactElement;

  switch (mode) {
    case 'disconnected':
      content = (
        <DisconnectedContent
          boundProject={boundProject}
          onOpenProject={handleOpenBound}
          isLoading={isLoading}
        />
      );
      break;

    case 'select':
      content = (
        <ProjectSelector
          onProjectBound={async () => {
            // Refresh binding state immediately after project is bound
            // This ensures the modal closes without waiting for the 5-second poll
            await refreshState();
            if (onBindSuccess) {
              onBindSuccess();
            }
          }}
          onProjectSwitched={(projectId: string) => {
            // Emit event for track reload (similar to WorkstationPage)
            console.log('[ProjectBindingModal] Project switched, triggering track reload for:', projectId);
            window.dispatchEvent(new CustomEvent('projectSwitched', { detail: { projectId } }));
          }}
        />
      );
      break;

    default:
      return null;
  }

  // The window has no frame on Windows and Linux: its own buttons, and signing in, stay in reach above the list.
  const underTitleBar = isBrowserShimActive(window.electronAPI) ? '' : ' !top-10';

  return (
    // S-609: ui_view_state lists this test id in `modals` (the Project Selector / engine-down step).
    <div className={`binding-modal-overlay${underTitleBar}`} data-testid="project-binding-modal" data-mode={mode} role="dialog" aria-modal="true" aria-label={mode === 'select' ? 'Select a project' : 'Audio engine not connected'}>
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          backgroundImage: (getBackgroundStyle('project-binding') as Record<string, string>)['--arcane-bg'] ?? 'none',
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          backgroundRepeat: 'no-repeat',
          opacity: 0.12,
        }}
      />
      <div className="binding-modal sas-modal-frame">
        {content}
      </div>
    </div>
  );
}

export default ProjectBindingModal;
