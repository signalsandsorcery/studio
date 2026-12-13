/** Core-only authority. Absence clears old text; an unreadable referenced value is not absence. */
export interface CoreSceneContractView {
  authority: 'core';
  session: string;
  status: 'absent' | 'unrequested' | 'loading' | 'ready' | 'missing' | 'invalid' | 'error';
  ref?: string;
  prompt: string | null;
}
