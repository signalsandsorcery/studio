/** Stage A — scene profiling: energy + role structure from the manifest. */
import type { BundleManifest, ManifestScene, ManifestStem } from './manifest';
import { isAccentStamp } from './rhythm';
import { bucketForRole, normalizeRole } from './theory';

export interface SceneProfile {
  sceneId: string;
  name: string;
  bars: number;
  timeSignature: string;
  key: string | null;
  energy: number; // 0..1
  hasKick: boolean;
  hasBass: boolean;
  stems: ManifestStem[];
  stemsByBucket: Map<number, ManifestStem[]>;
}

const KICK_ROLES = new Set(['kicks', 'drums', '808s']);
const BASS_ROLES = new Set(['bass', '808s']);

function norm(value: number, lo: number, hi: number): number {
  if (hi <= lo) return 0;
  return Math.min(1, Math.max(0, (value - lo) / (hi - lo)));
}

export function profileScene(scene: ManifestScene): SceneProfile {
  // Mix-asset stems are a placement palette, not layers — they must not
  // inflate the scene's energy/density or enter rosters/buckets.
  const stems = scene.stems.filter(
    (s) => !(s.asset_kind === 'hit' || s.asset_kind === 'riser' || s.asset_kind === 'shot')
  );
  // FILL stems (layer_kind:'fill') stay in `stems` — they ARE lanes — but
  // they're mostly-silent punctuation borrowing drum-kit roles, so they must
  // not read as groove foundation or inflate density/energy.
  // Downbeat ACCENT loops (brain-0.20.0) are punctuation too — out of the
  // energy/density/bucket reads, exactly like fills.
  const coreStems = stems.filter((s) => s.layer_kind !== 'fill' && !isAccentStamp(s.rhythm_stamp));
  const hasKick = coreStems.some((s) => KICK_ROLES.has(normalizeRole(s.role) ?? ''));
  const hasBass = coreStems.some((s) => BASS_ROLES.has(normalizeRole(s.role) ?? ''));
  const lufsValues = coreStems
    .map((s) => s.lufs_i)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const meanLufs =
    lufsValues.length > 0 ? lufsValues.reduce((a, b) => a + b, 0) / lufsValues.length : -18;

  const energy =
    0.4 * norm(coreStems.length, 1, 10) +
    0.3 * (hasKick ? 1 : 0) +
    0.15 * (hasBass ? 1 : 0) +
    0.15 * norm(meanLufs, -24, -8);

  const stemsByBucket = new Map<number, ManifestStem[]>();
  for (const stem of coreStems) {
    const bucket = bucketForRole(stem.role);
    const list = stemsByBucket.get(bucket) ?? [];
    list.push(stem);
    stemsByBucket.set(bucket, list);
  }

  return {
    sceneId: scene.scene_id,
    name: scene.name,
    bars: scene.bars,
    timeSignature: scene.time_signature,
    key: scene.key ?? null,
    energy: Math.round(energy * 100) / 100,
    hasKick,
    hasBass,
    stems,
    stemsByBucket,
  };
}

export function profileBundle(manifest: BundleManifest): Map<string, SceneProfile> {
  const profiles = new Map<string, SceneProfile>();
  for (const scene of manifest.scenes) {
    profiles.set(scene.scene_id, profileScene(scene));
  }
  return profiles;
}
