/**
 * Undo per device (S-197, D-081 point 7): own edits only, as new ops; a
 * remote edit to the same field since is kept (that op skipped); redo
 * reverses exactly what the undo did.
 */
import { describe, expect, it } from 'vitest';

import { applyOps, seedDoc, asArrangementId, type ArrangementDoc, type Op, type SceneCatalog, type TrackId, type VariantId } from '@signalsandsorcery/arranger-contract';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { DeviceUndo } from '../deviceUndo';

const CATALOG = JSON.parse(readFileSync(resolve(__dirname, '../../../../contract/fixtures/literal/catalog.json'), 'utf8')) as SceneCatalog;
const V = (s: string) => s as VariantId;
const T = (s: string) => s as TrackId;
const ctx = { catalog: CATALOG };
const seeded = (): ArrangementDoc => seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });

/** A host doing what the page does: apply, record the inverse; undo / redo through the stack. */
function host(start = seeded()) {
  let doc = start;
  const undo = new DeviceUndo();
  return {
    undo,
    get doc() {
      return doc;
    },
    edit(label: string, ops: Op[]) {
      const r = applyOps(doc, ops, ctx);
      doc = r.doc!;
      undo.record(label, r.inverse);
    },
    remote(ops: Op[]) {
      doc = applyOps(doc, ops, ctx).doc!;
      undo.remote(ops);
    },
    stepUndo() {
      const s = undo.undo();
      if (!s) return null;
      const r = applyOps(doc, s.ops, ctx);
      doc = r.doc!;
      undo.undone(s.label, r.inverse);
      return s;
    },
    stepRedo() {
      const s = undo.redo();
      if (!s) return null;
      const r = applyOps(doc, s.ops, ctx);
      doc = r.doc!;
      undo.redone(s.label, r.inverse);
      return s;
    },
  };
}

const kickOff: Op = { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: 'off' };
const kickFade: Op = { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 4 };

describe('DeviceUndo', () => {
  it('undo / redo own edits as new ops, newest first; a new edit clears redo', () => {
    const h = host();
    const start = h.doc;
    h.edit('Turn off kick1', [kickOff]);
    h.edit('Fade in kick1', [kickFade]);
    expect(h.stepUndo()!.title).toBe('Undo Fade in kick1');
    expect(h.stepUndo()!.title).toBe('Undo Turn off kick1');
    expect(h.doc).toEqual(start);
    expect(h.undo.canUndo()).toBe(false);
    expect(h.stepRedo()!.title).toBe('Redo Turn off kick1');
    expect(h.doc.variants[V('arr:v1')].layers[T('t_a_kick')]).toEqual({ play: 'off' });
    h.edit('Mute bass1', [{ op: 'set_track_mute', trackId: T('t_a_bass'), muted: true }]);
    expect(h.undo.canRedo()).toBe(false);
  });

  it("another device's later change to the same field is kept: that op is skipped; other fields still undo", () => {
    const h = host();
    h.edit('Turn off kick1 + fade', [kickOff, kickFade]);
    h.remote([{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0011' } }]); // the phone changed play
    const s = h.stepUndo()!;
    expect([s.ops.map((op) => op.op), s.skipped]).toEqual([['set_layer_fade'], 1]);
    expect(h.doc.variants[V('arr:v1')].layers[T('t_a_kick')]).toEqual({ play: { mask: '0011' } }); // the phone's play kept, our fade undone
  });

  it('remote changes to other fields never block; unknown remote changes (null) block everything', () => {
    const h = host();
    h.edit('Turn off kick1', [kickOff]);
    h.remote([{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: true }]);
    expect(h.stepUndo()!.skipped).toBe(0);
    const g = host();
    g.edit('Turn off kick1', [kickOff]);
    g.undo.remote(null);
    expect(g.stepUndo()!).toMatchObject({ ops: [], skipped: 1 });
  });
});
