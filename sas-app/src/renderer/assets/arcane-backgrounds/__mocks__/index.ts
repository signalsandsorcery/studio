/**
 * Jest mock for arcane-backgrounds module.
 * Provides test image URLs since import.meta.glob is Vite-only.
 */
export const ARCANE_BACKGROUNDS: readonly string[] = [
  'url("test-arcane-1.png")',
  'url("test-arcane-2.png")',
  'url("test-arcane-3.png")',
  'url("test-arcane-4.png")',
  'url("test-arcane-5.png")',
];
