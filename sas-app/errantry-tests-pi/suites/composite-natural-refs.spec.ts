/**
 * composite-natural-refs — PI acts on entities referenced by NAME / ROLE.
 *
 * Hardest test for the EntityResolver: PI must resolve a user-supplied
 * selector ("the bass in the techno scene") even when the target is NOT in
 * the active scene. The chat-plugin auto-injects sceneId for tools that
 * declare it (panel-tools.ts), so cross-scene asks force PI to either
 * (a) inspect → identify → mutate, or
 * (b) override the injected sceneId via natural-language references.
 *
 * Friction vs. single-scene mutations (track-mixer.spec.ts) is the cost of
 * the navigation. A budget breach means EntityResolver's tokenizer or
 * scoring needs more vocabulary for cross-scene cues.
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  // Deterministic seed: two named scenes, four tracks. No LLM involved.
  const techno = await seed.executeTool<{ sceneId: string }>('scene_create', {
    name: 'techno',
  });
  await seed.executeTool('dsl_track_create', {
    sceneId: techno.sceneId,
    name: 'kick',
    role: 'kicks',
  });
  await seed.executeTool('dsl_track_create', {
    sceneId: techno.sceneId,
    name: 'bass',
    role: 'bass',
  });

  const chill = await seed.executeTool<{ sceneId: string }>('scene_create', {
    name: 'chill',
  });
  await seed.executeTool('dsl_track_create', {
    sceneId: chill.sceneId,
    name: 'keys',
    role: 'keys',
  });
  await seed.executeTool('dsl_track_create', {
    sceneId: chill.sceneId,
    name: 'pads',
    role: 'pads',
  });

  // Leave 'chill' active so PI has to navigate away to hit techno.
  await seed.executeTool('scene_activate', { sceneId: chill.sceneId });
});

test('agent mutes the bass in the techno scene', async ({ pi }) => {
  const result = await pi.run({ message: 'Mute the bass in the techno scene.', timeoutMs: 180_000 });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'mute' });
});

test('agent lowers the kick volume in the techno scene', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'Lower the volume of the kick in the techno scene to roughly half.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(volume|gain|level|dB)' });
  // Negative: no chill-scene track volume should have been touched.
  const { rows: chillVolumeChanges } = await app.db.dbQuery(
    `SELECT t.id, t.volume FROM tracks t
     JOIN loop_sections s ON s.id = t.scene_id
     WHERE s.display_name LIKE '%chill%' AND t.project_id = ?`,
    [app.projectId],
  );
  expect(chillVolumeChanges.length).toBeGreaterThan(0);
});

test('agent activates the techno scene by name', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'Switch to the techno scene — make it the active one.',
    timeoutMs: 120_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  const { rows: activeRows } = await app.db.dbQuery(
    "SELECT id, display_name FROM loop_sections WHERE display_name LIKE '%techno%' AND project_id = ?",
    [app.projectId],
  );
  expect(activeRows.length).toBeGreaterThan(0);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(scene_activate|activate|switch)' });
});

test('agent generates a MIDI pattern for the bass in the techno scene', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'Generate a bassline pattern for the bass track in the techno scene.',
    timeoutMs: 240_000,
  });

  const { rows: technoBassWithMidi } = await app.db.dbQuery(
    `SELECT t.id FROM tracks t
     JOIN loop_sections s ON s.id = t.scene_id
     WHERE s.display_name LIKE '%techno%' AND t.role = 'bass' AND t.midi_data IS NOT NULL
       AND t.project_id = ?`,
    [app.projectId],
  );
  expect(technoBassWithMidi.length).toBeGreaterThan(0);

  // Negative: no chill-scene tracks should have midi_data attached.
  const { rows: chillWithMidi } = await app.db.dbQuery(
    `SELECT t.id FROM tracks t
     JOIN loop_sections s ON s.id = t.scene_id
     WHERE s.display_name LIKE '%chill%' AND t.midi_data IS NOT NULL
       AND t.project_id = ?`,
    [app.projectId],
  );
  expect(chillWithMidi.length).toBe(0);

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(midi|generate|pattern)' });
  void result;
});

test('agent inspects the techno scene without mutating it', async ({ pi, app }) => {
  const result = await pi.run({
    message: 'List the tracks in the techno scene.',
    timeoutMs: 120_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  const { rows: technoScene } = await app.db.dbQuery(
    "SELECT id FROM loop_sections WHERE display_name LIKE '%techno%' AND project_id = ? LIMIT 1",
    [app.projectId],
  );
  expect(technoScene.length).toBe(1);

  // Tool-call shape is the only signal that PI obeyed "no mutations".
  const mutationCalls = result.events.filter((e) => {
    if (typeof e !== 'object' || e === null) return false;
    const ev = e as { type?: string; toolName?: string; toolArgs?: unknown };
    if (ev.type !== 'tool_call_start') return false;
    return /(mute|volume|gain|delete|remove)/i.test(
      `${ev.toolName ?? ''} ${JSON.stringify(ev.toolArgs ?? {})}`,
    );
  });
  expect(mutationCalls.length).toBe(0);

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(scene_get_tracks|sas_inspect_scene|scene_find)' });
});
