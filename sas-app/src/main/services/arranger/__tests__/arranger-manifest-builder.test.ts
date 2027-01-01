import {
  ArrangerSceneInput,
  buildBundleManifest,
  canonicalJson,
  sha256OfJson,
} from '../manifest-builder';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function scene(overrides?: Partial<ArrangerSceneInput>): ArrangerSceneInput {
  return {
    sceneId: 'sc_1',
    name: 'Dusk',
    position: 0,
    bars: 8,
    timeSignature: '4/4',
    stems: [
      {
        trackId: 't_kick',
        name: 'Kick',
        role: 'kicks',
        family: 'neutral',
        volume: 0.8,
        pan: 0,
        sha256: SHA_A,
        sizeBytes: 1000,
      },
      {
        trackId: 't_pad',
        name: 'Pad',
        role: 'pads',
        family: 'harmonic',
        volume: 0.7,
        pan: -0.2,
        sha256: SHA_B,
        sizeBytes: 2000,
      },
    ],
    ...overrides,
  };
}

const project = { title: 'Test', bpm: 120, canonicalSampleRate: 48000 };

describe('buildBundleManifest', () => {
  it('produces the gateway bundle/0 shape with files referencing stems', () => {
    const manifest = buildBundleManifest(project, [scene()], [
      { position: 0, sceneId: 'sc_1', repeatCount: 2 },
    ]);
    expect(manifest.manifest_version).toBe('bundle/0');
    expect(manifest.project).toEqual({ title: 'Test', bpm: 120, canonical_sample_rate: 48000 });
    expect(manifest.files).toHaveLength(2);
    expect(manifest.files[0]).toEqual({
      sha256: SHA_A,
      size_bytes: 1000,
      logical_path: 'stems/sc_1/t_kick.wav',
      kind: 'stem',
    });
    const stemHashes = manifest.scenes[0].stems.map((s) => s.content_hash);
    expect(stemHashes).toEqual([SHA_A, SHA_B]);
    expect(manifest.performance_stack).toEqual([
      { position: 0, scene_id: 'sc_1', repeat_count: 2 },
    ]);
  });

  it('synthesizes a stack from scene order when no stack rows exist', () => {
    const manifest = buildBundleManifest(project, [scene()], []);
    expect(manifest.performance_stack).toEqual([
      { position: 0, scene_id: 'sc_1', repeat_count: 1 },
    ]);
  });

  it('drops stack nodes pointing at scenes that were not pushed', () => {
    const manifest = buildBundleManifest(project, [scene()], [
      { position: 0, sceneId: 'sc_ghost', repeatCount: 4 },
      { position: 1, sceneId: 'sc_1', repeatCount: 3 },
    ]);
    expect(manifest.performance_stack).toEqual([
      { position: 0, scene_id: 'sc_1', repeat_count: 3 },
    ]);
  });

  it('clamps repeat counts into the gateway-accepted [1, 16] range', () => {
    const manifest = buildBundleManifest(project, [scene()], [
      { position: 0, sceneId: 'sc_1', repeatCount: 99 },
    ]);
    expect(manifest.performance_stack[0].repeat_count).toBe(16);
  });

  it('rejects unsupported bar counts, empty scenes, and bad hashes', () => {
    expect(() => buildBundleManifest(project, [scene({ bars: 5 })], [])).toThrow(/bar count/);
    expect(() => buildBundleManifest(project, [scene({ stems: [] })], [])).toThrow(
      /no renderable layers/
    );
    const bad = scene();
    bad.stems[0].sha256 = 'nope';
    expect(() => buildBundleManifest(project, [bad], [])).toThrow(/invalid sha256/);
    expect(() => buildBundleManifest(project, [], [])).toThrow(/no pushable scenes/);
  });
});

describe('layer-kind tagging (additive bundle/0 fields — drum fills)', () => {
  it('emits layer_kind only when set', () => {
    const tagged = scene();
    tagged.stems[0] = {
      ...tagged.stems[0],
      trackId: 't_fill',
      name: 'Fill 1 · snare',
      role: 'snare',
      layerKind: 'fill',
    };
    const manifest = buildBundleManifest(project, [tagged], []);
    expect(manifest.scenes[0].stems[0].layer_kind).toBe('fill');
    expect('layer_kind' in manifest.scenes[0].stems[1]).toBe(false);
  });

  it('fill-free manifests carry no layer_kind key (bundle-hash compat)', () => {
    const manifest = buildBundleManifest(project, [scene()], []);
    expect(JSON.stringify(manifest)).not.toContain('layer_kind');
  });
});

describe('mix-asset tagging (additive bundle/0 fields)', () => {
  it('emits asset_kind and asset.sample_name only when set', () => {
    const tagged = scene();
    tagged.stems[0] = {
      ...tagged.stems[0],
      trackId: 't_hit',
      name: 'Hit 1',
      role: 'fx',
      assetKind: 'hit',
      assetSampleName: 'impact-cinematic.wav',
    };
    const manifest = buildBundleManifest(project, [tagged], []);
    expect(manifest.scenes[0].stems[0].asset_kind).toBe('hit');
    expect(manifest.scenes[0].stems[0].asset).toEqual({ sample_name: 'impact-cinematic.wav' });
    // The untagged sibling carries neither key.
    expect('asset_kind' in manifest.scenes[0].stems[1]).toBe(false);
    expect('asset' in manifest.scenes[0].stems[1]).toBe(false);
  });

  it('omits asset.sample_name when only the kind is known', () => {
    const tagged = scene();
    tagged.stems[0] = { ...tagged.stems[0], assetKind: 'riser' };
    const manifest = buildBundleManifest(project, [tagged], []);
    expect(manifest.scenes[0].stems[0].asset_kind).toBe('riser');
    expect('asset' in manifest.scenes[0].stems[0]).toBe(false);
  });

  it('asset-free manifests are byte-identical to the pre-tagging shape', () => {
    // The load-bearing compat property: a project with no mix assets must
    // produce the same canonical JSON (and therefore the same bundle_hash)
    // as before the asset_kind fields existed.
    const manifest = buildBundleManifest(project, [scene()], []);
    const json = canonicalJson(manifest);
    expect(json).not.toContain('asset');
    expect(sha256OfJson(manifest)).toBe(sha256OfJson(buildBundleManifest(project, [scene()], [])));
  });
});

describe('alt-track groups (additive bundle/0 fields)', () => {
  it('emits alt_group_id + alt_group_order for grouped stems only', () => {
    const grouped = scene();
    grouped.stems[0] = { ...grouped.stems[0], altGroupId: 'grp-1', altGroupOrder: 0 };
    grouped.stems[1] = { ...grouped.stems[1], altGroupId: 'grp-1', altGroupOrder: 1 };
    const manifest = buildBundleManifest(project, [grouped], []);
    expect(manifest.scenes[0].stems[0]).toMatchObject({
      alt_group_id: 'grp-1',
      alt_group_order: 0,
    });
    expect(manifest.scenes[0].stems[1]).toMatchObject({
      alt_group_id: 'grp-1',
      alt_group_order: 1,
    });
  });

  it('leaves ungrouped siblings without either key', () => {
    const partial = scene();
    partial.stems[0] = { ...partial.stems[0], altGroupId: 'grp-1', altGroupOrder: 0 };
    const manifest = buildBundleManifest(project, [partial], []);
    expect('alt_group_id' in manifest.scenes[0].stems[1]).toBe(false);
    expect('alt_group_order' in manifest.scenes[0].stems[1]).toBe(false);
  });

  it('defaults a missing order to 0 rather than dropping the membership', () => {
    const grouped = scene();
    grouped.stems[0] = { ...grouped.stems[0], altGroupId: 'grp-1' };
    const manifest = buildBundleManifest(project, [grouped], []);
    expect(manifest.scenes[0].stems[0].alt_group_order).toBe(0);
  });

  it('emits panel_id for the lanes of one part only (S-316)', () => {
    const lanes = scene();
    lanes.stems[0] = { ...lanes.stems[0], panelId: 'p_arp' };
    const [first, second] = buildBundleManifest(project, [lanes], []).scenes[0].stems;
    expect(first.panel_id).toBe('p_arp');
    expect('panel_id' in second).toBe(false);
    expect(canonicalJson(buildBundleManifest(project, [scene()], []))).not.toContain('panel_id');
  });

  it('alternatives-free manifests keep their pre-feature bundle hash', () => {
    // Same compat property the asset tagging holds: a project that never
    // grouped anything must hash identically to before the fields existed.
    const manifest = buildBundleManifest(project, [scene()], []);
    expect(canonicalJson(manifest)).not.toContain('alt_group');
  });
});

describe('canonical hashing (gateway parity)', () => {
  it('sorts keys recursively and is insensitive to insertion order', () => {
    const a = canonicalJson({ b: 1, a: { d: [1, 2], c: 3 } });
    const b = canonicalJson({ a: { c: 3, d: [1, 2] }, b: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"c":3,"d":[1,2]},"b":1}');
  });

  it('hash is stable for equivalent manifests', () => {
    const m1 = buildBundleManifest(project, [scene()], []);
    const m2 = buildBundleManifest(project, [scene()], []);
    expect(sha256OfJson(m1)).toBe(sha256OfJson(m2));
    expect(sha256OfJson(m1)).toMatch(/^[0-9a-f]{64}$/);
  });
});
