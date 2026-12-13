/**
 * @jest-environment node
 *
 * S-871 P12 (D-671, D-714, D-717, D-718): the one preview list (src/shared/preview/preview-limitations.ts) agrees
 * with everything that repeats it:
 *   - RELEASE-NOTES-<PREVIEW_VERSION>.md is renderPreviewReleaseNotes() byte for byte (rewrite: npm run release-notes:write);
 *   - the release contract's provenance disclosure is the list's text, and the notes carry it;
 *   - every tool the core ledger refuses is named by exactly one item, and every tool an item names is refused;
 *   - S-903 (review HIGH-2): every refusal a ROUTED handler answers (the sample-library writers, per-step plan
 *     compensation) is named by exactly one item's `routedRefusals`, and every host method the host ledger refuses
 *     by exactly one item's `hostMethods`;
 *   - S-903 (review MED-2, D-719): the disclosure is Steve's wording, word for word, and nothing promises an MIT release;
 *   - app_preview_limitations (the headless door) answers the same list.
 */
import { describe, it, expect, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

jest.mock('../../audio-engine/engine-client', () => ({ getSharedEngine: jest.fn(), onSharedEngineEvent: jest.fn() }));
jest.mock('../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: jest.fn(() => null) } }));

import {
  PREVIEW_LIMITATIONS,
  PREVIEW_RELEASE_NOTES_FILE,
  PREVIEW_VERSION,
  PROVENANCE_DISCLOSURE,
  RECORDING_PREVIEW_MESSAGE,
  inAppPreviewLimitations,
  previewLimitationForTool,
  renderPreviewReleaseNotes,
} from '../../shared/preview/preview-limitations';
import { TOOL_CORE_CLASSIFICATION, classifyToolForCore, isPreviewRecordingTool } from '../tools/tool-core-classification';
import { HOST_CORE_CLASSIFICATION } from '../services/plugin-host-core-classification';
import { app_preview_limitations } from '../tools/preview-release-tools';
import { audio_set_input_gain } from '../tools/audio-routing-tools';
import { CORE_LIBRARY_WRITE_REFUSED_TOOLS, CORE_SAMPLE_TOOL_HANDLERS } from '../tools/core/core-sample-handlers';
import { CORE_REFUSED_PLAN_OPTIONS } from '../tools/core/core-planning-read-handlers';
import { PREVIEW_LICENCE, PREVIEW_ROUTED_REFUSALS, PREVIEW_SETTINGS_SECTION } from '../../shared/preview/preview-limitations';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const contract = require('../../../scripts/rust-release-contract') as {
  PROVENANCE_DISCLOSURE: string;
  releaseNotesFileName: (version: string) => string;
};

const APP_ROOT = path.resolve(__dirname, '../../..');

describe('the preview list (S-871 P12)', () => {
  it('the release notes file is the list, rendered', () => {
    expect(PREVIEW_RELEASE_NOTES_FILE).toBe(contract.releaseNotesFileName(PREVIEW_VERSION));
    const onDisk = fs.readFileSync(path.join(APP_ROOT, PREVIEW_RELEASE_NOTES_FILE), 'utf8');
    // When this fails: npm run release-notes:write (the list is the source; never hand-edit the notes)
    expect(onDisk).toBe(renderPreviewReleaseNotes());
  });

  it('S-903 MED-2 (D-719, Steve: "Plain + honest (Recommended)"): the disclosure is his wording, word for word', () => {
    expect(PROVENANCE_DISCLOSURE).toBe(
      "Some built-in audio processing (mixer levels, fades, the sampler, the compressor) is adapted from Tracktion Engine's GPL-3.0 code, so this release is licensed GPL-3.0. Tracktion and JUCE are no longer bundled or linked. We are rewriting those parts from scratch."
    );
    // a line of its own in the notes (what the contract checks), and no MIT-release promise anywhere it is repeated
    expect(renderPreviewReleaseNotes().split('\n')).toContain(PROVENANCE_DISCLOSURE);
    const repeated = [
      renderPreviewReleaseNotes(),
      fs.readFileSync(path.join(APP_ROOT, 'src/shared/preview/preview-limitations.ts'), 'utf8'),
      contract.PROVENANCE_DISCLOSURE, // (the contract's own refusal names the phrase it refuses, so only its text here)
      fs.readFileSync(path.join(APP_ROOT, 'src/renderer/components/PreviewLimitationsSection.tsx'), 'utf8'),
    ];
    for (const text of repeated) expect(text).not.toMatch(/MIT release|for the MIT/);
  });

  it('S-903 LOW-4: the licence is package.json\'s string; the Settings title says what the section lists', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as { license: string };
    expect(PREVIEW_LICENCE).toBe(pkg.license);
    expect(PREVIEW_SETTINGS_SECTION).toBe('What this preview does not do yet');
    // no developer tool codes in what the app shows
    for (const item of inAppPreviewLimitations()) expect(item.text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
  });

  it('the notes carry the provenance disclosure the release contract checks for, and every item', () => {
    expect(contract.PROVENANCE_DISCLOSURE).toBe(PROVENANCE_DISCLOSURE);
    const notes = renderPreviewReleaseNotes();
    expect(notes).toContain(PROVENANCE_DISCLOSURE);
    expect(notes).toContain('macOS 13 or later, Apple silicon');
    for (const item of PREVIEW_LIMITATIONS) expect(notes).toContain(item.text);
  });

  it('names D-714 recording, D-685 cloud, D-673 routing, D-687 sweeps and the D-706 zod issue (notes only)', () => {
    const byDecision = new Map(PREVIEW_LIMITATIONS.map((item) => [item.decision, item]));
    for (const d of ['D-714', 'D-685', 'D-673', 'D-687', 'D-679', 'D-682', 'D-672', 'D-674', 'D-706']) expect(byDecision.has(d)).toBe(true);
    expect(byDecision.get('D-706')?.inApp).toBe(false);
    expect(inAppPreviewLimitations().some((item) => item.decision === 'D-706')).toBe(false);
    expect(PREVIEW_LIMITATIONS.find((item) => item.id === 'recording')?.text).toContain('Recording is coming in the next update');
    expect(RECORDING_PREVIEW_MESSAGE).toMatch(/^Recording is coming in the next update\./);
  });

  it('ids are unique and each tool is named once', () => {
    const ids = PREVIEW_LIMITATIONS.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    const tools = PREVIEW_LIMITATIONS.flatMap((item) => item.tools);
    expect(new Set(tools).size).toBe(tools.length);
  });

  it('every tool the core refuses is in the list, and every listed tool is refused (no promise the ledger breaks)', () => {
    const refused = [...TOOL_CORE_CLASSIFICATION.entries()].filter(([, cls]) => cls.core === 'unsupported').map(([name]) => name).sort();
    const listed = PREVIEW_LIMITATIONS.flatMap((item) => item.tools).sort();
    expect(listed).toEqual(refused);
    for (const tool of listed) expect(classifyToolForCore(tool).core).toBe('unsupported');
  });

  it('the recording item is exactly the tools refused as recording in every state, plus its host methods', () => {
    const recording = PREVIEW_LIMITATIONS.find((item) => item.id === 'recording');
    const always = [...TOOL_CORE_CLASSIFICATION.keys()].filter((name) => isPreviewRecordingTool(name)).sort();
    expect([...(recording?.tools ?? [])].sort()).toEqual(always);
    expect(always).toEqual(expect.arrayContaining(['recording_start', 'recording_stop', 'input_set_gain']));
    const hostRecording = [...HOST_CORE_CLASSIFICATION.entries()]
      .filter(([, cls]) => cls.core === 'unsupported' && cls.family === 'recording')
      .map(([name]) => name)
      .sort();
    expect([...(recording?.hostMethods ?? [])].sort()).toEqual(hostRecording);
    // S-903 MED-1: input monitoring and the input level are in it
    expect(recording?.tools).toEqual(expect.arrayContaining(['input_monitoring_start', 'input_monitoring_stop', 'recording_get_input_level']));
    expect(hostRecording).toContain('getRecordingInputLevel');
    expect(previewLimitationForTool('recording_start')?.id).toBe('recording');
    expect(previewLimitationForTool('audio_set_buffer_size')?.id).toBe('output-routing');
  });

  it('S-903 HIGH-2: every host method the host ledger refuses is named by exactly one item (not only recording)', () => {
    const refused = [...HOST_CORE_CLASSIFICATION.entries()].filter(([, cls]) => cls.core === 'unsupported').map(([name]) => name).sort();
    const listed = PREVIEW_LIMITATIONS.flatMap((item) => item.hostMethods ?? []).sort();
    expect(listed).toEqual(refused);
    expect(refused).toEqual(expect.arrayContaining(['openSampleImportWizard']));
    expect(refused).not.toContain('startSamplePackDownload'); // #608: the stock folder packs install on core
  });

  it('S-903 HIGH-2: every refusal a routed handler answers is named by exactly one item, and the handlers agree', () => {
    const declared = [...CORE_LIBRARY_WRITE_REFUSED_TOOLS, ...CORE_REFUSED_PLAN_OPTIONS].sort();
    expect([...PREVIEW_ROUTED_REFUSALS].sort()).toEqual(declared);
    expect(new Set(PREVIEW_ROUTED_REFUSALS).size).toBe(PREVIEW_ROUTED_REFUSALS.length);
    const library = PREVIEW_LIMITATIONS.find((item) => item.id === 'sample-library');
    expect([...(library?.routedRefusals ?? [])].sort()).toEqual([...CORE_LIBRARY_WRITE_REFUSED_TOOLS].sort());
    expect(library?.text).toBe(
      'Importing your own sample packs into the library is not available yet (the Drum, Instrument and Loop & Sample libraries install as usual). Add a sample file straight onto a track instead.'
    );
    for (const name of CORE_LIBRARY_WRITE_REFUSED_TOOLS) {
      // routed in the ledger (so the unsupported sweep above cannot see them), refused inside the handler
      expect(classifyToolForCore(name).core).not.toBe('unsupported');
      expect(typeof CORE_SAMPLE_TOOL_HANDLERS[name]).toBe('function');
      expect(previewLimitationForTool(name)?.id).toBe('sample-library');
    }
    expect(previewLimitationForTool('sas_apply_plan:compensate_per_step')?.id).toBe('music-database-tools');
  });

  it.each([...CORE_LIBRARY_WRITE_REFUSED_TOOLS])('S-903 HIGH-2: %s refuses on core and names the sample-library item (headless)', async (name) => {
    const r = await CORE_SAMPLE_TOOL_HANDLERS[name]({});
    expect(r).toMatchObject({ success: false, action: name, error: 'library_import_not_on_new_engine', changes: { previewLimitation: 'sample-library' } });
    expect(r.remediation).toMatchObject({ retryable: false });
  });

  // S-903 (red team NIT): no description sends agents to the refused input level meter
  it('audio_set_input_gain no longer points agents at recording_get_input_level', () => {
    expect(audio_set_input_gain.description).not.toContain('recording_get_input_level');
  });

  it('app_preview_limitations answers the list headlessly (read-only, a machine tool on core projects)', async () => {
    expect(app_preview_limitations.readOnly).toBe(true);
    expect(classifyToolForCore('app_preview_limitations')).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
    const r = await app_preview_limitations.handler({});
    expect(r.success).toBe(true);
    expect(r.changes).toMatchObject({
      version: '6.0.1',
      platform: 'macOS 13 or later, Apple silicon',
      licence: 'GPL-3.0-or-later',
      provenance: PROVENANCE_DISCLOSURE,
      releaseNotesFile: 'RELEASE-NOTES-6.0.1.md',
    });
    const items = (r.changes as { items: Array<Record<string, unknown>> }).items;
    expect(items).toHaveLength(PREVIEW_LIMITATIONS.length);
    // S-903 LOW-4: no decision ids in the headless answer (agents may repeat it to a person)
    for (const item of items) expect(item).not.toHaveProperty('decision');
    expect(items.find((item) => item.id === 'sample-library')).toMatchObject({ routedRefusals: expect.arrayContaining(['library_sync']) });
    expect(r.message).toContain('recording');
  });
});
