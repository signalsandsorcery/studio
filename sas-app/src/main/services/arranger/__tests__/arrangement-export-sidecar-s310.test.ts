/**
 * S-310 — the export 1.1 helpers (arrangement-export-sidecar.ts), pure: the revision, the contract hash,
 * the files' layer ids, the "/" bundle paths and the path-free rewrite. The real exports (and their schema
 * validation) are in arrangement-export-schema-s310.test.ts.
 */
import { createHash } from 'crypto';
import * as path from 'path';
import { canonicalJson, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';

import {
  bundlePath,
  contractSha256,
  exportRevision,
  fileLayerIds,
  pathFreeText,
  withoutPath,
  type PlanTrackKeys,
} from '../arrangement-export-sidecar';
import { companionTrackKey, layerIdOfTrackKey } from '../arrangement-planner-keys';
import { docHash } from '../sync/sync-ops';

const HEX64 = /^[0-9a-f]{64}$/;

describe('contractSha256', () => {
  it('lowercase hex sha256 of the canonical JSON: key order does not matter', () => {
    const a = contractSha256({ v: 1, b: [2, { y: 1, x: 2 }], a: 'é' });
    expect(a).toMatch(HEX64);
    expect(contractSha256({ a: 'é', b: [2, { x: 2, y: 1 }], v: 1 })).toBe(a);
    expect(a).toBe(createHash('sha256').update('{"a":"é","b":[2,{"x":2,"y":1}],"v":1}', 'utf8').digest('hex'));
    expect(contractSha256({ v: 1, b: [{ x: 2, y: 1 }, 2], a: 'é' })).not.toBe(a); // array order does
  });
});

describe('exportRevision', () => {
  const doc = { id: 'arr-1', name: 'Album mix', instances: {} } as unknown as ArrangementDoc;

  it('seq is the op log head; none recorded → 0', () => {
    expect(exportRevision(41, doc).seq).toBe(41);
    expect(exportRevision(null, doc).seq).toBe(0);
    expect(exportRevision(undefined, doc).seq).toBe(0);
  });

  it("docHash is the sync API's doc_hash: sha256 of the doc's canonical JSON", () => {
    const r = exportRevision(3, doc);
    expect(r.docHash).toBe(docHash(doc));
    expect(r.docHash).toBe(createHash('sha256').update(canonicalJson(doc), 'utf8').digest('hex'));
    expect(exportRevision(3, { ...doc, name: 'Radio edit' } as ArrangementDoc).docHash).not.toBe(r.docHash);
  });
});

describe('fileLayerIds', () => {
  const key = (scene: string, track: string): string => `${scene}|${track}`;
  const tracks: PlanTrackKeys[] = [
    { trackKey: key('sA', 'kick-uuid'), busKey: null, muted: false },
    { trackKey: key('sA', 'pad-uuid'), busKey: 'sA|pads', muted: false },
    { trackKey: key('sA', 'choir-uuid'), busKey: 'sA|pads', muted: true },
    { trackKey: companionTrackKey(key('sA', 'pad-uuid')), busKey: 'sA|pads', muted: false },
  ];

  it('mix / master carry none', () => {
    expect(fileLayerIds({ kind: 'mix' }, tracks)).toBeUndefined();
    expect(fileLayerIds({ kind: 'master' }, tracks)).toBeUndefined();
  });

  it('a layer stem: its catalog track id, the treatment companion folded into its layer (once)', () => {
    expect(fileLayerIds({ kind: 'stem', trackKeys: [key('sA', 'pad-uuid'), companionTrackKey(key('sA', 'pad-uuid'))] }, tracks)).toEqual(['pad-uuid']);
    expect(fileLayerIds({ kind: 'editable', trackKeys: [key('sA', 'kick-uuid')] }, tracks)).toEqual(['kick-uuid']);
  });

  it('a panel stem: the AUDIBLE layers on its buses (a muted one is not in it)', () => {
    expect(fileLayerIds({ kind: 'stem', busKeys: ['sA|pads'] }, tracks)).toEqual(['pad-uuid']);
  });

  it('layerIdOfTrackKey inverts trackKeyOf, companions included', () => {
    expect(layerIdOfTrackKey('scene-1|3f2a-uuid')).toBe('3f2a-uuid');
    expect(layerIdOfTrackKey(companionTrackKey('scene-1|3f2a-uuid'))).toBe('3f2a-uuid');
  });
});

describe('paths', () => {
  const folder = path.join(path.sep, 'Users', 'someone', 'Music', 'Exports', 'Album mix 2026-10-10 0930');

  it('bundlePath is bundle-relative with "/" separators', () => {
    expect(bundlePath(folder, path.join(folder, 'Stems', '01 Kick (Verse).wav'))).toBe('Stems/01 Kick (Verse).wav');
    expect(bundlePath(folder, path.join(folder, 'Album mix.wav'))).toBe('Album mix.wav');
  });

  it('pathFreeText: inside the bundle → bundle-relative; the home → "~"', () => {
    const ctx = { folder, home: path.join(path.sep, 'Users', 'someone') };
    expect(pathFreeText(`${path.join(folder, 'Stems', '02 Pad.wav')}: 1 ch vs the Mix's 2`, ctx)).toBe(`${path.join('Stems', '02 Pad.wav')}: 1 ch vs the Mix's 2`);
    expect(pathFreeText(`cache at ${path.join(ctx.home, 'Library', 'x.wav')}`, ctx)).toBe(`cache at ${path.join('~', 'Library', 'x.wav')}`);
    expect(pathFreeText('no path here', ctx)).toBe('no path here');
  });

  it('withoutPath drops only the path', () => {
    expect(withoutPath({ path: '/abs/x.wav', integratedLufs: -14, truePeakDbtp: -1 })).toEqual({ integratedLufs: -14, truePeakDbtp: -1 });
  });
});
