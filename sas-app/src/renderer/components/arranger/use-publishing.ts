/** What the Publish dialog works with: Web's own, or Desktop's bridge, which takes no signal for Cancel. */
import { useMemo } from 'react';
import type { SongPublishBridge, SongPublishing } from '../../../shared/types/song-publish.types';

export const overBridge = ({ context, state, takeDown, updateGlyphs, start, stop, onProgress }: SongPublishBridge): SongPublishing => ({
  context, state, takeDown, updateGlyphs,
  publish: async (request, progress, signal) => {
    const cancel = (): void => void stop();
    const quiet = onProgress(({ percent, message }) => progress(percent, message));
    signal.addEventListener('abort', cancel);
    try {
      return await start(request);
    } finally {
      quiet();
      signal.removeEventListener('abort', cancel);
    }
  },
});

export function usePublishing(): SongPublishing | undefined {
  const { publishing, publish } = window.electronAPI?.arrangement ?? {};
  return useMemo(() => publishing ?? (publish && overBridge(publish)), [publishing, publish]);
}
