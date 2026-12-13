/** Declared D27 app data: scene-owned, versioned, undoable, never scene metadata. */
export const CORE_SCENE_CONTRACT_KEY = 'app/scene-contract';
export interface CoreSceneContractV1 { version: 1; prompt: string }
export function coreSceneContractValue(value: unknown): CoreSceneContractV1 | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || typeof v.prompt !== 'string' || !v.prompt.trim()) return null;
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 1024 * 1024) return null;
  return { version: 1, prompt: v.prompt };
}
