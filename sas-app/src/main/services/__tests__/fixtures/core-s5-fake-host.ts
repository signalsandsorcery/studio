/**
 * S-497 (L5 S5): the S4 fake core with panel ownership, over the S3 fixture project "Song": tracks carry
 * `meta['app.owner']` (Bass + Drums: `sas-bass`; Synth Lead + Synth Lead 2: `sas-synth`; the chorus Pad: nobody).
 * The chorus is moved to D major (a key whose scale differs from C major, for the scale-enforcement test).
 *
 * The D26 joins are the S4 fake's, which model the core's (`crates/model/src/log.rs` `joins`): a gesture token joins
 * the step on top within 1,500 ms of its last entry (on the fake's clock `now`) and below 256 entries.
 * Nothing here opens a socket or touches the disk.
 */

import { FakeCore } from './core-s4-fake-core';
import { IDS } from './core-s3-transcripts';

type Json = Record<string, unknown>;

function trackOf(project: Json, id: string): Json | null {
  for (const d of project.decks as Array<{ scenes: Json[] }>) {
    for (const s of d.scenes) for (const t of s.tracks as Json[]) if (t.id === id) return t;
  }
  return null;
}

function sceneOf(project: Json, id: string): Json | null {
  for (const d of project.decks as Array<{ scenes: Json[] }>) for (const s of d.scenes) if (s.id === id) return s;
  return null;
}

export class FakeHostCore extends FakeCore {
  constructor() {
    super();
    const own = (id: string, owner: string): void => {
      const t = trackOf(this.project, id);
      if (t) t.meta = { 'app.owner': owner };
    };
    own(IDS.bass, 'sas-bass');
    own(IDS.drums, 'sas-bass');
    own(IDS.lead, 'sas-synth');
    own(IDS.lead2, 'sas-synth');
    const chorus = sceneOf(this.project, IDS.chorus);
    if (chorus) chorus.key = { tonic: 'D', mode: 'major' };
  }

  /** The gesture groups of the intent.submit calls, in order. */
  groups(): Array<string | undefined> {
    return this.submits().map((s) => (typeof s.group === 'string' ? s.group : undefined));
  }
}
