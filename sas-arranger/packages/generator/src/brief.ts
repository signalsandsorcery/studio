/**
 * Theme brief (brain-0.18.0) — the artist's intent for how the SCENES are
 * used, as opposed to what the scenes contain.
 *
 * Steve 2026-09-04: "we must be able to reorder the themes easily … flag
 * themes on importance … I don't want to limit every song to
 * intro-verse-chorus-bridge but we do want to label them by priority or
 * role … currently all themes have equal importance."
 *
 * The brief is per project (gateway `projects.brief`), edited in the remix
 * view, and reaches the brain as `input.brief` on every mode that builds a
 * prompt or lowers a matrix. Three tiers instead of a song form:
 *
 *   lead     the piece is about this scene — peaks, most bars, returns
 *   support  verses / grooves / builds / breathers around the lead (default)
 *   accent   contrast — at most a couple of short sections, never a peak
 *
 * plus optional `open` / `close` placement pins and a first-appearance
 * ORDER (the array order). Absent brief ⇒ every output byte-identical to
 * brain-0.17.0: no prompt block, no violations, label-only peak fill.
 *
 * Enforcement is MECHANICAL where it can be (peak fill follows the lead
 * tier; accent tiles are never peak-filled) and a VALIDATOR where the shape
 * belongs to the model (bar shares, returns, pins, order): `briefViolations`
 * returns plain sentences the gateway quotes back to the LLM on retry, the
 * same channel enforceLocks uses. Violations that survive the last attempt
 * are recorded on `plan.brief.violations` so the SPA can say what was not
 * honored instead of silently shipping it.
 */
import type { BundleManifest } from './manifest';

export type ThemePriority = 'lead' | 'support' | 'accent';
export type ThemePlacement = 'open' | 'close';

export const THEME_PRIORITIES: readonly ThemePriority[] = ['lead', 'support', 'accent'];
export const THEME_PLACEMENTS: readonly ThemePlacement[] = ['open', 'close'];
export const THEME_NOTE_MAX_CHARS = 120;

/** Wire shape (gateway `projects.brief`, SPA request body, brain input). */
export interface ThemeBriefEntry {
  scene_id: string;
  priority?: ThemePriority | null;
  placement?: ThemePlacement | null;
  note?: string | null;
}

export interface ThemeBrief {
  /** Array order = preferred FIRST-APPEARANCE order. */
  themes: ThemeBriefEntry[];
}

export interface NormalizedTheme {
  sceneId: string;
  /** Prompt key, "S1" — manifest order, matching layerTable/sceneKeys. */
  sceneKey: string;
  /** Section-handle letter, "A" — manifest order, matching assignSectionHandles. */
  letter: string;
  name: string;
  priority: ThemePriority;
  placement: ThemePlacement | null;
  note: string | null;
  /** True when the artist listed this scene; unlisted scenes are appended as support. */
  listed: boolean;
}

export interface NormalizedBrief {
  /** Brief order first (listed scenes), then unlisted manifest scenes. */
  themes: NormalizedTheme[];
  byScene: Map<string, NormalizedTheme>;
  leads: NormalizedTheme[];
  accents: NormalizedTheme[];
  opener: NormalizedTheme | null;
  closer: NormalizedTheme | null;
}

/** Per-lead floor on the share of all bars, kept feasible for many leads. */
export const LEAD_MIN_SHARE = 0.25;
/** Per-accent ceiling on the share of all bars. */
export const ACCENT_MAX_SHARE = 0.15;
/** An accent theme is contrast: at most this many sections. */
export const ACCENT_MAX_SECTIONS = 2;
/** A lead theme returns: at least this many sections once the piece has ≥ 4. */
export const LEAD_MIN_SECTIONS = 2;
const LEAD_RETURNS_FROM_SECTION_COUNT = 4;

export function leadMinShare(leadCount: number): number {
  if (leadCount <= 0) return 0;
  return Math.min(LEAD_MIN_SHARE, 0.8 / leadCount);
}

function letterFor(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : `S${index + 1}`;
}

function asPriority(value: unknown): ThemePriority | null {
  return typeof value === 'string' && (THEME_PRIORITIES as readonly string[]).includes(value)
    ? (value as ThemePriority)
    : null;
}

function asPlacement(value: unknown): ThemePlacement | null {
  return typeof value === 'string' && (THEME_PLACEMENTS as readonly string[]).includes(value)
    ? (value as ThemePlacement)
    : null;
}

/**
 * Raw brief → normalized view over THIS manifest. Entries naming scenes the
 * manifest lacks are dropped (a scene deleted since the brief was written);
 * manifest scenes the brief omits are appended as support so every scene has
 * a tier. Returns null when nothing usable remains — callers then behave
 * exactly as if no brief were given.
 */
export function normalizeBrief(manifest: BundleManifest, raw: unknown): NormalizedBrief | null {
  if (!raw || typeof raw !== 'object') return null;
  const entries = (raw as { themes?: unknown }).themes;
  if (!Array.isArray(entries)) return null;
  const sceneIndex = new Map(manifest.scenes.map((s, i) => [s.scene_id, i]));
  const themes: NormalizedTheme[] = [];
  const seen = new Set<string>();
  let opener: NormalizedTheme | null = null;
  let closer: NormalizedTheme | null = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const sceneId = String((entry as ThemeBriefEntry).scene_id ?? '');
    const index = sceneIndex.get(sceneId);
    if (index === undefined || seen.has(sceneId)) continue;
    seen.add(sceneId);
    const scene = manifest.scenes[index];
    const rawNote = (entry as ThemeBriefEntry).note;
    const note =
      typeof rawNote === 'string' && rawNote.trim()
        ? rawNote.trim().slice(0, THEME_NOTE_MAX_CHARS)
        : null;
    let placement = asPlacement((entry as ThemeBriefEntry).placement);
    // One opener and one closer at most — the first listed wins, later
    // duplicates are dropped rather than producing a contradictory brief.
    if (placement === 'open' && opener) placement = null;
    if (placement === 'close' && closer) placement = null;
    const theme: NormalizedTheme = {
      sceneId,
      sceneKey: `S${index + 1}`,
      letter: letterFor(index),
      name: scene.name,
      priority: asPriority((entry as ThemeBriefEntry).priority) ?? 'support',
      placement,
      note,
      listed: true,
    };
    if (placement === 'open') opener = theme;
    if (placement === 'close') closer = theme;
    themes.push(theme);
  }
  if (themes.length === 0) return null;
  manifest.scenes.forEach((scene, index) => {
    if (seen.has(scene.scene_id)) return;
    themes.push({
      sceneId: scene.scene_id,
      sceneKey: `S${index + 1}`,
      letter: letterFor(index),
      name: scene.name,
      priority: 'support',
      placement: null,
      note: null,
      listed: false,
    });
  });
  return {
    themes,
    byScene: new Map(themes.map((t) => [t.sceneId, t])),
    leads: themes.filter((t) => t.priority === 'lead'),
    accents: themes.filter((t) => t.priority === 'accent'),
    opener,
    closer,
  };
}

const describe = (t: NormalizedTheme): string => `${t.sceneKey} "${t.name}"`;

/** The THEME BRIEF prompt block (matrix + redesign prompts). */
export function briefPromptLines(brief: NormalizedBrief): string[] {
  const lines: string[] = [];
  const leadShare = Math.round(leadMinShare(brief.leads.length) * 100);
  lines.push(
    'THEME BRIEF (the artist’s intent for the scenes — binding; the lowering ' +
      'checks it and rejects an arrangement that ignores it):'
  );
  for (const theme of brief.themes) {
    if (theme.priority === 'lead') {
      lines.push(
        `  ${describe(theme)} — LEAD theme: the piece is about this scene. Give it ` +
          `the peak(s) at full density, at least ${leadShare}% of all bars, and ` +
          `bring it back at least ${LEAD_MIN_SECTIONS} times.`
      );
    } else if (theme.priority === 'accent') {
      lines.push(
        `  ${describe(theme)} — ACCENT theme: contrast, used sparingly — at most ` +
          `${ACCENT_MAX_SECTIONS} short sections and ${Math.round(ACCENT_MAX_SHARE * 100)}% ` +
          'of the bars; never a peak.'
      );
    } else {
      lines.push(
        `  ${describe(theme)} — SUPPORT theme: verses, grooves, builds and breathers ` +
          (brief.leads.length > 0 ? 'around the lead.' : 'that carry the piece.')
      );
    }
  }
  const pins: string[] = [];
  if (brief.opener) pins.push(`${brief.opener.sceneKey} opens the piece (first section)`);
  if (brief.closer) pins.push(`${brief.closer.sceneKey} closes the piece (last section)`);
  if (pins.length > 0) lines.push(`  ${pins.join('; ')}.`);
  const listed = brief.themes.filter((t) => t.listed);
  if (listed.length > 1) {
    lines.push(
      `  First appearances in this order: ${listed.map((t) => t.sceneKey).join(' → ')} ` +
        '(each scene’s FIRST section appears in this order; later returns are free).'
    );
  }
  const notes = brief.themes.filter((t) => t.note);
  if (notes.length > 0) {
    lines.push(
      `  Artist notes: ${notes.map((t) => `${t.sceneKey} "${t.note}"`).join('; ')}.`
    );
  }
  return lines;
}

export interface BriefSection {
  sceneId: string;
  bars: number;
}

/**
 * Validator: plain-sentence violations of the brief by a section list.
 * Empty array = honored. Sentences are written for the model that has to
 * fix them ("needs at least 32") and for the person reading plan.brief.
 */
export function briefViolations(sections: BriefSection[], brief: NormalizedBrief): string[] {
  const out: string[] = [];
  if (sections.length === 0) return out;
  const totalBars = sections.reduce((a, s) => a + s.bars, 0);
  const barsByScene = new Map<string, number>();
  const countByScene = new Map<string, number>();
  const firstAppearance: string[] = [];
  for (const section of sections) {
    barsByScene.set(section.sceneId, (barsByScene.get(section.sceneId) ?? 0) + section.bars);
    countByScene.set(section.sceneId, (countByScene.get(section.sceneId) ?? 0) + 1);
    if (!firstAppearance.includes(section.sceneId)) firstAppearance.push(section.sceneId);
  }
  const minLeadBars = Math.ceil(leadMinShare(brief.leads.length) * totalBars);
  for (const lead of brief.leads) {
    const bars = barsByScene.get(lead.sceneId) ?? 0;
    const count = countByScene.get(lead.sceneId) ?? 0;
    if (count === 0) {
      out.push(`lead theme ${describe(lead)} never appears`);
      continue;
    }
    if (bars < minLeadBars) {
      out.push(
        `lead theme ${describe(lead)} has ${bars} of ${totalBars} bars (needs at least ${minLeadBars})`
      );
    }
    if (sections.length >= LEAD_RETURNS_FROM_SECTION_COUNT && count < LEAD_MIN_SECTIONS) {
      out.push(
        `lead theme ${describe(lead)} appears once (needs at least ${LEAD_MIN_SECTIONS} sections — bring it back)`
      );
    }
  }
  const maxAccentBars = Math.floor(ACCENT_MAX_SHARE * totalBars);
  for (const accent of brief.accents) {
    const bars = barsByScene.get(accent.sceneId) ?? 0;
    const count = countByScene.get(accent.sceneId) ?? 0;
    if (bars > maxAccentBars) {
      out.push(
        `accent theme ${describe(accent)} has ${bars} of ${totalBars} bars (at most ${maxAccentBars})`
      );
    }
    if (count > ACCENT_MAX_SECTIONS) {
      out.push(
        `accent theme ${describe(accent)} appears ${count} times (at most ${ACCENT_MAX_SECTIONS} sections)`
      );
    }
  }
  const first = sections[0].sceneId;
  const last = sections[sections.length - 1].sceneId;
  if (brief.opener && first !== brief.opener.sceneId) {
    const actual = brief.byScene.get(first);
    out.push(
      `${describe(brief.opener)} must open the piece (the first section is ${actual ? actual.sceneKey : first})`
    );
  }
  if (brief.closer && last !== brief.closer.sceneId) {
    const actual = brief.byScene.get(last);
    out.push(
      `${describe(brief.closer)} must close the piece (the last section is ${actual ? actual.sceneKey : last})`
    );
  }
  // Order: compare first appearances against the brief, both restricted to
  // LISTED scenes that actually appear (an unlisted scene has no preference
  // and a skipped support scene is not an ordering error).
  const listedAppearing = brief.themes.filter((t) => t.listed && countByScene.has(t.sceneId));
  if (listedAppearing.length > 1) {
    const wanted = listedAppearing.map((t) => t.sceneId);
    const actual = firstAppearance.filter((id) => wanted.includes(id));
    if (actual.some((id, i) => id !== wanted[i])) {
      const key = (id: string): string => brief.byScene.get(id)?.sceneKey ?? id;
      out.push(
        `first appearances are ${actual.map(key).join(' → ')}; the brief wants ` +
          `${wanted.map(key).join(' → ')}`
      );
    }
  }
  return out;
}

/** Serializable brief snapshot for `plan.brief` (provenance on the contract). */
export function briefPlanNode(
  brief: NormalizedBrief,
  violations: string[]
): Record<string, unknown> {
  return {
    themes: brief.themes
      .filter((t) => t.listed)
      .map((t) => ({
        scene: t.sceneId,
        priority: t.priority,
        ...(t.placement ? { placement: t.placement } : {}),
        ...(t.note ? { note: t.note } : {}),
      })),
    ...(violations.length > 0 ? { violations } : {}),
  };
}
