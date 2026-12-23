/** What a musician typed in the Contract field and has not sent: it comes back after a crash, a reload or a look at another scene. */
const KEY = 'sas-contract-draft';

/** One draft is kept, the last one typed. An empty field keeps none. */
export function keepContractDraft(projectId: string | undefined, sceneId: string | null, text: string): void {
  try {
    if (projectId && sceneId && text.trim()) localStorage.setItem(KEY, JSON.stringify({ projectId, sceneId, text }));
    else localStorage.removeItem(KEY);
  } catch { /* Storage is full or refused: the field works as before, without a draft. */ }
}

export function contractDraftOf(projectId: string | undefined, sceneId: string | null): string | null {
  try {
    const draft: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (!projectId || !sceneId || !draft || typeof draft !== 'object') return null;
    if (!('projectId' in draft && 'sceneId' in draft && 'text' in draft)) return null;
    return draft.projectId === projectId && draft.sceneId === sceneId && typeof draft.text === 'string' ? draft.text : null;
  } catch {
    return null;
  }
}
