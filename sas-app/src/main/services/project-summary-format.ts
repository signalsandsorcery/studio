/** Pure summary prose over explicit facts. null history means unavailable, never empty. */
export interface SummaryFacts {
  project: { name: string; activeSceneId?: string | null; tempo?: number };
  state: { scenes: ReadonlyArray<{ id: string; name: string }> | null; tracks: ReadonlyArray<{ id: string; name: string }> | null };
  checkpoints: ReadonlyArray<{ name: string; created_at: string; created_by: string }> | null;
  verbosity: 'concise' | 'detailed';
}
export function formatProjectSummary({ project, state, checkpoints, verbosity }: SummaryFacts): string {
  const sceneCount = (state.scenes ?? []).length;
  const trackCount = (state.tracks ?? []).length;

  const sentences: string[] = [];
  sentences.push(
    `Project '${project.name}' has ${count(sceneCount, 'scene')} and ${count(trackCount, 'track')}.`
  );

  if (project.activeSceneId) {
    const activeScene = (state.scenes ?? []).find((s) => s.id === project.activeSceneId);
    if (activeScene) {
      sentences.push(`Active scene: '${activeScene.name}'.`);
    }
  } else if (sceneCount > 0) {
    sentences.push('No scene is active right now.');
  }

  if (project.tempo) {
    sentences.push(`Project tempo is ${project.tempo} BPM.`);
  }

  if (verbosity === 'detailed' && trackCount > 0) {
    const rosterSentences = renderTrackRoster(state.tracks ?? []);
    sentences.push(...rosterSentences);
  }

  if (checkpoints === null) {
    sentences.push('Checkpoint history is unavailable on this core.');
  } else if (checkpoints.length > 0) {
    const newest = checkpoints[0];
    sentences.push(
      `Most recent checkpoint: '${newest.name}' (${formatRelativeAge(newest.created_at)}, by ${newest.created_by}).`
    );
    if (verbosity === 'detailed' && checkpoints.length > 1) {
      sentences.push(`${checkpoints.length} checkpoints available — \`sas history list\` to inspect.`);
    }
  } else {
    sentences.push('No checkpoints yet — `sas apply` auto-creates one before any plan.');
  }

  const summary = sentences.join(' ');

  return summary;
}
function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * Render a one-line-per-bucket summary of track roles. We don't have role
 * info in `gatherCurrentState`'s slim track shape, so the detailed mode
 * lists track names grouped in chunks.
 */
function renderTrackRoster(tracks: ReadonlyArray<{ id: string; name: string }>): string[] {
  if (tracks.length === 0) return [];
  const names = tracks.map((t) => `'${t.name}'`).join(', ');
  return [`Tracks: ${names}.`];
}

function formatRelativeAge(isoDate: string): string {
  const then = Date.parse(isoDate);
  if (Number.isNaN(then)) return isoDate;
  const ageMs = Date.now() - then;
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}
