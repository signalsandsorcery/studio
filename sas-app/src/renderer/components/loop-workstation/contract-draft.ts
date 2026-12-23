/** What a musician typed in the Contract field and has not sent: it comes back after a crash, a reload or a look at another scene. */
const KEY = 'sas-contract-draft';

/** One draft is kept, the last one typed. An empty field takes away its own only, and while the project is not known nothing changes. */
export function keepContractDraft(projectId: string | null, sceneId: string | null, text: string): void {
  try {
    if (!projectId || !sceneId) return;
    if (text.trim()) localStorage.setItem(KEY, JSON.stringify({ projectId, sceneId, text }));
    else if (contractDraftOf(projectId, sceneId) !== null) localStorage.removeItem(KEY);
  } catch { /* Storage is full or refused: the field works as before, without a draft. */ }
}

export function contractDraftOf(projectId: string | null, sceneId: string | null): string | null {
  try {
    const draft: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (!projectId || !sceneId || !draft || typeof draft !== 'object') return null;
    if (!('projectId' in draft && 'sceneId' in draft && 'text' in draft)) return null;
    return draft.projectId === projectId && draft.sceneId === sceneId && typeof draft.text === 'string' ? draft.text : null;
  } catch {
    return null;
  }
}

let savingAs = false;
/**
 * Saves the song under a new name. It gets another id by that, on Desktop and on Web, but it is the same song: unsent words go with
 * it. The page may show the new id a little after the save has answered.
 */
export async function keepingWords<T extends { success: boolean }>(saveAs: () => Promise<T>): Promise<T> {
  savingAs = true;
  let saved = false;
  try {
    const answer = await saveAs();
    saved = answer.success;
    return answer;
  } finally {
    if (saved) setTimeout(() => { savingAs = false; }, 5000);
    else savingAs = false;
  }
}

/** True once for each such save. */
export function savedUnderNewName(): boolean {
  const was = savingAs;
  savingAs = false;
  return was;
}
