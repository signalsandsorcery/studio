/**
 * User-imported sample packs — shared constants.
 *
 * Users can import their OWN sample collections into the drum / instrument
 * plugins. Imported packs live under `<userData>/user-samples/<kind>/<slug>/`,
 * a deliberate SIBLING of both `<userData>/sample-packs/` (stock packs — wiped
 * by the atomic pack installer) and `<userData>/samples/` (user clips — walked
 * by library sync). Neither of those flows can ever touch imported content.
 *
 * Each imported pack is materialized in the EXACT on-disk layout the plugin
 * resolvers already read:
 *   drums:       <slug>/<role>/<file>.wav  (+ generated `.txt` prompt sidecar)
 *   instruments: <slug>/<category>/<instrument-id>/manifest.json + sample
 *   loops:       <slug>/<folders as they were>/<file>.wav + `_library-index.json`, as the factory loop library
 * so the kit-resolver / instrument-resolver consume them as additional roots
 * with no per-pack special-casing.
 */

export const USER_SAMPLE_KINDS = ['drums', 'instruments', 'loops'] as const;
export type UserSampleKind = (typeof USER_SAMPLE_KINDS)[number];

/** The kinds whose factory pack can be set aside, each with its pack. */
export const FACTORY_PACK_OF: Partial<Record<UserSampleKind, 'sas-drum-pack' | 'sas-instrument-pack'>> = {
  drums: 'sas-drum-pack',
  instruments: 'sas-instrument-pack',
};

/**
 * Synthetic packId broadcast on the existing `pack:progress` IPC channel when
 * the user library for `kind` changes (import committed, pack removed,
 * backup restored). Panels subscribe via `host.onSamplePackProgress` with this
 * id — exactly like a real pack download completing — and re-scan their
 * resolvers on `status === 'complete'`. Never collides with real packIds
 * (those are `sas-*`).
 */
export function userSamplesChangedPackId(kind: UserSampleKind): string {
  return `user:${kind}`;
}

/**
 * DOM CustomEvent dispatched by the renderer plugin host when a plugin calls
 * `host.openSampleImportWizard(kind)`. The workstation mounts one app-level
 * wizard modal that listens for this. `detail: { kind: UserSampleKind }`.
 */
export const OPEN_SAMPLE_IMPORT_WIZARD_EVENT = 'sas:open-sample-import-wizard';

/**
 * Sentinel role meaning "the user has not yet mapped this folder" / "skip it".
 * The wizard defaults unmapped folders to this; the import service drops every
 * folder still set to it. Never written to disk as a real role.
 */
export const UNMAPPED_ROLE = '' as const;

/**
 * Seed aliases: common producer folder names → canonical S&S drum role.
 *
 * Keys are lowercased, separator-folded tokens (see `normalizeFolderToken` in
 * sample-import-classifier.ts). Values MUST be keys of
 * `DRUM_FOLDER_TO_INSTRUMENT` (instrument-classification.ts) so an imported
 * track's `role` canonicalizes for the transition generator exactly like a
 * stock-pack track. This is only the SEED — the classifier also folds
 * singular/plural and applies the user's learned `_alias-overrides.json`, which
 * always wins. Note the on-disk role `tamborine` is deliberately misspelled
 * (matches the stock pack); map the correct spelling onto it.
 */
export const DRUM_FOLDER_ALIASES: Readonly<Record<string, string>> = {
  // Kick family
  kick: 'kick', kicks: 'kick', bd: 'kick', bassdrum: 'kick', kik: 'kick', kiks: 'kick', boom: 'kick',
  // Snare family
  snare: 'snare-standard', snares: 'snare-standard', sd: 'snare-standard', sn: 'snare-standard',
  snr: 'snare-standard',
  rim: 'snare-rim', rimshot: 'snare-rim', rimshots: 'snare-rim', rims: 'snare-rim',
  rimclick: 'snare-rim', sidestick: 'snare-rim',
  clap: 'clap', claps: 'clap', cp: 'clap', handclap: 'clap', handclaps: 'clap',
  // Hat family
  hat: 'hat-closed', hats: 'hat-closed', hihat: 'hat-closed', hihats: 'hat-closed',
  chh: 'hat-closed', ch: 'hat-closed', closedhat: 'hat-closed', closedhats: 'hat-closed',
  closehat: 'hat-closed',
  openhat: 'hat-open', openhats: 'hat-open', ohh: 'hat-open', oh: 'hat-open',
  // Cymbals
  crash: 'cymbal-crash', crashes: 'cymbal-crash',
  ride: 'cymbal-ride', rides: 'cymbal-ride',
  splash: 'cymbal-splash', splashes: 'cymbal-splash',
  cymbal: 'cymbal-crash', cymbals: 'cymbal-crash',
  // Toms
  tom: 'tom-mid', toms: 'tom-mid', midtom: 'tom-mid',
  hitom: 'tom-hi', hightom: 'tom-hi', toptom: 'tom-hi',
  lowtom: 'tom-low', floortom: 'tom-low',
  // Percussion grab-bag → foley-perc
  perc: 'foley-perc', percs: 'foley-perc', percussion: 'foley-perc',
  bongo: 'foley-perc', bongos: 'foley-perc', conga: 'foley-perc', congas: 'foley-perc',
  cowbell: 'foley-perc', cowbells: 'foley-perc', woodblock: 'foley-perc', block: 'foley-perc',
  tabla: 'foley-perc', clave: 'foley-perc', claves: 'foley-perc', guiro: 'foley-perc',
  shaker: 'shaker', shakers: 'shaker', maraca: 'shaker', maracas: 'shaker',
  tambourine: 'tamborine', tamborine: 'tamborine', tambourines: 'tamborine', tamb: 'tamborine',
  // Sub / 808
  '808': '808', '808s': '808', eightoheight: '808', sub: '808', subs: '808',
  // One-shot FX elements
  hit: 'hit', hits: 'hit', stab: 'hit', stabs: 'hit',
  impact: 'impact', impacts: 'impact', boomimpact: 'impact', cinematic: 'impact',
  riser: 'riser', risers: 'riser', uplifter: 'riser', uplifters: 'riser', uprise: 'riser',
  rise: 'riser',
  downlifter: 'downlifter', downlifters: 'downlifter', downer: 'downlifter', downshifter: 'downlifter',
  fall: 'downlifter', falls: 'downlifter',
  subdrop: 'sub-drop', drop: 'sub-drop', drops: 'sub-drop',
  sweep: 'sweep', sweeps: 'sweep', whoosh: 'sweep', whooshes: 'sweep', swoosh: 'sweep',
  texture: 'texture', textures: 'texture', atmos: 'texture', ambient: 'texture', noise: 'texture',
  zap: 'zap', zaps: 'zap', laser: 'zap', lasers: 'zap',
  // Generic FX folder → texture (safest neutral one-shot bucket)
  fx: 'texture', sfx: 'texture', effects: 'texture', effect: 'texture',
};

/**
 * Seed aliases: common producer folder names → canonical S&S instrument
 * category. Values MUST be keys of `INSTRUMENT_CATEGORY_TO_INSTRUMENT`
 * (instrument-classification.ts) so an imported instrument track's `role`
 * canonicalizes (HARMONIC) for the transition generator. Same normalization +
 * learned-override + plural-fold + substring rules as the drum table.
 */
export const INSTRUMENT_FOLDER_ALIASES: Readonly<Record<string, string>> = {
  // Bass
  bass: 'basses', basses: 'basses', sub: 'basses', subbass: 'basses', '808bass': '808-bass',
  reese: 'reese-bass', reesebass: 'reese-bass',
  // Keys / pianos
  piano: 'pianos', pianos: 'pianos', grand: 'pianos', upright: 'pianos',
  keys: 'keys', keyboard: 'keys', epiano: 'keys', rhodes: 'keys', wurli: 'keys', wurlitzer: 'keys',
  clav: 'keys', clavinet: 'keys', accordion: 'accordion',
  organ: 'organs', organs: 'organs',
  // Synth families
  synth: 'synths', synths: 'synths', poly: 'synths', analog: 'synths',
  lead: 'leads', leads: 'leads', acid: 'lead-acid', supersaw: 'lead-supersaw', fmlead: 'lead-fm',
  arp: 'synths', arps: 'synths',
  pad: 'pads', pads: 'pads', warmpad: 'pads',
  pluck: 'plucks', plucks: 'plucks', plucksynth: 'pluck-synth',
  // Acoustic / orchestral
  string: 'strings', strings: 'strings', violin: 'strings', viola: 'strings', cello: 'strings',
  ensemble: 'strings',
  brass: 'brass', horn: 'brass', horns: 'brass', trumpet: 'brass', trombone: 'brass', sax: 'brass',
  wind: 'winds', winds: 'winds', flute: 'winds', clarinet: 'winds', oboe: 'winds',
  bell: 'bells', bells: 'bells', glock: 'bells', glockenspiel: 'bells', celesta: 'bells',
  mallet: 'mallets', mallets: 'mallets', marimba: 'mallets', xylophone: 'mallets',
  vibraphone: 'mallets', vibes: 'mallets', timpani: 'timpani',
  // Plucked / fretted
  guitar: 'guitars', guitars: 'guitars', gtr: 'guitars', acousticguitar: 'guitars',
  banjo: 'banjos', banjos: 'banjos', mandolin: 'mandolin', sitar: 'sitar', harp: 'harp', harps: 'harp',
  // Voices + texture
  vocal: 'vocals', vocals: 'vocals', vox: 'vocals', voice: 'vocals', voices: 'vocals',
  choir: 'choir', choirs: 'choir',
  atmosphere: 'atmospheres', atmospheres: 'atmospheres', atmos: 'atmospheres', ambient: 'atmospheres',
  drone: 'drones', drones: 'drones', soundscape: 'soundscapes', soundscapes: 'soundscapes',
};
