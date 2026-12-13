/**
 * The public share page (J18): anyone with the link hears the LATEST synced
 * mix of one desktop arrangement — the desktop master when uploaded, else the
 * preview, labelled — and nothing else. No sign-in; the owner can revoke it.
 */
import { useMemo } from 'react';
import { useParams } from 'react-router-dom';

import { usePublicShare } from '../api';
import { MixPlayer } from '../components/MixPlayer';
import { createPlaybackPositionStore } from '../lib/playbackPosition';
import { sharedMixFailure } from '../lib/shareLink';

export function SharedMixPage(): JSX.Element {
  const { token = '' } = useParams<{ token: string }>();
  const shared = usePublicShare(token);
  const positionStore = useMemo(() => createPlaybackPositionStore(), []);
  if (shared.isLoading) return <p className="status">Loading…</p>;
  if (shared.error || !shared.data) {
    const failure = sharedMixFailure(shared.error);
    return (
      <div className="page shared-mix">
        <p className="status">{failure.text}</p>
        {failure.kind === 'retry' && (
          <button type="button" onClick={() => void shared.refetch()}>
            Try again
          </button>
        )}
      </div>
    );
  }
  const mix = shared.data;
  return (
    <div className="page shared-mix">
      <h1>{mix.title ?? 'Untitled arrangement'}</h1>
      {mix.project_title && <p className="project-facts">{mix.project_title}</p>}
      <MixPlayer
        draft={{
          // The binding key: a new synced mix behind the same link rebinds the audio.
          draft_id: `${token}:${mix.updated_at ?? ''}`,
          playback: mix.playback,
          audio_url: mix.audio_url,
          peaks_url: mix.peaks_url,
          duration_seconds: mix.duration_seconds ?? null,
          master_report: mix.master_report ?? null,
        }}
        positionStore={positionStore}
      />
      {mix.updated_at && <p className="status">Last synced {new Date(mix.updated_at).toLocaleString()}</p>}
    </div>
  );
}
