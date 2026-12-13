/**
 * Shared utility for resolving a scene's display name.
 *
 * Fallback order: displayName → name (6-char prefix).
 * Never falls back to `id` (full UUID).
 */

interface SceneNameSource {
  name: string;
  displayName?: string | null;
}

/**
 * Returns the best human-readable name for a scene.
 *
 * @param scene - Object with at least `name` and optional `displayName`
 * @returns The displayName if set, otherwise the short system name
 */
export function getSceneDisplayName(scene: SceneNameSource): string {
  return scene.displayName || scene.name;
}
