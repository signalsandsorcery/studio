// Compiled like sas-app's main process (module commonjs, moduleResolution
// node): the package must resolve through its top-level `types` / `main`.
import {
  applyOps,
  lowerLiteral,
  planGeometry,
  type ArrangementDoc,
  type SceneCatalog,
  type SectionLane,
} from '@signalsandsorcery/arranger-contract';

export function smoke(doc: ArrangementDoc, catalog: SceneCatalog): number {
  const lane: SectionLane = { stem_ref: 'x', enter_bar: 1, fade_in_beats: 0, exit_bar: 3, source_offset_beats: 2 };
  const lowered = lowerLiteral(applyOps(doc, []).doc ?? doc, catalog);
  return planGeometry(lowered, catalog, { bpm: 120 }).totalBeats + lane.enter_bar;
}
