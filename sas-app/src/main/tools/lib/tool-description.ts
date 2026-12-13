/**
 * Tool-description validation.
 *
 * Enforces the 4-section template from Section 23.6 of the design doc:
 *
 *   {name}: {one-line summary}
 *
 *   WHEN TO USE: {scenarios that fit this tool}
 *   WHEN NOT TO USE: {scenarios where another tool fits, named explicitly}
 *   INPUTS: {parameter list with realistic example values}
 *   OUTPUTS: {shape of success/failure response, events that fire}
 *
 * The lint test in register-all-tools.test.ts iterates every registered tool
 * and fails the build if any description omits a required section.
 */

export interface ToolDescriptionValidation {
  valid: boolean;
  missingSections: string[];
  /** Helpful starter template the author can copy on failure. */
  template: string;
}

const REQUIRED_SECTIONS = [
  'WHEN TO USE',
  'WHEN NOT TO USE',
  'INPUTS',
  'OUTPUTS',
] as const;

type Section = (typeof REQUIRED_SECTIONS)[number];

/** Starter template to paste into a tool description. */
const STARTER_TEMPLATE = `{name}: {one-line summary}

WHEN TO USE: {scenarios that fit this tool}
WHEN NOT TO USE: {scenarios where another tool fits, named explicitly}
INPUTS: {parameter list with realistic example values}
OUTPUTS: {shape of success response, shape of failure response, what events fire}`;

/**
 * Tools that don't yet conform to the template. This bootstrap allowlist lets
 * us enforce the lint for new/pilot tools while incrementally migrating the
 * rest. Each entry should have a Jira-style reason noted here so the debt is
 * explicit.
 *
 * Reduce this list over time. Any tool NOT on it must pass the validator.
 */
const KNOWN_PENDING = new Set<string>([
  // EMPTY — every registered tool now conforms to the 4-section description
  // template (Section 23.6). The migration was completed in three sweeps:
  //
  //   - Phase 1a pilot (5): scene_create, scene_activate, dsl_track_create,
  //     dsl_set_track_fx (since removed), dsl_generate_midi
  //   - Phase 1d sweep #1 (10): dsl_play, dsl_stop, dsl_set_tempo,
  //     dsl_get_tempo_info, dsl_track_mute, dsl_track_solo, dsl_track_delete,
  //     scene_get_all, scene_delete, project_get_status
  //   - Phase 1d new tools (4, shipped with template): list_projects,
  //     get_musical_context, set_musical_context, set_scene_fx (since removed)
  //   - Phase 1d sweep #2 (8): scene_add_track, scene_set_mute,
  //     scene_get_tracks, scene_find_by_name, dsl_list_tracks,
  //     dsl_get_track_fx (since removed), dsl_generate_drums, dsl_load_fx_chain
  //   - Phase 1d sweep #3 (9 final, 2026-04-14): scene_move_track,
  //     scene_set_collapsed, scene_queue, dsl_get_random_fx_chain,
  //     dsl_get_preset_categories, rack_set_instrument, rack_apply_random_fx,
  //     CheckSurgeXTLoadable, export_audio (shipped with template)
  //
  // The description-lint test now fails for ANY new tool that doesn't
  // conform from day one. Add only if you have a deliberate reason to
  // defer — and commit to migrating promptly.
]);

export function isKnownPending(toolName: string): boolean {
  return KNOWN_PENDING.has(toolName);
}

/**
 * Validate a tool description against the template.
 *
 * Match rules:
 *   - Section header must appear at the start of a line (optional leading
 *     whitespace) and be followed by a colon.
 *   - Headers are case-insensitive.
 *   - Order is NOT enforced today — sections can appear in any order,
 *     only presence matters. (Rationale: minimizes churn on existing
 *     descriptions that are already close.)
 */
export function validateToolDescription(description: string): ToolDescriptionValidation {
  const missingSections: Section[] = [];

  for (const section of REQUIRED_SECTIONS) {
    if (!hasHeader(description, section)) {
      missingSections.push(section);
    }
  }

  return {
    valid: missingSections.length === 0,
    missingSections,
    template: STARTER_TEMPLATE,
  };
}

function hasHeader(description: string, section: Section): boolean {
  // ^\s* — optional leading whitespace at the start of a line
  // section — the exact header text
  // \s*:   — trailing colon, allowing whitespace before it
  // Flag m for multiline ^, i for case-insensitive
  const pattern = new RegExp(`^\\s*${escapeRegex(section)}\\s*:`, 'mi');
  return pattern.test(description);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
