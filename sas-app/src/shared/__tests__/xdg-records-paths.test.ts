/**
 * @jest-environment node
 *
 * Linux only moves: runs/traces are state, user plugins are data, the renderer and LLM logs join the other logs. macOS
 * and Windows keep their folders.
 */
import { describe, expect, it } from '@jest/globals';
import { agentRecordsDirUnder, llmLogsDirUnder, pluginsDirUnder, rendererLogPathUnder } from '../paths';

/** The macOS and Linux folders are joined with this system's separator; only their own system uses them. */
const slash = (p: string): string => p.replace(/\\/g, '/');

const MAC_UD = '/Users/u/Library/Application Support/signals-and-sorcery';
const LIN_UD = '/home/u/.config/signals-and-sorcery';

describe('the agent records, user plugins and the renderer/LLM logs per OS', () => {
  it('Linux: XDG state, data and the logs folder (absolute overrides honoured, relative ignored)', () => {
    expect(agentRecordsDirUnder('/home/u', 'linux', {})).toBe('/home/u/.local/state/signals-and-sorcery');
    expect(agentRecordsDirUnder('/home/u', 'linux', { XDG_STATE_HOME: '/x/state' })).toBe('/x/state/signals-and-sorcery');
    expect(agentRecordsDirUnder('/home/u', 'linux', { XDG_STATE_HOME: 'rel' })).toBe('/home/u/.local/state/signals-and-sorcery');
    expect(pluginsDirUnder('/home/u', LIN_UD, 'linux', {})).toBe('/home/u/.local/share/signals-and-sorcery/plugins');
    expect(pluginsDirUnder('/home/u', LIN_UD, 'linux', { XDG_DATA_HOME: '/x/data' })).toBe('/x/data/signals-and-sorcery/plugins');
    expect(pluginsDirUnder('/home/u', LIN_UD, 'linux', { XDG_DATA_HOME: './d' })).toBe('/home/u/.local/share/signals-and-sorcery/plugins');
    expect(rendererLogPathUnder('/home/u', LIN_UD, 'linux', {})).toBe('/home/u/.local/state/signals-and-sorcery/logs/renderer-logs.ndjson');
    expect(llmLogsDirUnder('/home/u', LIN_UD, 'linux', {})).toBe('/home/u/.local/state/signals-and-sorcery/logs/llm-logs');
  });

  it('Linux: nothing in a home dotdir and nothing in the config folder', () => {
    const all = [
      agentRecordsDirUnder('/home/u', 'linux', {}), pluginsDirUnder('/home/u', LIN_UD, 'linux', {}),
      rendererLogPathUnder('/home/u', LIN_UD, 'linux', {}), llmLogsDirUnder('/home/u', LIN_UD, 'linux', {}),
    ];
    for (const p of all) {
      expect(p).not.toContain('/.signals-and-sorcery');
      expect(p.startsWith(LIN_UD)).toBe(false);
    }
  });

  it('macOS: unchanged', () => {
    expect(slash(agentRecordsDirUnder('/Users/u', 'darwin', { XDG_STATE_HOME: '/x' }))).toBe('/Users/u/.signals-and-sorcery');
    expect(slash(pluginsDirUnder('/Users/u', MAC_UD, 'darwin', {}))).toBe(`${MAC_UD}/plugins`);
    expect(slash(rendererLogPathUnder('/Users/u', MAC_UD, 'darwin', {}))).toBe(`${MAC_UD}/renderer-logs.ndjson`);
    expect(slash(llmLogsDirUnder('/Users/u', MAC_UD, 'darwin', {}))).toBe(`${MAC_UD}/llm-logs`);
  });
});
