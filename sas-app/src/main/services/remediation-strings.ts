/**
 * Canonical remediation copy keyed by `RemediationCategory`.
 *
 * Extracted from `next-steps-engine.ts` so the strings live in one
 * data-driven map instead of a giant inline record on the factory
 * function. Lets future i18n / per-surface adjustments swap this file
 * without touching the factory logic, and keeps the factory's
 * responsibility narrow (lookup + override-merge).
 *
 * Add a new category here AND in `RemediationCategory`
 * (`shared/types/tool-result.ts`). The `next-steps-engine` unit tests
 * round-trip every category through `mkRemediation` so a missed entry
 * surfaces immediately.
 */

import type { Remediation, RemediationCategory } from '../../shared/types/tool-result';

export const REMEDIATION_STRINGS: Record<RemediationCategory, Omit<Remediation, 'category'>> = {
  no_project_bound: {
    reason: 'No project is bound to the assistant.',
    fix: 'Call create_project to make and bind a fresh project, then retry. (If the user wants to switch to an existing project instead, ask them to open it in the UI — there is no switch_project tool yet.)',
    cli: 'sas run create_project -p name="My Set"',
    mcp: { tool: 'create_project', args: { name: 'My Set' } },
  },
  no_active_scene: {
    reason: 'A project is bound but no scene is active.',
    fix: 'Create a scene or activate an existing one.',
    cli: 'sas scene create "Verse"',
    mcp: { tool: 'scene_create', args: { name: 'Verse' } },
  },
  scene_not_found: {
    reason: "The scene id or name didn't resolve.",
    fix: 'List scenes and retry with a valid id.',
    cli: 'sas scene list',
    mcp: { tool: 'scene_get_all', args: {} },
  },
  track_not_found: {
    reason: "The track id or name didn't resolve.",
    fix: "List tracks in the active scene and retry with one of those names or ids.",
    cli: 'sas run dsl_list_tracks',
    mcp: { tool: 'dsl_list_tracks', args: {} },
  },
  engine_unreachable: {
    reason: "The audio engine isn't responding.",
    fix: 'Check engine status and restart if needed.',
    cli: 'sas engine status',
  },
  engine_feature_unavailable: {
    reason: "The running audio engine doesn't support this operation.",
    fix: "Don't retry: this engine build has no such feature, so the same call fails the same way. Tell the user it needs a newer engine, or use another way to reach the goal.",
    cli: 'sas engine status',
  },
  validation_failed: {
    reason: 'One or more parameters are out of range or the wrong type.',
    fix: 'Fix the parameter and retry. See the error text for which field failed.',
  },
  transition_render_in_progress: {
    reason: 'A transition render job is already running for this pair.',
    fix: 'Wait for the running job to finish, or cancel it.',
    cli: 'sas run list_jobs -p status=running',
    mcp: { tool: 'list_jobs', args: { status: 'running' } },
  },
  // S-255 (D-104): a freeze operation blocks every Play path until its last track ends.
  freeze_in_progress: {
    reason: 'Tracks are being frozen: playback stays blocked until the whole freeze completes or fails.',
    fix: 'Wait for the freeze to finish, then make the same call again. Nothing was started or changed.',
  },
  // S-333 (S-241): the engine refuses every start while a scene render runs — busy, not broken.
  render_in_progress: {
    reason:
      'Audio is rendering right now (a freeze, an export, a preview or a stem), so nothing can start playing until it finishes. Nothing was started or changed.',
    fix: 'Wait a few seconds, then make the same call again.',
  },
  sample_not_found: {
    reason: "The sample id or name didn't match the library.",
    fix: 'Search the library or import the sample first.',
    cli: 'sas sample search <keyword>',
    mcp: { tool: 'search_samples', args: { query: '<keyword>' } },
  },
  fs_path_invalid: {
    reason: 'The output or input path is missing, unreadable, or its parent does not exist.',
    fix: "Use an absolute path whose parent directory exists.",
  },
  unsupported_value: {
    reason: "The provided value isn't supported.",
    fix: 'See the error text for the allowed set and retry with one of those values.',
  },
  clarification_needed: {
    reason: 'The request maps to multiple valid actions.',
    fix: 'Pick one of the offered options to proceed.',
  },
  transition_not_found: {
    reason: "The transition id or scene pair didn't resolve.",
    fix: 'List existing transitions or create one between two scenes.',
    cli: 'sas run scene_get_all',
    mcp: { tool: 'scene_get_all', args: {} },
  },
  plugin_not_enabled: {
    reason: 'The plugin is not enabled in this project.',
    fix: 'Enable the plugin from the plugin manager or via CLI.',
    cli: 'sas plugin list',
    mcp: { tool: 'plugin_list', args: {} },
  },
  sample_lib_not_indexed: {
    reason: 'The sample library has not been indexed yet.',
    fix: 'Import or sync the sample library before searching it.',
    cli: 'sas run library_sync',
    mcp: { tool: 'library_sync', args: {} },
  },
  deck_busy: {
    reason: 'The target deck is currently in use or transitioning.',
    fix: 'Stop the deck, wait for the current operation, or pick the other deck.',
    cli: 'sas run dsl_stop',
    mcp: { tool: 'dsl_stop', args: {} },
  },
  concurrent_mutation_rejected: {
    reason: 'Another mutation already changed this resource since you read it.',
    fix: 'Re-read the latest state and retry the change.',
    cli: 'sas inspect project',
    mcp: { tool: 'sas_inspect_project', args: {} },
  },
  approval_denied: {
    reason: 'The user declined approval for this irreversible operation.',
    fix: 'Do not retry the same call. Ask the user how they want to proceed, or choose a reversible alternative (checkpoint + undoable edit).',
  },
  approval_required: {
    reason: 'This operation cannot be undone and needs approval, but no app window is attached to ask the user.',
    fix: 'Do not retry unchanged: open the app and approve, or re-run with the app window visible. Tell the user what needs approving.',
  },
  consent_denied: {
    reason: 'The user declined consent for this filesystem/shell operation.',
    fix: 'Do not retry the same call. Ask the user how to proceed, or pick an approach that stays inside the app.',
  },
  ui_unavailable: {
    reason: "The app's window is not available to perform this on screen (headless, closed, or still booting).",
    fix: 'Run S&S with its window open, or use the equivalent non-UI tool (the ui_* description names it).',
  },
  audio_device_unavailable: {
    reason: 'An audio device is missing or could not be opened.',
    fix: 'Tell the user what the message says: connect or free the device, or choose another in Settings → Audio, then retry. Restarting the engine does not help.',
    cli: 'sas run audio_list_input_devices',
    mcp: { tool: 'audio_list_input_devices', args: {} },
  },
  unknown: {
    reason: 'An unexpected error occurred.',
    fix: 'Check the error message for details.',
  },
};

/**
 * Build a structured `Remediation` from the canonical taxonomy. Any field
 * passed in `overrides` replaces the canonical version — used to inject
 * tool-specific context (e.g. "Scene 'Verse' has no tracks" instead of the
 * generic "No active scene").
 *
 * Strings live in `remediation-strings.ts` so future i18n / per-surface
 * adjustments swap one file without touching this factory.
 */
export function mkRemediation(
  category: RemediationCategory,
  overrides?: Partial<Omit<Remediation, 'category'>>
): Remediation {
  const base = REMEDIATION_STRINGS[category];
  return { category, ...base, ...overrides };
}
