/**
 * @jest-environment node
 *
 * #618: on a core project the panel BUS meters never moved. The SDK strip (2.70+) reads its meter from
 * `host.onPanelBusLevels`, and the host's listener kept only the entries keyed by the legacy marker
 * `bus:<pluginId>:<sceneId>`; the core keys its `panelBusLevels` stream by each bus's own id (sas-engine-core
 * levels.rs), so every entry was dropped. The listener now re-keys a core project's entries through the panel's
 * buses (`corePanelBusScenesOf`, the getPanelBusLevels ownership rule); a legacy project keeps the marker keying.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

type EngineListener = (event: { eventName: string; params: Record<string, unknown> }) => void;
const engineListeners: EngineListener[] = [];

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn((listener: EngineListener) => {
    engineListeners.push(listener);
    return (): void => {
      engineListeners.splice(engineListeners.indexOf(listener), 1);
    };
  }),
}));
jest.mock('../panel-bus-level-stream', () => ({ acquirePanelBusLevelStream: jest.fn(() => () => undefined) }));

import { BASS_BUS, FakeCoreS7 } from './fixtures/core-s7-fake-core';
import { installFakeCoreS6, uninstallFakeCoreS6 } from './fixtures/core-s6-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreScene } from '../core-document';
import { corePanelBusScenesOf } from '../core-host-methods';
import { PanelBusMethods } from '../plugin-host-mixins/bus';
import type { PanelBusLevelsUpdate } from '../../../shared/types/plugin-sdk.types';

/** The bus mixin over the two fields its stream listener reads. */
class Base {
  constructor(readonly pluginId: string, public activeSceneId: string | null) {}
}
const Host = PanelBusMethods(Base as unknown as Parameters<typeof PanelBusMethods>[0]);
type BusHost = InstanceType<typeof Host>;
const host = (pluginId: string, activeSceneId: string | null = IDS.verse): BusHost =>
  new (Host as unknown as new (p: string, s: string | null) => BusHost)(pluginId, activeSceneId);

function emit(buses: Array<Record<string, unknown>>): void {
  for (const l of [...engineListeners]) l({ eventName: 'panelBusLevels', params: { buses } });
}

function listen(h: BusHost): { got: PanelBusLevelsUpdate[][]; stop: () => void } {
  const got: PanelBusLevelsUpdate[][] = [];
  const stop = h.onPanelBusLevels((u: PanelBusLevelsUpdate[]) => got.push(u));
  return { got, stop };
}

const level = (panelBusId: string, leftDb: number): Record<string, unknown> => ({ panelBusId, leftDb, rightDb: leftDb - 1, clipped: false });

afterEach(() => {
  engineListeners.length = 0;
  jest.restoreAllMocks();
});

describe('#618 onPanelBusLevels on a core project (the core keys the stream by bus id)', () => {
  let drumBus: string;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    installFakeCoreS6(new FakeCoreS7());
    const doc = activeCoreDocument()?.doc;
    if (!doc) throw new Error('no core document');
    const verse = findCoreScene(doc.project, IDS.verse)?.scene;
    const drums = verse?.tracks.find((t) => t.meta['app.owner'] === 'sas-drum');
    if (!drums?.busId) throw new Error('the fixture drum track has no bus');
    drumBus = drums.busId;
  });

  afterEach(() => {
    uninstallFakeCoreS6();
  });

  it('maps each panel\'s own bus to its scene; an ambiguous panel has none', () => {
    expect(corePanelBusScenesOf('sas-bass')).toEqual(new Map([[BASS_BUS, IDS.verse]]));
    expect(corePanelBusScenesOf('sas-drum')).toEqual(new Map([[drumBus, IDS.verse]]));
    expect(corePanelBusScenesOf('sas-synth')).toEqual(new Map());
  });

  it('passes the core\'s bus-id entries to the owning panel, re-keyed by scene (the meter moves)', () => {
    const bass = listen(host('sas-bass'));
    const drum = listen(host('sas-drum'));
    const synth = listen(host('sas-synth'));
    emit([level(BASS_BUS, -6), level(drumBus, -9), level('77777777-7777-4777-8777-777777777777', -3)]);
    expect(bass.got).toEqual([[{ sceneId: IDS.verse, leftDb: -6, rightDb: -7, clipped: false }]]);
    expect(drum.got).toEqual([[{ sceneId: IDS.verse, leftDb: -9, rightDb: -10, clipped: false }]]);
    expect(synth.got).toEqual([[]]);
    // the stopped frame floors the meter
    emit([level(BASS_BUS, -100)]);
    expect(bass.got[1]).toEqual([{ sceneId: IDS.verse, leftDb: -100, rightDb: -101, clipped: false }]);
    for (const l of [bass, drum, synth]) l.stop();
    expect(engineListeners).toHaveLength(0);
  });

  it('a legacy marker never reaches a panel on a core project, and the legacy realize retry never runs', () => {
    const h = host('sas-bass');
    const retry = jest.spyOn(h, 'panelBusRetryRealize').mockResolvedValue(undefined);
    const bass = listen(h);
    emit([level(`bus:sas-bass:${IDS.verse}`, -6)]);
    expect(bass.got).toEqual([[]]);
    expect(retry).not.toHaveBeenCalled();
    bass.stop();
  });
});

describe('#618 onPanelBusLevels with no core project (the legacy marker keying, unchanged)', () => {
  it('re-keys `bus:<plugin>:<scene>` by scene, drops other panels\' and bare ids, and nudges an unrealized bus', () => {
    const h = host('sas-bass', 'scene-1');
    const retry = jest.spyOn(h, 'panelBusRetryRealize').mockResolvedValue(undefined);
    const bass = listen(h);
    emit([level('bus:sas-bass:scene-1', -6), level('bus:sas-drum:scene-1', -9), level(BASS_BUS, -3)]);
    expect(bass.got).toEqual([[{ sceneId: 'scene-1', leftDb: -6, rightDb: -7, clipped: false }]]);
    expect(retry).toHaveBeenCalledWith('scene-1');
    bass.stop();
  });
});
