/**
 * @jest-environment node
 *
 * S-497 (L5 S5): the guard of the host-method ledger for core projects (plugin-host-core-classification.ts). The
 * PluginHost coverage ledger already holds every method of the SDK's PluginHost interface
 * (plugin-host-coverage.test.ts); this test fails when:
 *   - a method of the coverage ledger is not classified for core projects (classify it: route, as-is or unsupported);
 *   - the core ledger names a method the coverage ledger does not know (a rename or a removal left it behind);
 *   - a `route` method has no core handler, or a core handler has no `route` entry;
 *   - a project-writing method (the write gate's list) runs `as-is`: its legacy body would write the music DB;
 *   - a routed track write names an S4 tool that is not core-routed (its legacy handler would run), or a handler
 *     reaches the registry other than through `runTool(call, '<literal tool>'` (r2, mutant M10);
 *   - r2 (red team B3, mutant M1): an `as-is` method's legacy body calls a routed method internally (its legacy
 *     implementation would read the music DB), or reads project rows (`getDatabase`, `this.projectId`,
 *     `this.dataService`, `projectBindingService`) beyond the reviewed allowances below; the DB-reading reads stay
 *     `unsupported`.
 */
import { describe, it, expect, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: jest.fn(), onSharedEngineEvent: jest.fn() }));
jest.mock('../../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: jest.fn(() => null) } }));

import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { EXCLUDED_HOST_METHODS, HOST_METHOD_TOOL_MAP } from '../../tools/plugin-host-coverage-ledger';
import {
  CORE_ROUTED_HOST_METHODS,
  HOST_CORE_CLASSIFICATION,
  classifyHostMethodForCore,
  coreHostUnavailableReason,
  coreHostUnsupportedError,
} from '../plugin-host-core-classification';
import { CORE_HOST_HANDLERS } from '../core-host-methods';
import { shouldGateHostMethod } from '../project-write-gate';
import { CORE_ROUTED_TOOLS } from '../../tools/tool-core-classification';

const LEDGER = new Set([...Object.keys(HOST_METHOD_TOOL_MAP), ...Object.keys(EXCLUDED_HOST_METHODS)]);

/** Project-writing by the write gate's lists, but machine-only in fact: the sample LIBRARY import. */
// S-577 AMEND (D-452): importSamples left this list (on hold on core); fitSampleToScene is routed (scratch fit).
const AS_IS_WRITERS_ALLOWED = new Set<string>([]);

/** The legacy bodies of every host method (PluginHostImpl and its mixins), by name. */
function hostBodies(): Map<string, string> {
  const dir = path.join(__dirname, '..');
  const files = [path.join(dir, 'plugin-host-impl.ts'), ...fs.readdirSync(path.join(dir, 'plugin-host-mixins')).filter((f) => f.endsWith('.ts')).map((f) => path.join(dir, 'plugin-host-mixins', f))];
  const out = new Map<string, string>();
  for (const f of files) {
    const sf = ts.createSourceFile(f, fs.readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node): void => {
      if ((ts.isMethodDeclaration(n) || ts.isPropertyDeclaration(n)) && n.name && ts.isIdentifier(n.name)) {
        out.set(n.name.text, `${out.get(n.name.text) ?? ''}\n${n.getText(sf)}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** Host methods whose implementation is core-aware itself (r2, B3): an as-is body may call them. */
const CORE_AWARE_INTERNAL = new Set(['getMusicalContext']);

/** Reviewed project-data reads in as-is bodies, each harmless on a core project (the reason says why). */
const AS_IS_PROJECT_READS_ALLOWED: Readonly<Record<string, string>> = {
  executeAppTool: 'auto-binds a scene from the legacy binding, which is null on a core project; the registry classifies the tool',
  getSecret: 'the plugin_secrets machine table',
  storeSecret: 'the plugin_secrets machine table',
  deleteSecret: 'the plugin_secrets machine table',
  generateWithLLM: 'the groove digest runs only when this.projectId is set, which it never is on a core project',
  getAvailableInstruments: "the plugin's global recent-instruments key (dataService 'global'), machine state",
  onSongLyricsChanged: 'a listener filtered by this.projectId; on a core project it reads the side file (S-502 readBoundSongLyrics)',
};

/** Reads whose legacy bodies read project rows: they must stay unsupported until a core handler exists (M1). */
// S-502 (S7): getSongLyrics, getArrangementOutline and getPanelBusState left this list: each has a core handler now.
// Plugin hosting (core-plugin-hosting.ts): getGenerationContext, getTrackInstrument, getTrackSound, getPluginState,
// getRawPluginState and getTrackExternalFx left this list: each has a core handler now.
// S-577 (core-sample-tracks.ts): getPluginSampleTracks, getSampleTrackInfo and listSceneAudioTracks left this list.
// S-578: getTrackFreezeState left this list: it is derived from the document (core-track-freeze.ts).
// S-592: getAnimateState and listSceneTracks left this list: the Animate panel's specs are its scene data in the
// document and its census the document's tracks (core-animate.ts).
const DB_READS_STAY_UNSUPPORTED: string[] = [
  // S-637: getCuePoints, getRawCuePoints, getTrimWindow, getAudioOffsetSamples and getRawAudioFilePath left this list:
  // they are ROUTED to core handlers that read the clip's placement and meta and the track's data in the document
  // (core-audio-clip-edit.ts), so their plugin_data-reading legacy bodies never run on core.
  // J2 (S-871): listSceneFamilyTracks, listImportableTracks and readImportableTrackMidi left this list: they are ROUTED
  // to core handlers that read the document (core-track-import.ts, core-host-methods.ts).
  // S-600: getAltGroupPinStates left this list: it is ROUTED to a core handler that answers the empty map (no alt group
  // can exist on a core project), so its legacy body never runs there.
  // Trial 1 r3 (mgmt): getPanelBusSidechain / getPanelBusMotion left this list: they are ROUTED to core handlers that
  // answer the "never touched" defaults (core-host-methods.ts), so their DB-reading legacy bodies never run on core.
  // S-642: getTransportState left this list: it is ROUTED to a core handler that reads the core's transport.getState
  // (core-deck-host.ts), so its legacy body never runs on core.
];

describe('the host-method ledger for core projects', () => {
  it('classifies every method of the PluginHost coverage ledger', () => {
    const missing = [...LEDGER].filter((m) => !HOST_CORE_CLASSIFICATION.has(m));
    expect(missing).toEqual([]);
  });

  it('names no method the coverage ledger does not know', () => {
    const unknown = [...HOST_CORE_CLASSIFICATION.keys()].filter((m) => !LEDGER.has(m));
    expect(unknown).toEqual([]);
  });

  it('every route has a core handler, and every core handler a route', () => {
    const routes = [...HOST_CORE_CLASSIFICATION.entries()].filter(([, c]) => c.core === 'route').map(([m]) => m).sort();
    expect(routes).toEqual([...CORE_ROUTED_HOST_METHODS].sort());
    expect(Object.keys(CORE_HOST_HANDLERS).sort()).toEqual(routes);
  });

  it('no project-writing method runs its legacy body on a core project', () => {
    const asIsWriters = [...HOST_CORE_CLASSIFICATION.entries()]
      .filter(([m, c]) => c.core === 'as-is' && shouldGateHostMethod(m) && !AS_IS_WRITERS_ALLOWED.has(m))
      .map(([m]) => m);
    expect(asIsWriters).toEqual([]);
  });

  it('the S4 tools the routed track writes run are core-routed', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'core-host-methods.ts'), 'utf8');
    const used = [...src.matchAll(/runTool\(call, '([a-z_]+)'/g)].map((m) => m[1] as string);
    expect(used.length).toBeGreaterThan(5);
    expect(used.filter((t) => !CORE_ROUTED_TOOLS.includes(t))).toEqual([]);
  });

  it('B3/M1: no as-is body calls a routed method (except core-aware ones) or reads project rows beyond the reviewed list', () => {
    const bodies = hostBodies();
    const routed = CORE_ROUTED_HOST_METHODS.filter((m) => !CORE_AWARE_INTERNAL.has(m));
    const findings: string[] = [];
    for (const [m, c] of HOST_CORE_CLASSIFICATION) {
      if (c.core !== 'as-is') continue;
      const body = bodies.get(m);
      if (body === undefined) continue; // implemented outside the host class (the IPC subscription bridge)
      for (const r of routed) if (new RegExp(`this\\.${r}\\(`).test(body)) findings.push(`${m} calls this.${r}()`);
      if (/getDatabase\(|this\.projectId|this\.dataService|projectBindingService/.test(body) && !(m in AS_IS_PROJECT_READS_ALLOWED)) {
        findings.push(`${m} reads project data`);
      }
    }
    expect(findings).toEqual([]);
    // the allowances name as-is methods only (a reclassified method drops out of the list)
    expect(Object.keys(AS_IS_PROJECT_READS_ALLOWED).filter((m) => classifyHostMethodForCore(m).core !== 'as-is')).toEqual([]);
  });

  it('M1: the DB-reading reads stay unsupported', () => {
    expect(DB_READS_STAY_UNSUPPORTED.filter((m) => classifyHostMethodForCore(m).core !== 'unsupported')).toEqual([]);
  });

  it('Trial 1 r3 + S-573: the bus sidechain/motion reads AND writes are routed (core-plugin-hosting.ts (6))', () => {
    for (const m of ['getPanelBusSidechain', 'getPanelBusMotion', 'setPanelBusSidechain', 'setPanelBusMotion', 'setPanelBusVolume', 'setPanelBusMute', 'setPanelBusSolo', 'disengagePanelBus']) {
      expect([m, classifyHostMethodForCore(m).core]).toEqual([m, 'route']);
    }
    // S-649: the panel's row order is routed too (the scene's panelTrackOrder, ADR 0006 D34(d)).
    expect(classifyHostMethodForCore('reorderTracks').core).toBe('route');
  });

  it('M10: a core handler reaches the registry only through runTool with a literal tool name', () => {
    const src = fs
      .readFileSync(path.join(__dirname, '..', 'core-host-methods.ts'), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*(\*|\/\/|\/\*\*)/.test(l))
      .join('\n');
    expect([...src.matchAll(/runTool\(call, (?!')/g)]).toEqual([]);
    expect([...src.matchAll(/ToolRegistry/g)].length).toBe(2); // the import and the one execute, inside runTool
    expect(src).toMatch(/async function runTool[\s\S]*?const \{ ToolRegistry \} = await import\('\.\/tool-registry'\);[\s\S]*?ToolRegistry\.getInstance\(\)\.execute/);
  });

  it('S-577 (was B1/B2): writeAudioClip is routed now that the core joins a façade call to the D26 group (S-499)', () => {
    // core-sample-tracks.ts: the new clip added first (audio.addClip in the call's group), then the old ones removed:
    // one undo step, nothing changed on a failed add (core-sample-tracks.s577.test.ts).
    expect(classifyHostMethodForCore('writeAudioClip')).toEqual({ core: 'route' });
    expect(coreHostUnavailableReason('writeAudioClip')).toBeNull();
  });

  it('is fail-closed: an unknown method is unsupported; a dotted sub-method takes its root', () => {
    expect(classifyHostMethodForCore('someMethodAddedLater')).toEqual({ core: 'unsupported', family: 'later' });
    expect(classifyHostMethodForCore('settings.get')).toEqual({ core: 'as-is', why: 'machine' });
  });

  it('plugin hosting is routed; what the core does not serve is refused with its precise reason', () => {
    for (const m of ['createTrack', 'loadSynthPlugin', 'setTrackInstrument', 'setTrackDrumKit', 'setTrackInstrumentSampler', 'loadTrackExternalFx', 'setPluginState', 'setRawPluginState', 'shufflePreset', 'getGenerationContext']) {
      expect([m, classifyHostMethodForCore(m)]).toEqual([m, { core: 'route' }]);
    }
    // S-639 B3: applySurgeFxpPreset is routed (the legacy .fxp read + the core's plugin.setState)
    expect(classifyHostMethodForCore('applySurgeFxpPreset')).toEqual({ core: 'route' });
    // S-639 B4: applyManagedFxPreset is routed too: no plugin-hosting method is refused any more
    expect(classifyHostMethodForCore('applyManagedFxPreset')).toEqual({ core: 'route' });
    expect([...HOST_CORE_CLASSIFICATION.entries()].filter(([, c]) => c.core === 'unsupported' && c.family === 'plugin-hosting').map(([n]) => n)).toEqual([]);
    // S-871 P3a: importSamples imports into the project (the core's audio.import); the library writers stay refused
    expect(classifyHostMethodForCore('importSamples')).toEqual({ core: 'route' });
    expect(classifyHostMethodForCore('getSampleById')).toEqual({ core: 'route' });
    // #608: a stock folder pack installs on core (files only; PackDownloadService refuses a library pack)
    expect(classifyHostMethodForCore('startSamplePackDownload')).toEqual({ core: 'as-is', why: 'machine' });
    expect(classifyHostMethodForCore('openSampleImportWizard')).toEqual(expect.objectContaining({ core: 'unsupported', family: 'samples', deferred: 'core-gap' }));
    expect(coreHostUnavailableReason('openSampleImportWizard')).toMatch(/add the file to a track directly/);
    // S-572: the panel bus's effects are routed now (core-plugin-hosting.ts, the core's panelBus.* wire)
    expect(coreHostUnavailableReason('loadPanelBusFx')).toBeNull();
    // J2 (S-871): composeScene and the import readers are routed (core-host-methods.ts, core-track-import.ts)
    expect(coreHostUnavailableReason('composeScene')).toBeNull();
    const e = coreHostUnsupportedError('sas-synth', 'openSampleImportWizard');
    expect(e.name).toBe('PluginError');
    expect(e.code).toBe('NOT_IMPLEMENTED');
    expect(e.details).toEqual({ reason: 'UNSUPPORTED_IN_CORE_PROJECT', pluginId: 'sas-synth', method: 'openSampleImportWizard', family: 'samples', deferred: 'core-gap' });
    expect(coreHostUnavailableReason('setTrackMute')).toBeNull();
    // No plugin-hosting method still names B4: the core's plugin hosting is served.
    expect([...HOST_CORE_CLASSIFICATION.entries()].filter(([, c]) => c.core === 'unsupported' && c.deferred === 'B4').map(([n]) => n)).toEqual([]);
  });
});

describe('recording READ slice host classifications', () => {
  it('routes supported reads and clip clearing while capture remains refused', () => {
    for (const method of ['getAudioInputDevices', 'getCurrentInputDevice', 'getRecordingLatencyOffsetSamples', 'getRecordingTargetInfo']) {
      expect(classifyHostMethodForCore(method).core).toBe('route');
    }
    expect(classifyHostMethodForCore('clearRecordingInputClipIndicator').core).toBe('route');
    // S-903 (review MED-1): the input level meter is refused in the preview too
    for (const method of ['startTrackRecording', 'stopTrackRecording', 'markRecordingChunkBoundary', 'getRecordingInputLevel']) {
      expect(classifyHostMethodForCore(method).core).toBe('unsupported');
    }
  });
});
