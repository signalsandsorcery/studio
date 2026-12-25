/**
 * S-871 P12 (D-671, D-714, D-717, D-718): the ONE list of what the 6.0.0 preview does not do yet.
 *
 * Every surface reads it from here:
 * - in the app: Settings > "What this preview does not do yet" and the Recorder's refusal card;
 * - headless: the `app_preview_limitations` tool (HTTP /api/v1/execute, MCP sas_run, the CLIs);
 * - the release notes: `RELEASE-NOTES-<PREVIEW_NOTES_VERSION>.md` is `renderPreviewReleaseNotes()` byte for byte
 *   (guard: src/main/__tests__/preview-limitations.test.ts);
 * - the agent refusals: the recording tools, IPC channels and host methods answer with RECORDING_PREVIEW_MESSAGE.
 *
 * The guard also checks each item against the ledgers: every tool the core tool ledger refuses
 * (tool-core-classification.ts) is in exactly one item's `tools`, every refusal a ROUTED handler answers
 * (PREVIEW_ROUTED_REFUSALS: the sample-library writers, per-step plan compensation) in exactly one item's
 * `routedRefusals`, and every host method the host ledger refuses in exactly one item's `hostMethods`. Edit this
 * file, then rewrite the release notes with `npm run release-notes:write`.
 *
 * Pure data and string helpers: no imports, so the renderer, main and scripts can all load it.
 */

/**
 * What the package says about itself: package.json's `version` and `license`, read where the app runs (main: the
 * packaged package.json; the page: the same file through the bundler). Everything the app SHOWS about its own
 * version and licence comes from there and nowhere else; this file holds neither.
 */
export interface PackageAbout {
  version: string;
  licence: string;
}

/**
 * The version the release notes below were written for. It names the notes file and its heading and nothing the app
 * shows about itself: the running version is package.json's. The release contract checks the two at release time:
 * the provenance receipt binds this version (`releaseVersion`) and the notes' heading must name it
 * (scripts/rust-release-contract.js assertDisclosedProvenance).
 */
export const PREVIEW_NOTES_VERSION = '6.0.1';

/**
 * The release notes file, relative to sas-app/. The release publishes it on the docs site (release.js deployDocs:
 * signalsandsorcery.com/release-notes/<version>.html and the raw bytes at /release-notes/RELEASE-NOTES-<version>.md)
 * and checks the published bytes against the sha256 the provenance receipt binds.
 */
export const PREVIEW_RELEASE_NOTES_FILE = `RELEASE-NOTES-${PREVIEW_NOTES_VERSION}.md`;

/** The platform line. */
export const PREVIEW_PLATFORM = 'macOS 13 or later, Apple silicon';

/** What this build needs, by the system it runs on (as the System requirements page says). The notes name macOS only. */
export function previewRequirement(platform: string): string {
  if (platform === 'win32') return 'Windows 10 or 11, 64-bit';
  if (platform === 'linux') return 'Ubuntu 22.04 or newer, or another Linux with glibc 2.34 or newer, 64-bit x86';
  return PREVIEW_PLATFORM;
}

/**
 * D-717 / D-719 (Steve: "Plain + honest (Recommended)"): the provenance disclosure, word for word. The release
 * contract (scripts/rust-release-contract.js) accepts a `pending-disclosed` provenance receipt only when the release
 * notes carry this exact text as a line of its own.
 */
export const PROVENANCE_DISCLOSURE =
  "Some built-in audio processing (mixer levels, fades, the sampler, the compressor) is adapted from Tracktion Engine's GPL-3.0 code, so this release is licensed GPL-3.0. Tracktion and JUCE are no longer bundled or linked. We are rewriting those parts from scratch.";

/** D-714: what every recording refusal says, in the app and to agents. */
export const RECORDING_PREVIEW_MESSAGE =
  'Recording is coming in the next update. This preview cannot record audio or use the microphone yet.';

/** D-878, D-872: what the recording surfaces say on Windows until its input backend lands (#556). */
export const RECORDING_WINDOWS_MESSAGE =
  'Recording on Windows is coming in a later build. Recording works on macOS and Linux.';

/** The same two answers, as the recording panel's one-line subtitle. */
export const RECORDING_PREVIEW_SUBTITLE = 'coming in the next update';
export const RECORDING_WINDOWS_SUBTITLE = 'coming in a later build';

/** D-878: what the recording controls that are still off say while recording itself is on. */
export const RECORDING_EXTRAS_MESSAGE =
  'This recording control is not available yet: input gain, auto-set input gain and latency calibration are coming in a later update. Recording itself works.';

/** D-878: what a recording surface says while recording is on but no project is open. */
export const RECORDING_NO_PROJECT_MESSAGE = 'Open a project to record: recording works in an open project.';

/** The Settings section that lists the preview's limits (the Recorder's refusal card opens it). */
export const PREVIEW_SETTINGS_SECTION = 'What this preview does not do yet';

/** What changed in this version (D-774), first in the release notes. Plain words, no developer codes. */
export interface PreviewChange {
  title: string;
  text: string;
}

export const PREVIEW_WHATS_NEW: readonly PreviewChange[] = [
  {
    title: 'A new name',
    text:
      'The app is now called Signals & Sorcery Studio: in its windows, menus, About box and installer, and in the ' +
      'command-line tool and the Ableton Live extension. The app stays where it is installed, and your projects, ' +
      'settings and other data are unchanged.',
  },
  {
    title: 'Steady bus meters',
    text:
      "The level meters on each panel's bus keep a fixed height, so the panel no longer shifts when levels appear " +
      'or the clip warning lights up.',
  },
  {
    title: 'Engine fix',
    text: 'Fixes a rare case where the engine could signal an unrelated process after a plugin host exited.',
  },
];

export type PreviewLimitationKind = 'not-yet' | 'removed' | 'known-issue';

export interface PreviewLimitation {
  /** Stable id (`changes.previewLimitation` in refusals names it). */
  id: string;
  kind: PreviewLimitationKind;
  title: string;
  /** What is off, and what works instead. Plain words, no developer codes. */
  text: string;
  /**
   * What the app says now, where it has moved on since the notes of PREVIEW_NOTES_VERSION were published. `title` and
   * `text` stay as those notes print them; every surface of the running app shows these words instead. When the next
   * version's notes are written, move them into `title` and `text`.
   */
  now?: { title: string; text: string };
  /** The decision that set it. */
  decision: string;
  /** false: release notes only (a dependency advisory says nothing to someone making music). */
  inApp: boolean;
  /** The agent tools refused for this reason (checked against the core tool ledger). */
  tools: readonly string[];
  /**
   * The refusals answered INSIDE a routed handler (the tool is `route` in the ledger, its core body refuses): tool
   * names, or `<tool>:<option>` for one refused option. Checked against PREVIEW_ROUTED_REFUSALS.
   */
  routedRefusals?: readonly string[];
  /** The panel host methods refused for this reason (checked against the host-method ledger). */
  hostMethods?: readonly string[];
}

export const PREVIEW_LIMITATIONS: readonly PreviewLimitation[] = [
  {
    id: 'recording',
    kind: 'not-yet',
    title: 'Recording',
    text:
      'Recording is coming in the next update. This preview cannot record audio or use the microphone: the Recorder ' +
      'panel, auto-set input gain, latency calibration, choosing an input device, input gain, input monitoring and ' +
      'the input level meter are off.',
    now: {
      title: 'Some recording features',
      text:
        'Recording works on macOS and Linux, and is coming to Windows in a later build. Input gain, auto-set input ' +
        'gain and latency calibration are not available yet.',
    },
    decision: 'D-714',
    inApp: true,
    tools: [
      'recording_start',
      'recording_stop',
      'recording_attach',
      'recording_store_status',
      'recording_sessions',
      'recording_tracks',
      'recording_session_retire',
      'recording_audio_delete',
      'recording_store_resolve',
      'input_set_gain',
      'audio_set_input_device',
      'audio_set_input_gain',
      'input_monitoring_start',
      'input_monitoring_stop',
      'recording_get_input_level',
    ],
    hostMethods: ['prepareTrackRecording', 'startTrackRecording', 'stopTrackRecording', 'markRecordingChunkBoundary', 'getRecordingInputLevel'],
  },
  {
    id: 'sample-library',
    kind: 'not-yet',
    title: 'Sample library',
    text:
      'Importing your own sample packs into the library is not available yet (the Drum, Instrument and Loop & Sample ' +
      'libraries install as usual). Add a sample file straight onto a track instead.',
    now: {
      title: 'Loop library import',
      text:
        'Importing a folder of loops into the Loop & Sample library is not available yet. Your own drum and instrument ' +
        'folders can be imported; add a loop straight onto a track instead.',
    },
    decision: 'D-488',
    inApp: true,
    tools: [],
    routedRefusals: [
      'library_import_directory',
      'library_sync',
    ],
  },
  {
    id: 'arranger-cloud',
    kind: 'not-yet',
    title: 'Arranger cloud',
    text:
      'Syncing, sharing and pushing the arrangement to the cloud (and cloud drafts and proposals) are not available yet. ' +
      'Play, edit and export the arrangement on this Mac instead.',
    decision: 'D-685',
    inApp: true,
    tools: [
      'arranger_push',
      'arranger_create_draft',
      'arranger_status',
    ],
  },
  {
    id: 'arrangement-extras',
    kind: 'not-yet',
    title: 'Arrangement washes',
    text: 'The crash wash and impact treatments in the arrangement are not available yet.',
    decision: 'D-671',
    inApp: true,
    tools: [],
  },
  {
    id: 'ableton',
    kind: 'not-yet',
    title: 'Ableton Live hand-off',
    text: 'Sending scenes or the arrangement to Ableton Live is not available yet. Export audio instead.',
    decision: 'D-671',
    inApp: true,
    tools: ['ableton_export_scene', 'ableton_export_project', 'ableton_clear_exports', 'arranger_export_ableton'],
  },
  {
    id: 'parameter-sweeps',
    kind: 'not-yet',
    title: 'Parameter sweeps',
    text: 'Sweeping an instrument or effect parameter over a scene is not available yet.',
    decision: 'D-687',
    inApp: true,
    tools: ['dsl_sweep'],
  },
  {
    id: 'output-routing',
    kind: 'not-yet',
    title: 'Output routing',
    text:
      'Everything plays on outputs 1-2 of one output device. Other output pairs, more than one device at once, ' +
      'following the system default device and changing the buffer size are not available yet.',
    now: {
      title: 'Output routing',
      text:
        'Everything plays on outputs 1-2 of one output device. Other output pairs, more than one device at once and ' +
        'changing the buffer size are not available yet.',
    },
    decision: 'D-673',
    inApp: true,
    tools: ['audio_get_routing_config', 'audio_set_buffer_size', 'audio_apply_routing_config', 'audio_use_system_default_device'],
  },
  {
    id: 'checkpoints',
    kind: 'not-yet',
    title: 'Restore points',
    text: 'Named restore points (checkpoints) are not available yet. Undo and Redo keep one history that survives reopening a project.',
    decision: 'D-679',
    inApp: true,
    tools: [],
  },
  {
    id: 'project-file-export',
    kind: 'not-yet',
    title: 'Project export to one file',
    text: 'Exporting a project as a single file is not available yet. Save As makes a copy of a project.',
    decision: 'D-671',
    inApp: true,
    // #233 item 10 follow-up: project_export now copies the package (a .sasproject folder) through the core, so it
    // is no longer refused; a single-file export is still not available.
    tools: [],
  },
  {
    id: 'old-projects',
    kind: 'not-yet',
    title: 'Projects from earlier versions',
    text: 'Projects made with version 5.1 and earlier (.sasproj) do not open in this preview.',
    decision: 'D-672',
    inApp: true,
    tools: [],
  },
  {
    id: 'music-database-tools',
    kind: 'not-yet',
    title: 'Some agent tools',
    text:
      'Some agent tools for the old music database (database queries, out-of-sync track checks and undoing a plan ' +
      'step by step) do not apply to this project format. Agents read the project and undo a plan as one step instead.',
    decision: 'D-682',
    inApp: false,
    tools: ['db_query', 'db_describe_schema', 'sas_reconcile_scan', 'sas_reconcile_surface'],
    routedRefusals: ['sas_apply_plan:compensate_per_step'],
  },
  {
    id: 'deck-b',
    kind: 'removed',
    title: 'Deck B',
    text: 'The second deck (Deck B, the performance deck) and the performance stack have been removed.',
    decision: 'D-674',
    inApp: true,
    tools: [],
  },
  {
    id: 'zod-advisory',
    kind: 'known-issue',
    title: 'zod 3 advisory',
    text:
      'A bundled library (zod 3.x) has a published high-severity advisory with no 3.x fix. It is accepted for this ' +
      'preview; the move to zod 4 follows the release.',
    decision: 'D-706',
    inApp: false,
    tools: [],
  },
];

/** An item's words as the running app says them: `now` where it has them, else the notes' own. */
export function previewLimitationWords(item: Pick<PreviewLimitation, 'title' | 'text' | 'now'>): { title: string; text: string } {
  return item.now ?? { title: item.title, text: item.text };
}

/** Added to the list only when this copy of the app has no stem splitter: a build from the public source has none. */
export const STEM_SEPARATION_NOT_INCLUDED: Omit<PreviewLimitation, 'decision'> = {
  id: 'stem-separation-not-included',
  kind: 'not-yet',
  title: 'Stem separation',
  text: 'This copy of the app was built without the stem splitter, so it cannot split audio into stems. The downloads on signalsandsorcery.com include it.',
  inApp: true,
  tools: [],
};

/**
 * What Studio lacks in a browser tab; the list above is the desktop app's. A test asks the Web app for each of these: when
 * one is built, take it out here.
 */
export interface WebLimitation { id: string; kind: 'not-yet' | 'not-planned'; title: string; text: string }
export const WEB_LIMITATIONS: readonly WebLimitation[] = [
  {
    id: 'web-plug-ins',
    kind: 'not-yet',
    title: 'Plug-ins',
    text: "Surge XT is not in Studio Web yet, and your own VST3 or Audio Unit plug-ins cannot run in a browser. Parts play through Studio's own sounds here.",
  },
  {
    id: 'web-factory-samples',
    kind: 'not-yet',
    title: 'Factory samples',
    text: 'The full drum, instrument and loop libraries of the desktop app cannot be downloaded here. You can download starter packs in Settings or import your own samples.',
  },
  {
    id: 'web-transitions',
    kind: 'not-yet',
    title: 'Transition scenes',
    text: "The + Transition button between scenes does not work here yet. Drum fills, risers, sweeps and breakdowns between two sections can be made in the Arranger's Transitions tab.",
  },
  {
    id: 'web-agents',
    kind: 'not-yet',
    title: 'Agents and the command line',
    text: 'A coding agent or the sas command cannot connect to a browser tab.',
  },
  {
    id: 'web-ableton',
    kind: 'not-yet',
    title: 'Ableton Live hand-off',
    text: 'Scenes and the arrangement cannot be sent to Ableton Live. Export audio instead.',
  },
  {
    id: 'web-desktop-projects',
    kind: 'not-planned',
    title: 'Desktop projects',
    text: 'A project of the desktop app cannot be opened here, because it can use plug-ins installed on that computer. Studio Web opens .sasplay files.',
  },
];

/** The items the app shows (the release notes show all of them). */
export function inAppPreviewLimitations(): PreviewLimitation[] {
  return PREVIEW_LIMITATIONS.filter((item: PreviewLimitation): boolean => item.inApp);
}

/**
 * The refusals routed handlers answer (the tool runs on core projects, its core body refuses), each with the item
 * that names it. The guard (preview-limitations.s871.test.ts) checks this list against the handlers' own lists
 * (core-sample-handlers.ts CORE_LIBRARY_WRITE_REFUSED_TOOLS, core-planning-read-handlers.ts compensate_per_step) and
 * against the items' `routedRefusals`.
 */
export const PREVIEW_ROUTED_REFUSALS: readonly string[] = PREVIEW_LIMITATIONS.flatMap(
  (item: PreviewLimitation): readonly string[] => item.routedRefusals ?? []
);

/**
 * S-903 AMEND 2 (the welcome-screen question): the sample-library writers refuse in EVERY state, a project open or
 * not, as recording does: their legacy bodies write the retired music database. A user's own drum and instrument packs
 * do not: they are files under <userData>/user-samples, so their import, restore and removal run. The tools are the
 * item's routed refusals; the host methods its `hostMethods`.
 */
const SAMPLE_LIBRARY_ITEM = PREVIEW_LIMITATIONS.find((item: PreviewLimitation): boolean => item.id === 'sample-library');
export const PREVIEW_SAMPLE_LIBRARY_TOOLS: ReadonlySet<string> = new Set(SAMPLE_LIBRARY_ITEM?.routedRefusals ?? []);
export const PREVIEW_SAMPLE_LIBRARY_HOST_METHODS: ReadonlySet<string> = new Set(SAMPLE_LIBRARY_ITEM?.hostMethods ?? []);

/** The item a refused tool belongs to (a ledger refusal or a routed handler's), or null. */
export function previewLimitationForTool(tool: string): PreviewLimitation | null {
  return (
    PREVIEW_LIMITATIONS.find(
      (item: PreviewLimitation): boolean => item.tools.includes(tool) || (item.routedRefusals ?? []).includes(tool)
    ) ?? null
  );
}

const KIND_HEADINGS: ReadonlyArray<[PreviewLimitationKind, string]> = [
  ['not-yet', 'Not in this preview yet'],
  ['removed', 'Removed'],
  ['known-issue', 'Known issues'],
];

/** The release notes, generated from the lists above. RELEASE-NOTES-<PREVIEW_NOTES_VERSION>.md must equal this output. */
export function renderPreviewReleaseNotes(): string {
  const lines: string[] = [
    `# Signals & Sorcery Studio ${PREVIEW_NOTES_VERSION} (preview)`,
    '',
    'Signals & Sorcery Studio runs on its own new audio engine. It is a preview: the list below names what it does ' +
      'not do yet. Porting continues after this release.',
  ];
  if (PREVIEW_WHATS_NEW.length > 0) {
    lines.push('', `## What's new in ${PREVIEW_NOTES_VERSION}`, '');
    for (const change of PREVIEW_WHATS_NEW) lines.push(`- **${change.title}.** ${change.text}`);
  }
  lines.push(
    '',
    '## Requirements',
    '',
    `- ${PREVIEW_PLATFORM}.`,
    '',
    '## Licence',
    '',
    PROVENANCE_DISCLOSURE
  );
  for (const [kind, heading] of KIND_HEADINGS) {
    const items = PREVIEW_LIMITATIONS.filter((item: PreviewLimitation): boolean => item.kind === kind);
    if (items.length === 0) continue;
    lines.push('', `## ${heading}`, '');
    for (const item of items) lines.push(`- **${item.title}.** ${item.text}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * An item as the headless answer gives it: the words the app shows (previewLimitationWords), and no decision id
 * (agents may repeat the answer to a person).
 */
export type PreviewLimitationReportItem = Omit<PreviewLimitation, 'decision' | 'now'>;

/** The headless answer (`app_preview_limitations`). */
export interface PreviewLimitationsReport {
  version: string;
  platform: string;
  licence: string;
  provenance: string;
  releaseNotesFile: string;
  items: PreviewLimitationReportItem[];
}

/**
 * The headless answer. `about` is the package's own word on its version and licence (main: packageAbout()), and
 * `platform` the system it runs on (main: process.platform).
 */
export function previewLimitationsReport(
  about: PackageAbout,
  has: { stemSplitter: boolean },
  platform: string,
): PreviewLimitationsReport {
  return {
    version: about.version,
    platform: previewRequirement(platform),
    licence: about.licence,
    provenance: PROVENANCE_DISCLOSURE,
    releaseNotesFile: PREVIEW_RELEASE_NOTES_FILE,
    items: [
      ...PREVIEW_LIMITATIONS.map(({ decision: _decision, now, ...item }: PreviewLimitation): PreviewLimitationReportItem => ({ ...item, ...now })),
      ...(has.stemSplitter ? [] : [{ ...STEM_SEPARATION_NOT_INCLUDED }]),
    ],
  };
}
