/**
 * Goal → tool router for `sas plan <goal>` and `POST /api/v1/plan-for-goal`.
 *
 * v1 is intentionally a hardcoded keyword router rather than an LLM call.
 * Goals are matched against keyword lists; the first match wins. Returns
 * `null` when no rule fires — callers fall back to a generic "first turn"
 * chain (project_bound → scene_active → track_exists).
 *
 * Adding a goal: append to `GOAL_RULES`. Order matters — narrower rules
 * (with multi-keyword phrases) should come before broader catch-alls so
 * "transition to drop" doesn't match the bassline rule.
 */

interface GoalRule {
  keywords: readonly RegExp[];
  /** Tool whose prereq chain best previews the goal. */
  tool: string;
  /** Optional role hint for `track_role` / chain rendering. */
  role?: string;
}

const GOAL_RULES: readonly GoalRule[] = [
  // Phase 5C creative composites — narrower phrases first.
  // "Summarize the project" / "what's going on": read-only prose summary.
  {
    keywords: [/summari[sz]e/i, /\bsummary\b/i, /what['’]?s\s+(in|going)/i],
    tool: 'summarize_project',
  },
  // "Revise the bass" / "make the keys darker" → revise_track when a role
  // appears alongside the revise verb. Match before bare-role rules so the
  // route picks revise_track instead of dsl_generate_midi.
  {
    keywords: [/revise.*\b(bass|drums?|kicks?|keys?|pads?|lead|arp|chords?)\b/i],
    tool: 'revise_track',
  },
  // "Revise the scene" / "make it darker" / "tweak the chorus".
  {
    keywords: [/revise\s+(the\s+)?scene/i, /tweak\s+(the\s+)?scene/i, /scene\s+(darker|brighter|sparser|busier|jazzier)/i],
    tool: 'revise_scene',
  },
  // "Make me a beat" / "make a chill lo-fi beat" — narrower than the
  // generic compose rule, route to the typed-Plan composite.
  {
    keywords: [/\bmake\s+(me\s+)?(a\s+)?(.{0,30}?)?beat\b/i, /\bgive\s+me\s+(a\s+)?beat\b/i],
    tool: 'make_beat',
  },
  // Transitions are their own thing — match before the per-instrument rules.
  {
    keywords: [/transition/i, /\bsegue\b/i, /crossfade/i],
    tool: 'create_transition_scene',
  },
  // Composing a whole scene
  {
    keywords: [/compose/i, /full\s+scene/i, /\bbeat\b/i, /set\s+up/i],
    tool: 'compose_scene',
  },
  // Per-instrument generation — pick the role and route to dsl_generate_midi.
  { keywords: [/bass/i], tool: 'dsl_generate_midi', role: 'bass' },
  { keywords: [/drum/i, /\bbreak(beat)?\b/i, /\bkick\b/i, /\bsnare\b/i, /\bhat\b/i], tool: 'dsl_generate_drums', role: 'drums' },
  { keywords: [/melody/i, /\blead\b/i, /\briff\b/i], tool: 'dsl_generate_midi', role: 'lead' },
  { keywords: [/\bpad\b/i, /\bchords?\b/i, /\bharmony\b/i, /\bkeys?\b/i], tool: 'dsl_generate_midi', role: 'keys' },
  { keywords: [/\barp(eggio)?\b/i], tool: 'dsl_generate_midi', role: 'arp' },
  // Generic generation fallback
  { keywords: [/generate/i, /make/i, /\bcreate\b/i], tool: 'dsl_generate_midi' },
  // Playback / render
  { keywords: [/\bplay\b/i, /\bstart\b/i], tool: 'dsl_play' },
  // D-674: the render → performance deck route (render_to_performance) is retired with Deck B.
];

export interface GoalRoute {
  tool: string;
  role?: string;
  matched: { keyword: string };
}

export function resolveGoalToTool(goal: string): GoalRoute | null {
  for (const rule of GOAL_RULES) {
    for (const re of rule.keywords) {
      const match = goal.match(re);
      if (match) {
        return { tool: rule.tool, role: rule.role, matched: { keyword: match[0] } };
      }
    }
  }
  return null;
}
