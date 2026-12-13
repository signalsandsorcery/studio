/**
 * useProjectSaveProgress — subscribes to `.sas` document-write progress
 * broadcasts (`project:save-progress`, pushed by the main process from
 * exportProject) and exposes whether a save is currently writing to disk.
 *
 * Drives the blocking ProjectSaveProgressModal; also usable to guard save
 * gestures against re-entry. Safe when `window.electronAPI` is undefined
 * (storybook / jsdom without the preload bridge) — it stays idle forever.
 */

import { useEffect, useState } from 'react';

export interface ProjectSaveProgressState {
  /** True while a `.sas` document write is in flight in the main process. */
  saving: boolean;
  /** Path being written; kept after the save lands so linger UIs can show it. */
  filePath: string | null;
}

type SaveProgressEvent = { active: boolean; projectId?: string; filePath?: string };

interface ElectronAPISurface {
  binding?: {
    onSaveProgress?: (callback: (data: SaveProgressEvent) => void) => () => void;
  };
}

function readElectronAPI(): ElectronAPISurface | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { electronAPI?: ElectronAPISurface }).electronAPI ?? null;
}

export function useProjectSaveProgress(): ProjectSaveProgressState {
  const [state, setState] = useState<ProjectSaveProgressState>({
    saving: false,
    filePath: null,
  });

  useEffect(() => {
    const subscribe = readElectronAPI()?.binding?.onSaveProgress;
    if (!subscribe) return;
    const cleanup = subscribe((ev: SaveProgressEvent) => {
      setState((prev) => ({
        saving: ev.active,
        filePath: ev.filePath ?? prev.filePath,
      }));
    });
    return () => { cleanup(); };
  }, []);

  return state;
}
