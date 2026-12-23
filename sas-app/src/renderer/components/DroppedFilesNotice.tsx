import { useEffect } from 'react';
import { useToast } from '../contexts/ToastContext';

const bringsFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') ?? false;

/** No part of Studio takes files that are dropped on it. This says so, and where to import them; a browser would open the file in place of Studio. */
export function DroppedFilesNotice(): null {
  const { showToast } = useToast();
  useEffect(() => {
    const over = (event: DragEvent): void => { if (bringsFiles(event)) event.preventDefault(); };
    const drop = (event: DragEvent): void => {
      if (!bringsFiles(event)) return;
      event.preventDefault();
      showToast({
        type: 'info',
        title: 'Files cannot be dropped here',
        message: 'A sound comes in with "From disk" in the Loops panel. Your own drums and instruments come in as a folder: Settings, Sample Library. A project opens with Open... in the project menu.',
        duration: 10_000,
      });
    };
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, [showToast]);
  return null;
}
