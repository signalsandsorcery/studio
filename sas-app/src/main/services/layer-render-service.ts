/**
 * Per-layer render options.
 *
 * The per-layer stem renderer that lived here (its service, engine adapter and `layer_stems` cache, all on the
 * retired music DB, D-672) has no caller left: the core transition and export paths replaced it. What remains is
 * the plugin-restore flag set the S-389 eval recipes (mir/eval-render.ts) render with.
 */

// Plugin-restore flags for per-layer rendering. They mirror the production scene-render path: without them,
// MIDI-driven synth tracks (Surge XT etc.) render as silence.
export const PER_LAYER_RENDER_OPTIONS = {
  restorePluginState: true,
  initDelayMs: 500,
  pumpMessageLoop: true,
  messageLoopMs: 300,
} as const;
