/**
 * midi-generation — agent generates MIDI patterns on tracks.
 *
 * Generation is the most agent-targeted surface in S&S. These tests
 * exercise:
 *   - Discovering which generation commands exist
 *   - Knowing which track / scene to target
 *   - Providing a sensible musical prompt
 *
 * Tier 1 (deterministic) we can assert: a MIDI clip with > 0 notes
 * exists on the right track after the call. We don't assert on the
 * *content* of the pattern (that's Tier 2 — coming in phase 2).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

test.beforeEach(async ({ app, errantry }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  // Seed an empty kick track. Generation will write MIDI into it.
  await errantry.run({
    surface: 'cli',
    goal: 'Add a kick track to the active scene.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 8,
    model: 'gpt-4o-mini',
  });
});

test('agent generates a 4-on-the-floor kick pattern', async ({ errantry, app }) => {
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Generate a 4-on-the-floor kick drum pattern on the kick track. The pattern should be 4 bars long.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 14,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(generate|midi|pattern)' });
  // MIDI lives on tracks.midi_data (no separate midi_clips table).
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(app.db).toHaveRow(
    `SELECT id FROM tracks
     WHERE role IN ('kicks','kick') AND midi_data IS NOT NULL LIMIT 1`,
  );
});

test('agent generates a bassline with explicit name + bars + role', async ({ errantry, app }) => {
  // Multi-attribute probe: forces the agent to set --name, --role, AND
  // either --bars or some bar-length flag on either the track create
  // OR the MIDI generation step. Track row has its own `bars` column
  // that's set when generation receives an explicit length, so we can
  // verify each attribute landed independently.
  const result = await errantry.run({
    surface: 'cli',
    goal:
      'Add a bass track named "Funk Bass" with role "bass" to the active scene, ' +
      'then generate a syncopated funk bassline on it that is 8 bars long.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 18,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(track|generate|midi)' });
  // @ts-expect-error -- custom errantry matcher, not in Playwright expect types
  await expect(result).toolCalled({ matches: '(generate|make)' });

  // Per-attribute verification — the failure message identifies which
  // attribute the agent missed (e.g. role=bass + bars=8 but display_name
  // defaulted to "track-1" → --name flag wasn't found).
  const { rows } = await app.db.dbQuery(
    `SELECT display_name, role, bars, midi_data
     FROM tracks
     WHERE display_name = ? AND project_id = ?
     LIMIT 1`,
    ['Funk Bass', app.projectId],
  );
  expect(rows.length).toBeGreaterThan(0);
  const t = rows[0] as { display_name: string; role: string | null; bars: number | null; midi_data: string | null };
  expect(t.display_name).toBe('Funk Bass');
  expect(t.role).toBe('bass');
  // bars is the per-track length; 8 if the agent passed it through.
  expect(t.bars).toBe(8);
  // midi_data is the syncopated-funk-bassline payload — should be non-null.
  expect(t.midi_data).not.toBeNull();
});
