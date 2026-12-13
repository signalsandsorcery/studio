/**
 * tool_search — progressive-disclosure discovery tool.
 *
 * Section 23.4 of ai-orchestration-design.md: the agent's default tool list
 * is the small curated core. Everything else is registered with
 * `deferLoading: true` and invisible to listTools() by default. When the
 * agent needs a specific capability ("export to wav", "import samples"),
 * it calls tool_search and discovers the deferred tool on demand.
 *
 * The ranking is deliberately simple and easy to reason about:
 *   - Name exact match: 100
 *   - Name word-boundary hit: 60
 *   - Name substring hit: 40
 *   - Description word-boundary hit: 20
 *   - Description substring hit: 10
 *
 * Scores accumulate across multiple query tokens so multi-word queries
 * like "export audio" rank accurately.
 */

import { ToolRegistry } from './tool-registry';
import type {
  OperationResult,
  ToolDefinition,
  ToolInfo,
} from '../../shared/types/tool-registry.types';

interface SearchMatch {
  name: string;
  description: string;
  inputSchema: unknown;
  score: number;
  deferLoading?: boolean;
  /** S-487 (doc 12 §4): set on a core project for a tool that does not run there (listed so an agent can explain). */
  unavailable?: string;
}

function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function scoreToolForToken(tool: ToolInfo, token: string): number {
  const name = tool.name.toLowerCase();
  const desc = tool.description.toLowerCase();
  let score = 0;

  // Name-level signals
  if (name === token) {
    score += 100;
  } else if (new RegExp(`\\b${escapeRegex(token)}\\b`).test(name)) {
    score += 60;
  } else if (name.includes(token)) {
    score += 40;
  }

  // Description-level signals
  if (new RegExp(`\\b${escapeRegex(token)}\\b`).test(desc)) {
    score += 20;
  } else if (desc.includes(token)) {
    score += 10;
  }

  return score;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function searchTools(query: string, limit: number): SearchMatch[] {
  const registry = ToolRegistry.getInstance();
  // S-487: on a core project the unsupported tools are listed too, marked unavailable (never hidden from search).
  const allTools = registry.listTools({ includeDeferred: true, includeUnavailable: true });
  const tokens = tokenize(query);
  if (tokens.length === 0) return [];

  const scored: SearchMatch[] = [];
  for (const tool of allTools) {
    // Don't surface tool_search itself in its own results
    if (tool.name === 'tool_search') continue;

    let total = 0;
    for (const token of tokens) {
      total += scoreToolForToken(tool, token);
    }
    if (total > 0) {
      scored.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        score: total,
        deferLoading: tool.deferLoading,
        ...(tool.unavailable !== undefined ? { unavailable: `not available on core projects: ${tool.unavailable}` } : {}),
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

const DEFAULT_LIMIT = 8;

export const toolSearchDefinition: ToolDefinition = {
  name: 'tool_search',
  cli: {
    command: 'tools search',
    examples: [
      'sas tools search --query reverb',
      'sas run tool_search -p query=reverb',
    ],
  },
  description: `Search the tool registry for capabilities not loaded in your default tool list. Returns matching tool names, descriptions, and input schemas so you can invoke them directly.

WHEN TO USE: You need a capability that isn't in your current tool list. Common categories that live OUTSIDE the default scene-scoped surface and need tool_search to reach: deck control ("play loop-a / loop-b", "stop a specific deck", "deck-level mute", "global BPM sync"), audio routing ("set output device", "list input devices"), project lifecycle ("list projects", "switch project"), transitions ("create transition", "list transitions"), history/undo (sas_history_*), audio export, sample import, plugin discovery. Reach for tool_search BEFORE giving up on a request — most "I don't have a tool for that" intuitions are wrong.
WHEN NOT TO USE: Don't call tool_search for everyday scene-level operations that ARE in your default list (scene CRUD, track CRUD, FX, MIDI generation, scene-level playback via dsl_play/dsl_stop). Don't use it to browse the whole registry — set a narrow query or pass limit=3 to focus results.
INPUTS: query="deck play" (string, required — can be multi-word; try multiple if first comes up empty), limit=8 (integer, optional, default 8, max 25).
OUTPUTS: success → { changes: { matches: [{ name, description, inputSchema, score, deferLoading }], query } }. Every match in the result is directly invokable by name — call it via your normal function-call mechanism. You do NOT need a separate "load" step. The chat surface resolves deferred tools on-demand and dispatches them through the same path as default-surface tools. Empty matches array if nothing scored > 0 (with a suggestion). Failure → { error, suggestion } for empty query.`,
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Keyword(s) describing the capability you want. Can be a multi-word phrase.',
      },
      limit: {
        type: 'number',
        description: 'Maximum matches to return (default 8, max 25).',
      },
    },
    required: ['query'],
  },
  async handler(params): Promise<OperationResult> {
    const query = typeof params.query === 'string' ? params.query : '';
    const limitRaw = typeof params.limit === 'number' ? params.limit : DEFAULT_LIMIT;
    const limit = Math.max(1, Math.min(25, Math.floor(limitRaw)));

    if (query.trim() === '') {
      return {
        success: false,
        action: 'tool_search',
        message: 'tool_search requires a non-empty query',
        error: 'Empty query',
        suggestion: 'Provide one or more keywords describing the capability you need (e.g. query="export wav" or query="import samples").',
      };
    }

    const matches = searchTools(query, limit);

    return {
      success: true,
      action: 'tool_search',
      message:
        matches.length > 0
          ? `Found ${matches.length} match${matches.length === 1 ? '' : 'es'} for "${query}"`
          : `No matches for "${query}"`,
      changes: { query, matches },
      suggestion:
        matches.length > 0
          ? `Pick the best match and call it directly. Use '${matches[0].name}' for the top-ranked result.`
          : 'Try broader keywords, or check the full tool list via list-actions.',
    };
  },
};
