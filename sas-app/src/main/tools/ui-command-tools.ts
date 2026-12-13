/**
 * The visible command layer's registry tools (chat-to-DAW M0, S-390; design C).
 *
 * - One `ui_*` tool per agent-facing `ui.*` command in the shared catalogue (`ui.scene.select` → `ui_scene_select`,
 *   CLI `sas ui scene select`). Its handler has the renderer PERFORM the command through main's CommandGateway —
 *   the component's own handler, `--performance instant|narrated` — so the tool is the command's EFFECT reached
 *   through the UI. A command whose effect is a registry tool records that tool in `changes.effectTool`; the
 *   effect-contract guard checks each such pairing.
 * - Observation (readOnly): `ui_view_state` (presence, never document or log), `ui_find` (test ids → window bounds),
 *   `ui_screenshot` (the app window via `webContents.capturePage`, written under the OS temp dir).
 *
 * All are `deferLoading` in M0 (reachable through `tool_search`, the CLI and `/execute`; the chat plugin's and
 * `/actions`' default listings stay as they were).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import {
  CORE_UI_COMMANDS,
  UI_PERFORMANCES,
  cliCommandForCommand,
  toolNameForCommand,
  type UiArgProperty,
  type UiCommandDescriptor,
  type UiPerformance,
} from '../../shared/ui-commands/catalogue';
import type { UiFindQuery } from '../../shared/ui-commands/protocol';
import { CommandGateway } from '../services/command-gateway';
import { mkRemediation } from '../services/next-steps-engine';

/** The agent default: visible. Tests and scripted runs pass `instant`. */
export const DEFAULT_UI_PERFORMANCE: UiPerformance = 'narrated';

/** Where screenshots go (never the user's data). Overridable for diagnostics. */
export function screenshotDir(): string {
  return process.env.SAS_UI_SCREENSHOT_DIR || path.join(os.tmpdir(), 'sas-ui-screenshots');
}
/** Screenshots kept in that dir (oldest pruned): a storage bound. */
export const SCREENSHOT_KEEP = 50;

/** A command with no tool effect that changes only the view: no intent is logged for it (presence, never log). */
export function isViewOnly(d: UiCommandDescriptor): boolean {
  return d.effect === null && d.undo.kind === 'view-only';
}

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (m: string): string => `-${m.toLowerCase()}`);
}

function propertySchema(p: UiArgProperty): Record<string, unknown> {
  return {
    type: p.type,
    description: p.description,
    ...(p.enum ? { enum: [...p.enum] } : {}),
    ...(p.minimum !== undefined ? { minimum: p.minimum } : {}),
    ...(p.maximum !== undefined ? { maximum: p.maximum } : {}),
  };
}

function exampleFor(d: UiCommandDescriptor): string {
  const flags = (d.args.required ?? []).map((k: string): string => `--${kebab(k)} <${k}>`).join(' ');
  return `sas ${cliCommandForCommand(d.id)}${flags ? ` ${flags}` : ''} --performance narrated`;
}

function performanceOf(params: Record<string, unknown>): UiPerformance | null {
  const raw = params.performance;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_UI_PERFORMANCE;
  return typeof raw === 'string' && (UI_PERFORMANCES as readonly string[]).includes(raw) ? (raw as UiPerformance) : null;
}

export function createUiCommandTool(d: UiCommandDescriptor, gateway: () => CommandGateway = CommandGateway.getInstance): ToolDefinition {
  const name = toolNameForCommand(d.id);
  const viewOnly = isViewOnly(d);
  const effectLine = d.effect
    ? `EFFECT: the same as ${d.effect.tool}${d.effect.emits.length > 0 ? ` (emits ${d.effect.emits.join(', ')})` : ''}, reached through the UI.`
    : viewOnly
      ? 'EFFECT: view only (emits a uiEvent; no project change, no intent).'
      : 'EFFECT: panel-side (emits a uiEvent; the panel\'s own pipeline does the rest).';
  const properties: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(d.args.properties)) properties[key] = propertySchema(prop);
  properties.performance = {
    type: 'string',
    enum: [...UI_PERFORMANCES],
    description: `narrated: a visible cursor glides to each step (default); instant: no animation. Same end state either way.`,
  };
  return {
    name,
    description: `${d.description}

VISIBLE COMMAND (${d.id}): the app performs it on screen with the component's own handler. ${effectLine}
UNDO: ${d.undo.kind === 'tool' ? d.undo.tool : d.undo.kind}. Needs the app window; headless → remediation ui_unavailable.`,
    cli: { command: cliCommandForCommand(d.id), examples: [exampleFor(d)] },
    inputSchema: { type: 'object', properties, ...(d.args.required && d.args.required.length > 0 ? { required: [...d.args.required] } : {}) },
    deferLoading: true,
    scope: 'project',
    category: 'ui',
    ...(viewOnly ? { readOnly: true } : {}),
    async handler(params: Record<string, unknown>): Promise<OperationResult> {
      const performance = performanceOf(params);
      if (!performance) {
        const reason = `performance must be one of ${UI_PERFORMANCES.join(', ')}`;
        return { success: false, action: name, message: 'Invalid performance', error: reason, remediation: mkRemediation('validation_failed', { reason }) };
      }
      const args: Record<string, unknown> = {};
      for (const key of Object.keys(d.args.properties)) if (params[key] !== undefined) args[key] = params[key];
      return gateway().perform(d.id, args, performance, { logsIntent: !viewOnly });
    },
  };
}

function pruneScreenshots(dir: string): void {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f: string): boolean => f.startsWith('ui-') && f.endsWith('.png'))
      .map((f: string) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(SCREENSHOT_KEEP)) fs.unlinkSync(path.join(dir, f));
  } catch {
    // pruning is best-effort
  }
}

interface CapturableImage {
  toPNG(): Buffer;
  getSize(): { width: number; height: number };
  isEmpty?(): boolean;
}

export function createUiObservationTools(gateway: () => CommandGateway = CommandGateway.getInstance): ToolDefinition[] {
  const viewState: ToolDefinition = {
    name: 'ui_view_state',
    description: `What is on screen right now — PRESENCE, never project data: the page, the decks (selected scene, playing), the scene Compose shows, the open sections, the focused track, open drawers, every visible track row {trackDbId, panelId, generating, prompt}, the arranger selection, open modals (first run: signup-gate-modal while signed out, then project-binding-modal for the Project Selector), the ui command being performed, and transportContext (the active row — 'arrangement' or 'scene' — that Space and ui_transport_toggle play/stop).

WHEN TO USE: before a ui_* command, to see where things are; after one, to check what the person sees. For project state use the inspect tools.`,
    cli: { command: 'ui view-state', examples: ['sas ui view-state'] },
    inputSchema: { type: 'object', properties: {} },
    deferLoading: true,
    scope: 'project',
    category: 'ui',
    readOnly: true,
    handler: (): Promise<OperationResult> => gateway().query('view-state', 'ui_view_state'),
  };
  const find: ToolDefinition = {
    name: 'ui_find',
    description: `Find on-screen elements by data-testid (the app's ids and the panels' sdk-* markers; a trailing * matches a prefix) and/or visible text, optionally inside one track's row. Returns window bounds (CSS px), visibility and disabled state.

WHEN TO USE: to locate something before asking about it or acting on it (e.g. testId="sdk-generate-button" trackId=<id>).`,
    cli: { command: 'ui find', examples: ['sas ui find --test-id sdk-generate-button', 'sas ui find --text Create --track-id <id>'] },
    inputSchema: {
      type: 'object',
      properties: {
        testId: { type: 'string', description: 'data-testid (exact, or a prefix ending in *).' },
        text: { type: 'string', description: 'Case-insensitive substring of the visible text / aria-label / title.' },
        trackId: { type: 'string', description: "Restrict to this track's row (DB id or engine id)." },
        limit: { type: 'number', description: 'Max matches (default 25, max 200).' },
      },
    },
    deferLoading: true,
    scope: 'project',
    category: 'ui',
    readOnly: true,
    handler: (params: Record<string, unknown>): Promise<OperationResult> => {
      const query: UiFindQuery = {};
      if (typeof params.testId === 'string' && params.testId) query.testId = params.testId;
      if (typeof params.text === 'string' && params.text) query.text = params.text;
      if (typeof params.trackId === 'string' && params.trackId) query.trackId = params.trackId;
      if (typeof params.limit === 'number' && Number.isFinite(params.limit)) query.limit = params.limit;
      if (!query.testId && !query.text) {
        const reason = 'pass testId and/or text';
        return Promise.resolve({ success: false, action: 'ui_find', message: 'Nothing to find', error: reason, remediation: mkRemediation('validation_failed', { reason }) });
      }
      return gateway().query('find', 'ui_find', query);
    },
  };
  const screenshot: ToolDefinition = {
    name: 'ui_screenshot',
    description: `Capture the app window (webContents.capturePage) to a PNG under the OS temp dir and return its path and size. Only S&S's own window (other windows are a later, consented capability).

WHEN TO USE: to see the screen the person sees (e.g. after a narrated ui_* command).`,
    cli: { command: 'ui screenshot', examples: ['sas ui screenshot'] },
    inputSchema: { type: 'object', properties: {} },
    deferLoading: true,
    scope: 'project',
    category: 'ui',
    readOnly: true,
    async handler(): Promise<OperationResult> {
      const target = gateway().windowForCapture();
      if (!target.ok) {
        return { success: false, action: 'ui_screenshot', message: `ui_screenshot needs the app's window: ${target.reason}`, error: 'ui_unavailable', remediation: mkRemediation('ui_unavailable', { reason: target.reason }) };
      }
      const wc = target.window.webContents as unknown as { capturePage?: () => Promise<CapturableImage> };
      if (typeof wc.capturePage !== 'function') {
        return { success: false, action: 'ui_screenshot', message: 'This window cannot be captured', error: 'ui_unavailable', remediation: mkRemediation('ui_unavailable', { reason: 'no capturePage' }) };
      }
      try {
        const image = await wc.capturePage();
        if (image.isEmpty?.() === true) {
          return { success: false, action: 'ui_screenshot', message: 'The window captured empty (hidden or minimised?)', error: 'ui_unavailable', remediation: mkRemediation('ui_unavailable', { reason: 'empty capture' }) };
        }
        const dir = screenshotDir();
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `ui-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
        const png = image.toPNG();
        fs.writeFileSync(file, png);
        pruneScreenshots(dir);
        const { width, height } = image.getSize();
        return { success: true, action: 'ui_screenshot', message: `Captured ${width}×${height} → ${file}`, changes: { path: file, width, height, bytes: png.length } };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, action: 'ui_screenshot', message: 'Capture failed', error: msg, remediation: mkRemediation('unknown', { reason: msg }) };
      }
    },
  };
  return [viewState, find, screenshot];
}

/** Every visible-command-layer tool: the agent-facing ui.* commands + the three observation tools. */
export function createAllUiTools(gateway: () => CommandGateway = CommandGateway.getInstance): ToolDefinition[] {
  return [
    ...CORE_UI_COMMANDS.filter((d: UiCommandDescriptor): boolean => d.agent).map((d: UiCommandDescriptor) => createUiCommandTool(d, gateway)),
    ...createUiObservationTools(gateway),
  ];
}

export const uiTools: ToolDefinition[] = createAllUiTools();
