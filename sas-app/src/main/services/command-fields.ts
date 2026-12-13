/**
 * Field ownership (chat-to-DAW M0, S-391; design D invariant 4, "S-377 prevented structurally").
 *
 * ONE exhaustive table says, for every declared mutating command, which concept(s) it writes (`FieldKey`s) and the
 * scope it acts on (`ScopeKind`s). The rule is "one command per concept, one field per concept":
 *
 * - An OWNER command lists the fields it owns. A field with two owners, or with none, is a BUILD failure (tsc), not a
 *   test failure: see the `FieldOwnershipViolation` check below, modelled on the arranger contract's compile-time
 *   exhaustive `OP_NAME_TABLE` / `opFieldKeys` (sas-arranger/packages/contract/src/arrangement/fieldKeys.ts).
 * - A VIA command (a composite, an alias, a legacy duplicate) owns nothing. It names the owner commands whose concepts
 *   it writes, so a second writer of a concept is declared and visible instead of silent (S-377 was two writers of
 *   one scene level). A via that names a non-owner is a build failure too.
 *
 * Fields are CONCEPT keys (`track.volumeDb`). An intent records concrete INSTANCE keys built from them and the
 * intent's resolved scope (`track:<id>:volumeDb`), the same shape the arranger uses for per-field collisions
 * (`track:<id>:mute`): a key collides with an equal key or one it prefixes at a ':' boundary; an entity-grain key
 * (`scene:<id>`) covers the whole entity; `project:<id>` covers the whole project.
 *
 * Structure (create / delete / duplicate) and transport (start / stop) are named per operation (`scene.create`,
 * `scene.delete`, `deck.play`, `deck.stop`), because each is its own concept with its own command; they collide at
 * entity grain. Continuous controls are one concept with one command (`track.mute` true|false).
 *
 * Every entry also declares how its intent is reversed (design D invariant 5): `inverse` (a tool call built from the
 * state read before the handler ran), `checkpoint` (a scoped snapshot taken before the handler ran), or both. The
 * builders live in `intent-undo.ts`, typed so a declared command without its builder does not compile.
 *
 * M0 covers the top 40 mutating tools (`TOP_MUTATING_TOOLS`, ranked below; S-406 grew it to 44, S-419 to 46); the table must equal that list exactly
 * (compile-time), and `src/main/services/__tests__/command-fields.s391.test.ts` checks every entry against the real
 * registry scan. Growing the table means adding a tool to the ranked list first.
 */

/** The scope kinds an intent can act on (`ScopeRef.kind`). */
export type ScopeKind = 'project' | 'scene' | 'track' | 'deck' | 'history' | 'arrangement' | 'section';
// S-406: `arrangement` = an arrangement document (id = its arrangement id); `section` = one placement in it (id = its
// instanceId, arrangement-scoped and stable while placed). Song-lyrics keys are per section, so the Lyrics tab and a
// plugin writing two different sections never collide, while a section and its description field never do either.

/** One resolved scope an intent acted on. `id` is the durable id (DB UUID / deck id / checkpoint name). */
export interface ScopeRef {
  kind: ScopeKind;
  id: string;
  /** The engine id at the time of the intent (NOT stable across project loads; informational). */
  engineId?: string;
}

/** How a field is keyed on an intent: `property` → `<entity>:<id>:<path>`; `entity` → `<entity>:<id>`. */
export type FieldGrain = 'property' | 'entity';

export interface FieldKeySpec {
  entity: ScopeKind;
  grain: FieldGrain;
  /** Instance-key path for a property field (`fx` → `track:<id>:fx`). Empty for entity grain. */
  path: string;
  doc: string;
}

/** Every concept a declared command writes. Adding a field here without an owner below fails the build. */
export const FIELD_KEYS = {
  // project
  'project.activeScene': { entity: 'project', grain: 'property', path: 'activeScene', doc: 'which scene is the working scene' },
  'project.bpm': { entity: 'project', grain: 'property', path: 'bpm', doc: 'the project tempo' },
  'project.restore': { entity: 'project', grain: 'entity', path: '', doc: 'the whole project replaced by a named checkpoint' },
  'plan.apply': { entity: 'project', grain: 'entity', path: '', doc: 'a validated plan applied across the project' },
  'history.checkpoint': { entity: 'history', grain: 'entity', path: '', doc: 'a named project checkpoint exists' },
  // scenes
  'scene.create': { entity: 'scene', grain: 'entity', path: '', doc: 'a new empty scene' },
  'scene.duplicate': { entity: 'scene', grain: 'entity', path: '', doc: 'a faithful copy of a scene' },
  'scene.delete': { entity: 'scene', grain: 'entity', path: '', doc: 'a scene and its tracks removed' },
  'scene.name': { entity: 'scene', grain: 'property', path: 'name', doc: 'a scene display name' },
  'scene.bars': { entity: 'scene', grain: 'property', path: 'bars', doc: 'a scene loop length in bars' },
  'scene.timeSignature': { entity: 'scene', grain: 'property', path: 'timeSignature', doc: 'a scene meter' },
  'scene.levelDb': { entity: 'scene', grain: 'property', path: 'levelDb', doc: 'a scene level (D-167: one level)' },
  'transition.create': { entity: 'scene', grain: 'entity', path: '', doc: 'a new transition scene between two scenes' },
  'transition.crossfade': { entity: 'scene', grain: 'property', path: 'crossfades', doc: 'a crossfade pair in a transition' },
  // tracks
  'track.create': { entity: 'track', grain: 'entity', path: '', doc: 'a new empty track' },
  'track.delete': { entity: 'track', grain: 'entity', path: '', doc: 'a track removed' },
  'track.name': { entity: 'track', grain: 'property', path: 'name', doc: 'a track display name' },
  'track.role': { entity: 'track', grain: 'property', path: 'role', doc: 'a track role' },
  'track.mute': { entity: 'track', grain: 'property', path: 'mute', doc: 'a track mute' },
  'track.solo': { entity: 'track', grain: 'property', path: 'solo', doc: 'a track solo' },
  'track.volumeDb': { entity: 'track', grain: 'property', path: 'volumeDb', doc: 'a track fader level' },
  'track.pan': { entity: 'track', grain: 'property', path: 'pan', doc: 'a track pan' },
  'track.midi': { entity: 'track', grain: 'property', path: 'midi', doc: 'a track MIDI notes' },
  'track.preset': { entity: 'track', grain: 'property', path: 'preset', doc: 'a track instrument preset' },
  'track.fxChain': { entity: 'track', grain: 'property', path: 'fx', doc: 'a track FX chain loaded as a whole' },
  'fx.add': { entity: 'track', grain: 'property', path: 'fx:add', doc: 'one FX plugin inserted on a track' },
  // the song (S-406): its lyric document, per section, and which take sings each section
  'lyrics.section': { entity: 'section', grain: 'property', path: 'lyrics', doc: "a song section's words, locks, hints, role, repeat and take record" },
  'lyrics.description': { entity: 'arrangement', grain: 'property', path: 'songDescription', doc: "the song's one description" },
  'section.takePick': { entity: 'section', grain: 'property', path: 'takePick', doc: 'which take of a takes group a section sings (its pin)' },
  // decks (the room transport)
  'deck.play': { entity: 'deck', grain: 'entity', path: '', doc: 'a deck started' },
  'deck.stop': { entity: 'deck', grain: 'entity', path: '', doc: 'a deck stopped' },
  // S-419: the local arrangement's transport (its start and stop share one instance key, as a deck's do).
  'arrangement.play': { entity: 'arrangement', grain: 'property', path: 'transport', doc: 'the arrangement started (or a Play queued)' },
  'arrangement.stop': { entity: 'arrangement', grain: 'property', path: 'transport', doc: 'the arrangement stopped (or a queued Play cancelled)' },
} as const satisfies Record<string, FieldKeySpec>;

export type FieldKey = keyof typeof FIELD_KEYS;

/** How an intent of the command is reversed. */
export type UndoStrategy = 'inverse' | 'checkpoint' | 'inverse+checkpoint';

export interface OwnerEntry {
  kind: 'owner';
  scope: readonly ScopeKind[];
  fields: readonly FieldKey[];
  undo: UndoStrategy;
}

export interface ViaEntry {
  kind: 'via';
  scope: readonly ScopeKind[];
  /** The owner commands whose concepts this command writes. */
  via: readonly string[];
  undo: UndoStrategy;
}

export type CommandFieldsEntry = OwnerEntry | ViaEntry;

/**
 * The top 40 mutating tools, ranked by what agents and the UI actually call (S-391 report has the counts):
 * Errantry evidence (files naming the tool across the CLI suite `errantry-tests/suites`, the chat-agent suite
 * `errantry-tests-pi/suites` and the YAML scenarios `Errantry/scenarios/sas`), then the chat plugin's
 * `PROMOTED_PROJECT_TOOLS`, the UI's own registry calls (scene_set_level, dsl_load_fx_chain, rack_apply_random_fx,
 * create_transition_scene), and the default (non-deferred) surface. Read-shaped tools that lack `readOnly`
 * (tool_search, wait_for_job, db_query, …), artifact producers with no session state to reverse (renders, previews,
 * exports, project_save, sas_create_plan), project lifecycle (create_project) and capability tools (fs_*, shell_exec)
 * are excluded. `arrangement_set_scene_gain` is the S-377 case kept on purpose: the second writer of a scene level.
 */
export const TOP_MUTATING_TOOLS = [
  'dsl_track_create',
  'scene_create',
  'scene_activate',
  'make_beat',
  'create_transition_scene',
  'scene_duplicate',
  'add_instrument',
  'dsl_track_mute',
  'deck_play',
  'transition_add_crossfade',
  'compose_scene',
  'sas_apply_plan',
  'dsl_load_fx_chain',
  'fx_add_plugin',
  'scene_delete',
  'scene_set_bars',
  'dsl_play',
  'dsl_stop',
  'dsl_set_tempo',
  'scene_set_time_signature',
  'revise_track',
  'play_scene',
  'deck_stop',
  'dsl_track_volume',
  'dsl_generate_midi',
  'sas_history_checkpoint',
  'sas_history_undo',
  'rack_apply_random_fx',
  'dsl_track_pan',
  'dsl_track_solo',
  'dsl_track_rename',
  'dsl_track_delete',
  'scene_set_level',
  'scene_rename',
  'midi_write_notes',
  'dsl_set_preset',
  'dsl_shuffle_preset',
  'dsl_track_set_role',
  'arrangement_set_scene_gain',
  // S-406 (grown past the top 40 by the rule above: the song's lyric document and its take pins are new concepts,
  // and arrangement_assign_takes joins as the owner of the take pin the lyrics batch writes through).
  'lyrics_set_section',
  'lyrics_set_description',
  'arrangement_assign_takes',
  'lyrics_pin_takes',
  // S-419 (D-223): the arrangement's transport joins as the owner of the start/stop concepts the Space key's
  // ui.arrangement.* / ui.transport.toggle commands reach through the UI (as deck_play / deck_stop own the decks').
  'arrangement_play',
  'arrangement_stop',
] as const;

export type DeclaredCommand = (typeof TOP_MUTATING_TOOLS)[number];

const MIDI_AND_SOUND = ['dsl_track_create', 'midi_write_notes', 'dsl_set_preset'] as const;

/** THE table. Must name exactly the ranked list (missing or extra keys fail the build). */
export const COMMAND_FIELDS = {
  // ── owners ────────────────────────────────────────────────────────────────────────────────────────────────────
  dsl_track_create: { kind: 'owner', scope: ['scene', 'track'], fields: ['track.create'], undo: 'inverse' },
  scene_create: { kind: 'owner', scope: ['project', 'scene'], fields: ['scene.create'], undo: 'inverse' },
  scene_activate: { kind: 'owner', scope: ['project', 'scene'], fields: ['project.activeScene'], undo: 'inverse' },
  create_transition_scene: { kind: 'owner', scope: ['project', 'scene'], fields: ['transition.create'], undo: 'inverse' },
  scene_duplicate: { kind: 'owner', scope: ['scene'], fields: ['scene.duplicate'], undo: 'inverse' },
  dsl_track_mute: { kind: 'owner', scope: ['track'], fields: ['track.mute'], undo: 'inverse' },
  deck_play: { kind: 'owner', scope: ['deck'], fields: ['deck.play'], undo: 'inverse' },
  transition_add_crossfade: { kind: 'owner', scope: ['scene'], fields: ['transition.crossfade'], undo: 'inverse' },
  sas_apply_plan: { kind: 'owner', scope: ['project'], fields: ['plan.apply'], undo: 'checkpoint' },
  dsl_load_fx_chain: { kind: 'owner', scope: ['track'], fields: ['track.fxChain'], undo: 'checkpoint' },
  fx_add_plugin: { kind: 'owner', scope: ['track'], fields: ['fx.add'], undo: 'inverse' },
  scene_delete: { kind: 'owner', scope: ['scene'], fields: ['scene.delete'], undo: 'checkpoint' },
  scene_set_bars: { kind: 'owner', scope: ['scene'], fields: ['scene.bars'], undo: 'inverse+checkpoint' },
  dsl_set_tempo: { kind: 'owner', scope: ['project'], fields: ['project.bpm'], undo: 'inverse' },
  scene_set_time_signature: { kind: 'owner', scope: ['scene'], fields: ['scene.timeSignature'], undo: 'inverse+checkpoint' },
  deck_stop: { kind: 'owner', scope: ['deck'], fields: ['deck.stop'], undo: 'inverse' },
  dsl_track_volume: { kind: 'owner', scope: ['track'], fields: ['track.volumeDb'], undo: 'inverse' },
  sas_history_checkpoint: { kind: 'owner', scope: ['history'], fields: ['history.checkpoint'], undo: 'inverse' },
  sas_history_undo: { kind: 'owner', scope: ['project'], fields: ['project.restore'], undo: 'checkpoint' },
  dsl_track_pan: { kind: 'owner', scope: ['track'], fields: ['track.pan'], undo: 'inverse' },
  dsl_track_solo: { kind: 'owner', scope: ['track'], fields: ['track.solo'], undo: 'inverse' },
  dsl_track_rename: { kind: 'owner', scope: ['track'], fields: ['track.name'], undo: 'inverse' },
  dsl_track_delete: { kind: 'owner', scope: ['track'], fields: ['track.delete'], undo: 'checkpoint' },
  scene_set_level: { kind: 'owner', scope: ['scene'], fields: ['scene.levelDb'], undo: 'inverse' },
  scene_rename: { kind: 'owner', scope: ['scene'], fields: ['scene.name'], undo: 'inverse' },
  midi_write_notes: { kind: 'owner', scope: ['track'], fields: ['track.midi'], undo: 'checkpoint' },
  dsl_set_preset: { kind: 'owner', scope: ['track'], fields: ['track.preset'], undo: 'checkpoint' },
  dsl_track_set_role: { kind: 'owner', scope: ['track'], fields: ['track.role'], undo: 'inverse' },
  lyrics_set_section: { kind: 'owner', scope: ['arrangement', 'section'], fields: ['lyrics.section'], undo: 'inverse' },
  lyrics_set_description: { kind: 'owner', scope: ['arrangement'], fields: ['lyrics.description'], undo: 'inverse' },
  arrangement_assign_takes: { kind: 'owner', scope: ['arrangement', 'section'], fields: ['section.takePick'], undo: 'inverse' },
  arrangement_play: { kind: 'owner', scope: ['arrangement'], fields: ['arrangement.play'], undo: 'inverse' },
  arrangement_stop: { kind: 'owner', scope: ['arrangement'], fields: ['arrangement.stop'], undo: 'inverse' },
  // ── via: composites, aliases and legacy duplicates (they own nothing) ─────────────────────────────────────────
  make_beat: { kind: 'via', scope: ['project', 'scene'], via: ['scene_create', ...MIDI_AND_SOUND], undo: 'inverse' },
  add_instrument: { kind: 'via', scope: ['scene', 'track'], via: MIDI_AND_SOUND, undo: 'inverse' },
  compose_scene: { kind: 'via', scope: ['project', 'scene'], via: ['scene_create', ...MIDI_AND_SOUND], undo: 'inverse' },
  dsl_play: { kind: 'via', scope: ['deck'], via: ['deck_play'], undo: 'inverse' },
  dsl_stop: { kind: 'via', scope: ['deck'], via: ['deck_stop'], undo: 'inverse' },
  play_scene: { kind: 'via', scope: ['scene', 'deck'], via: ['scene_activate', 'deck_play'], undo: 'inverse' },
  revise_track: { kind: 'via', scope: ['track'], via: ['midi_write_notes'], undo: 'checkpoint' },
  dsl_generate_midi: { kind: 'via', scope: ['track'], via: ['midi_write_notes'], undo: 'checkpoint' },
  dsl_shuffle_preset: { kind: 'via', scope: ['track'], via: ['dsl_set_preset'], undo: 'checkpoint' },
  rack_apply_random_fx: { kind: 'via', scope: ['track'], via: ['dsl_load_fx_chain'], undo: 'checkpoint' },
  arrangement_set_scene_gain: { kind: 'via', scope: ['scene'], via: ['scene_set_level'], undo: 'inverse' },
  // S-406: the song's take pins ARE take picks — one batch of set_instance_alt_pick, the concept arrangement_assign_takes owns.
  lyrics_pin_takes: { kind: 'via', scope: ['arrangement', 'section'], via: ['arrangement_assign_takes'], undo: 'inverse' },
} as const satisfies Record<DeclaredCommand, CommandFieldsEntry>;

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Compile-time checks. Each `const` below only type-checks while its rule holds; the error message names the culprit.
// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Any table of the COMMAND_FIELDS shape (the real one, or a test fixture with its own field names). */
export type CommandTable = {
  readonly [command: string]: { readonly kind: 'owner'; readonly fields: readonly string[] } | { readonly kind: 'via'; readonly via: readonly string[] };
};

type OwnerCommandOf<T extends CommandTable> = { [C in keyof T]: T[C] extends { kind: 'owner' } ? C : never }[keyof T];
type FieldsOf<T extends CommandTable, C extends keyof T> = T[C] extends { fields: readonly (infer F)[] } ? F : never;

/** The owner command(s) of field F in table T (a union when there are two). */
export type OwnersOf<F extends string, T extends CommandTable = typeof COMMAND_FIELDS> = {
  [C in OwnerCommandOf<T>]: F extends FieldsOf<T, C> ? C : never;
}[OwnerCommandOf<T>];

type IsUnion<X, U = X> = X extends unknown ? ([U] extends [X] ? false : true) : never;

/** `never` when every field in K has exactly one owner in T; otherwise a message naming each offending field. */
export type FieldOwnershipViolation<T extends CommandTable = typeof COMMAND_FIELDS, K extends string = FieldKey> = {
  [F in K]: [OwnersOf<F, T>] extends [never]
    ? `field '${F}' has no owner command`
    : true extends IsUnion<OwnersOf<F, T>>
      ? `field '${F}' has two owner commands: ${OwnersOf<F, T> & string}`
      : never;
}[K];

/** `never` when every via in T names owner commands only; otherwise a message naming the bad reference. */
export type ViaViolation<T extends CommandTable = typeof COMMAND_FIELDS> = {
  [C in keyof T]: T[C] extends { kind: 'via'; via: readonly (infer V)[] }
    ? V extends OwnerCommandOf<T>
      ? never
      : `'${C & string}' is via '${V & string}', which is not an owner command`
    : never;
}[keyof T];

/** Resolves to `true` only when X is `never`; otherwise to the message itself, so the assignment below fails. */
export type AssertNoViolation<X> = [X] extends [never] ? true : X;

// Two owners of one field, or a field nobody owns, fails HERE at build time (S-377 prevented structurally).
export const FIELD_OWNERSHIP_CHECK: AssertNoViolation<FieldOwnershipViolation> = true;
// A via entry that names a non-owner fails HERE at build time.
export const VIA_CHECK: AssertNoViolation<ViaViolation> = true;

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Runtime views
// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** field → its one owner command (derived from the table; the type guarantees one owner per field). */
export const FIELD_OWNER: { readonly [F in FieldKey]: OwnersOf<F> } = buildFieldOwner();

function buildFieldOwner(): { [F in FieldKey]: OwnersOf<F> } {
  const out: Partial<Record<FieldKey, string>> = {};
  for (const [command, entry] of Object.entries(COMMAND_FIELDS) as Array<[string, CommandFieldsEntry]>) {
    if (entry.kind !== 'owner') continue;
    for (const field of entry.fields) out[field] = command;
  }
  // The compile-time checks above prove totality and uniqueness; this narrows the built record to that type.
  return out as { [F in FieldKey]: OwnersOf<F> };
}

export function isDeclaredCommand(tool: string): tool is DeclaredCommand {
  return Object.prototype.hasOwnProperty.call(COMMAND_FIELDS, tool);
}

export function commandFieldsEntry(tool: string): CommandFieldsEntry | undefined {
  return isDeclaredCommand(tool) ? COMMAND_FIELDS[tool] : undefined;
}

/** The concepts an intent of `tool` writes: an owner's own fields, or the fields of the owners a via names. */
export function conceptFieldsFor(tool: string): FieldKey[] {
  const entry = commandFieldsEntry(tool);
  if (!entry) return [];
  if (entry.kind === 'owner') return [...entry.fields];
  const out: FieldKey[] = [];
  for (const owner of entry.via) {
    const ownerEntry = commandFieldsEntry(owner);
    if (ownerEntry?.kind !== 'owner') continue;
    for (const f of ownerEntry.fields) if (!out.includes(f)) out.push(f);
  }
  return out;
}

/** The instance key of one field on one scope (`track:<id>:volumeDb`, `scene:<id>`). */
export function instanceKey(field: FieldKey, scopeId: string): string {
  const spec: FieldKeySpec = FIELD_KEYS[field];
  return spec.grain === 'entity' ? `${spec.entity}:${scopeId}` : `${spec.entity}:${scopeId}:${spec.path}`;
}

/**
 * What an intent records about the fields it wrote (`session_intents.field_keys_json`): the concepts, the resolved
 * scope, and the instance keys of each concept on the scope refs of its entity kind. A concept whose entity has no
 * resolved scope ref (a composite's new tracks) stays in `fields` only.
 */
/**
 * The field concepts a user-facing IPC channel writes, so a UI write declares its fields the way a tool does (its
 * intent carries them). Extend it as channels gain field keys; every value must be a FieldKey (tsc checks).
 * First use (mgmt ruling on the S-393 replay): the harness tells a UI echo of an agent's intent (the renderer's
 * deck following an agent's scene_activate) from a person's own write by the shared field.
 */
export const IPC_CHANNEL_FIELDS: Readonly<Record<string, readonly FieldKey[]>> = {
  'deck:setActiveScene': ['project.activeScene'],
};

/** The field keys an IPC channel's intent records (fields only; scope ids are resolved by tools, not channels). */
export function ipcChannelFieldKeys(channel: string): IntentFieldKeys | undefined {
  const fields = IPC_CHANNEL_FIELDS[channel];
  return fields ? { fields: [...fields], scope: [], keys: [] } : undefined;
}

export interface IntentFieldKeys {
  fields: FieldKey[];
  scope: ScopeRef[];
  keys: string[];
}

export function intentFieldKeys(tool: string, scope: readonly ScopeRef[]): IntentFieldKeys {
  const fields = conceptFieldsFor(tool);
  const keys: string[] = [];
  for (const field of fields) {
    const spec: FieldKeySpec = FIELD_KEYS[field];
    for (const ref of scope) {
      if (ref.kind !== spec.entity) continue;
      const key = instanceKey(field, ref.id);
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return { fields, scope: [...scope], keys };
}
