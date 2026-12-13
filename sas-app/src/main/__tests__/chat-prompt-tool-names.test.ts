/**
 * Cross-repo guard: every tool name the chat plugin's SYSTEM PROMPT teaches
 * (the "capability quick-index" and friends in DEFAULT_SYSTEM_PROMPT) must
 * name something the agent can actually call.
 *
 * Why: the prompt hardcodes ~35 tool names as prose. The promotion list has
 * its own guard (chat-promoted-tools-exist.test.ts), but prompt vocabulary
 * had none — a tool rename/delete would leave the prompt teaching Gemini to
 * call a ghost (the exact bug class where deleted `create_transition` stayed
 * promoted and silently no-op'd, now on the prompt surface instead).
 *
 * A "callable name" is one of:
 *   - a ToolRegistry tool definition (AST scan, same universe as the
 *     coverage tests),
 *   - a plugin-skill tool materialized at runtime by plugin-skill-handlers
 *     (registration keys '<pluginId>:<skillName>' — the trailing segment is
 *     the callable name),
 *   - a chat-plugin synthetic (ask_user / chat_task_ledger /
 *     producer_preferences).
 *
 * Extraction rule: inline-code spans in the prompt (backticked) that look
 * like snake_case identifiers. Dotted paths (`remediation.retryable`),
 * quoted enum values (`'clarification_needed'`), and multi-word spans
 * (`history undo`) don't match by construction.
 */

import * as fs from 'fs';
import * as path from 'path';

import { collectToolDefinitions, findTsFiles, parse, type ScannedToolDefinition } from './helpers/ast-scan';

const MAIN_DIR = path.resolve(__dirname, '..');
const APP_ROOT = path.resolve(MAIN_DIR, '..', '..');

const PLUGIN_TSX_CANDIDATES = [
  path.join(APP_ROOT, 'node_modules', '@signalsandsorcery', 'chat-plugin', 'src', 'plugin.tsx'),
  path.resolve(APP_ROOT, '..', 'sas-chat-plugin', 'src', 'plugin.tsx'),
];

const SKILL_HANDLERS_PATH = path.join(MAIN_DIR, 'services', 'plugin-skill-handlers.ts');

/** Chat-plugin synthetics — dispatched by the executor, never registry tools. */
const SYNTHETIC_TOOLS = new Set(['ask_user', 'chat_task_ledger', 'producer_preferences']);

/**
 * Snake_case inline-code spans in the prompt that are deliberately NOT tool
 * names. Keep this list SHORT and commented — every entry is a place the
 * guard goes blind. (Empty today; add here only when the prompt needs a
 * snake_case non-tool token, e.g. a parameter name shown as bare code.)
 */
const NON_TOOL_ALLOWLIST = new Set<string>([
  // DB TABLE names in the db_query scoping rule ("Scope every query on
  // `tracks` / `audio_tracks` / `sample_tracks` with AND project_id = ?").
  'audio_tracks',
  'sample_tracks',
  // Bind-param name taught alongside them ("Get the active project_id …").
  'project_id',
]);

const TOOL_SCAN_DIRS = [path.join(MAIN_DIR, 'tools'), path.join(MAIN_DIR, 'workflows')];
const TOOL_SCAN_FILES = [path.join(MAIN_DIR, 'services', 'tool-search.ts')];

function extractDefaultSystemPrompt(source: string): string | null {
  const marker = 'DEFAULT_SYSTEM_PROMPT = `';
  const start = source.indexOf(marker);
  if (start === -1) return null;
  let i = start + marker.length;
  let out = '';
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\' && i + 1 < source.length) {
      // Keep the escaped char (\` → `), drop the backslash.
      out += source[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') return out; // unescaped backtick closes the template
    out += ch;
    i += 1;
  }
  return null;
}

function extractSnakeCaseCodeSpans(prompt: string): Set<string> {
  const names = new Set<string>();
  // Pure snake_case identifier between backticks; at least one underscore so
  // plain words (`inspect`, `history`) and camelCase params never match.
  const re = /`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prompt)) !== null) names.add(m[1]);
  return names;
}

/** Trailing-segment names from plugin-skill-handlers' registration keys
 *  ('@scope/plugin:skill_name' → 'skill_name'). */
function extractSkillToolNames(source: string): Set<string> {
  const names = new Set<string>();
  const re = /'@signalsandsorcery\/[a-z0-9-]+:([a-z0-9_]+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) names.add(m[1]);
  return names;
}

const pluginTsxPath = PLUGIN_TSX_CANDIDATES.find((p) => fs.existsSync(p));

const toolDefs = new Map<string, ScannedToolDefinition>();
for (const file of [...TOOL_SCAN_DIRS.flatMap(findTsFiles), ...TOOL_SCAN_FILES]) {
  collectToolDefinitions(parse(file), toolDefs);
}
const toolUniverse = new Set(toolDefs.keys());

describe('chat prompt tool vocabulary names callable tools', () => {
  test('the chat plugin source is reachable', () => {
    expect(pluginTsxPath).toBeDefined();
  });

  test('walker sanity: registry universe + skill names are non-trivial', () => {
    expect(toolUniverse.size).toBeGreaterThan(100);
    const skillNames = extractSkillToolNames(fs.readFileSync(SKILL_HANDLERS_PATH, 'utf8'));
    // generate_drums / generate_instrument / the shuffle twins at minimum.
    expect(skillNames.size).toBeGreaterThanOrEqual(4);
  });

  test('prompt extraction finds a meaningful vocabulary (guard is not scanning air)', () => {
    const prompt = extractDefaultSystemPrompt(fs.readFileSync(pluginTsxPath as string, 'utf8'));
    expect(prompt).toBeTruthy();
    const spans = extractSnakeCaseCodeSpans(prompt as string);
    // The quick-index alone carries 20+ names; a collapse here means the
    // extraction regex or the prompt marker drifted — fix the test, not the prompt.
    expect(spans.size).toBeGreaterThan(20);
  });

  test('every snake_case code span in DEFAULT_SYSTEM_PROMPT is callable (registry, skill, or synthetic)', () => {
    const prompt = extractDefaultSystemPrompt(fs.readFileSync(pluginTsxPath as string, 'utf8'));
    const spans = extractSnakeCaseCodeSpans(prompt as string);
    const skillNames = extractSkillToolNames(fs.readFileSync(SKILL_HANDLERS_PATH, 'utf8'));

    const dangling = [...spans].filter(
      (name) =>
        !toolUniverse.has(name) &&
        !skillNames.has(name) &&
        !SYNTHETIC_TOOLS.has(name) &&
        !NON_TOOL_ALLOWLIST.has(name),
    );
    expect({
      hint:
        'DEFAULT_SYSTEM_PROMPT (sas-chat-plugin/src/plugin.tsx) teaches these names ' +
        'but nothing registers them. Either the tool was renamed/deleted (fix the ' +
        'prompt), it has not shipped yet (ship it first), or it is genuinely not a ' +
        'tool (add to NON_TOOL_ALLOWLIST with a comment).',
      dangling: dangling.sort(),
    }).toEqual({ hint: expect.any(String), dangling: [] });
  });
});
