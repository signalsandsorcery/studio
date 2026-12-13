/**
 * Arcane background images for accordion sections.
 *
 * DROP IMAGES INTO THE `images/` DIRECTORY — they are auto-discovered at build time.
 *
 * Image Specs:
 *   Format:     PNG (preferred, supports transparency) or WebP
 *   Dimensions: 1024x1024 px (square — centered with cover, edges extend off-screen)
 *   Style:      White or light artwork on a TRANSPARENT background
 *   File size:  Under 500 KB per image
 *   Naming:     Any filename (e.g. arcane-01.png, eye-of-providence.png)
 *
 * Why transparent background?
 *   The images render at ~3.5% opacity with mix-blend-mode: screen over the dark UI.
 *   Dark/black pixels become invisible; light/white pixels glow faintly.
 *   Transparent background = clean result. Opaque black background also works.
 *
 * Add as many images as you like. The app shuffles them and assigns
 * one per accordion section per session.
 */

// Vite auto-discovers all images in ./images/ at build time.
// Each entry resolves to a hashed asset URL (e.g. /assets/arcane-01-a1b2c3.png).
const imageModules = import.meta.glob<{ default: string }>(
  './images/*.{png,webp,jpg,jpeg}',
  { eager: true }
);

/**
 * Pool of all available arcane background image URLs (CSS-ready).
 * Empty array if no images are present — the UI falls back to plain black.
 */
export const ARCANE_BACKGROUNDS: readonly string[] = Object.values(imageModules).map(
  (mod: { default: string }): string => `url("${mod.default}")`
);
