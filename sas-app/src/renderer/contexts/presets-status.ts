/**
 * S-702: ConnectionContext's preset status, read on mount AND again whenever main says the preset install finished.
 *
 * The startup install runs after the window opens, so a mount-only read on a fresh install saw "not installed"
 * forever; `isAllSystemsConnected` stayed false and every scene switch was refused until restart.
 */
import { useEffect, useRef, useState } from 'react';

export interface PresetsStatus {
  status: 'checking' | 'installed' | 'not_installed' | 'error';
  version?: string | null;
  path?: string;
  error?: string;
}

export function usePresetsStatus(): PresetsStatus {
  const [presetsStatus, setPresetsStatus] = useState<PresetsStatus>({ status: 'checking' });
  // Only the newest read may set the status: an older read answering late must not undo a newer one.
  const readSeq = useRef(0);

  useEffect(() => {
    let disposed = false;

    const checkPresetsInstallation = async (): Promise<void> => {
      const seq = ++readSeq.current;
      const isCurrent = (): boolean => !disposed && seq === readSeq.current;
      try {
        const result = await window.electronAPI.setup.checkPresets();
        if (!isCurrent()) return;
        if (result.installed) {
          setPresetsStatus({ status: 'installed', version: result.version, path: result.path });
        } else {
          setPresetsStatus({ status: 'not_installed', error: result.error });
        }
      } catch (error) {
        if (!isCurrent()) return;
        console.error('Failed to check presets installation:', error);
        setPresetsStatus({ status: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    };

    // Subscribe before the first read so an install finishing during it is not missed.
    const unsubscribe = window.electronAPI.setup.onPresetsStatusChanged?.(() => {
      void checkPresetsInstallation();
    });
    void checkPresetsInstallation();

    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  return presetsStatus;
}
