// Compiled like the hosts: sas-app's main/renderer tsc (moduleResolution node)
// and a Vite renderer (bundler). The package must resolve through dist/types.
import type { ArrangementDoc, Op, SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { ArrangerTimeline, paintOps, type ArrangerTimelineProps } from '@signalsandsorcery/arranger-ui';

export function Host(props: { doc: ArrangementDoc; catalog: SceneCatalog; apply: (ops: Op[], label: string) => void }) {
  const extra: Partial<ArrangerTimelineProps> = { readOnly: false, zoom: 16 };
  return <ArrangerTimeline doc={props.doc} catalog={props.catalog} onOps={props.apply} {...extra} />;
}

export const paint = paintOps;
