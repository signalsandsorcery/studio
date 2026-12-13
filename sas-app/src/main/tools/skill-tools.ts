/**
 * Skill tools (chat-to-DAW M0, S-392): serve the ONE skills corpus (`sas-app/skills/<name>/SKILL.md`, loaded by
 * `skill-loader.ts`, `SAS_SKILLS_DIR` overrides the directory) to every door. Until now the corpus reached no agent
 * (only `host.listAgentSkills()` read it); `skill_search` / `skill_load` put it on the CLI door (`sas skill search`,
 * `sas skill load`), the HTTP door and the chat plugin through the one registry. Both are read-only and deferred.
 *
 * Ranking mirrors `tool_search` (name exact 100 / name word 60 / name substring 40 / description word 20 /
 * description substring 10), plus a body hit (5) so a skill is findable by what it teaches; scores add across query
 * tokens. No query lists the whole corpus.
 */
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type { AgentSkillManifest } from '../../shared/types/plugin-sdk.types';
import { getSharedSkillLoader } from '../services/skill-loader';
import { mkRemediation } from '../services/next-steps-engine';

interface SkillHit {
  name: string;
  description: string;
  score: number;
  snippet?: string;
}

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const SNIPPET_CHARS = 160;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenize(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .map((t: string) => t.trim())
    .filter((t: string) => t.length > 0);
}

/** Score one skill for one token (see the module comment). */
export function scoreSkillForToken(skill: { name: string; description: string; body: string }, token: string): number {
  const name = skill.name.toLowerCase();
  const desc = skill.description.toLowerCase();
  const word = new RegExp(`\\b${escapeRegex(token)}\\b`);
  let score = 0;
  if (name === token) score += 100;
  else if (word.test(name)) score += 60;
  else if (name.includes(token)) score += 40;
  if (word.test(desc)) score += 20;
  else if (desc.includes(token)) score += 10;
  if (skill.body.toLowerCase().includes(token)) score += 5;
  return score;
}

function snippet(body: string, tokens: string[]): string | undefined {
  const lower = body.toLowerCase();
  for (const t of tokens) {
    const at = lower.indexOf(t);
    if (at < 0) continue;
    const start = Math.max(0, at - SNIPPET_CHARS / 2);
    return body.slice(start, start + SNIPPET_CHARS).replace(/\s+/g, ' ').trim();
  }
  return undefined;
}

function clampLimit(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

export const skill_search: ToolDefinition = {
  name: 'skill_search',
  description: `Search the S&S skills corpus (how-to know-how: vocabulary, MIR/DSP recipes, stem splitting) by topic.

WHEN TO USE: Before an unfamiliar task, or when the user uses an S&S term you are unsure of ("what roles exist?", "how do I find the BPM of a file?"). Then skill_load the best match.
WHEN NOT TO USE: To find a TOOL — use tool_search. Skills explain; tools act.
INPUTS: query="bpm detection" (optional; empty lists every skill), limit=10 (optional, max 50).
OUTPUTS: success → { changes: { skills: [{name, description, score, snippet?}], total, issues } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Topic words. Empty lists the whole corpus.' },
      limit: { type: 'integer', description: `Max results (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).` },
    },
    required: [],
  },
  cli: { command: 'skill search', examples: ['sas skill search --query "key detection"', 'sas skill_search --query roles'] },
  readOnly: true,
  deferLoading: true,
  async handler(params: Record<string, unknown>): Promise<OperationResult> {
    const loader = await getSharedSkillLoader();
    const tokens = tokenize(typeof params.query === 'string' ? params.query : '');
    const limit = clampLimit(params.limit);
    const all = loader
      .listSkills()
      .map((m) => loader.readSkill(m.name))
      .filter((s): s is AgentSkillManifest => s !== null);
    const scored: SkillHit[] = all
      .map((s: AgentSkillManifest): SkillHit => {
        const doc = { name: s.metadata.name, description: s.metadata.description, body: s.body };
        const score = tokens.reduce((sum: number, t: string) => sum + scoreSkillForToken(doc, t), 0);
        const hit: SkillHit = { name: doc.name, description: doc.description, score };
        const snip = tokens.length > 0 ? snippet(s.body, tokens) : undefined;
        if (snip !== undefined) hit.snippet = snip;
        return hit;
      })
      .filter((r: SkillHit) => tokens.length === 0 || r.score > 0)
      .sort((a: SkillHit, b: SkillHit) => b.score - a.score || a.name.localeCompare(b.name));
    return {
      success: true,
      action: 'skill_search',
      message: tokens.length === 0 ? `${all.length} skill(s) in the corpus` : `${scored.length} skill(s) match`,
      changes: {
        skills: scored.slice(0, limit),
        total: scored.length,
        issues: loader.getIssues().map((i) => i.reason),
      },
    };
  },
};

export const skill_load: ToolDefinition = {
  name: 'skill_load',
  description: `Load one S&S skill in full (its SKILL.md body and metadata) by name.

WHEN TO USE: After skill_search names the skill you need.
WHEN NOT TO USE: To browse — use skill_search (an empty query lists every skill).
INPUTS: name="sas-terminology" (required, exact skill name).
OUTPUTS: success → { changes: { name, description, metadata, body } }. Unknown name → { error: 'skill_not_found', changes.available }.`,
  inputSchema: {
    type: 'object',
    properties: { name: { type: 'string', description: 'Exact skill name (kebab-case), from skill_search.' } },
    required: ['name'],
  },
  cli: { command: 'skill load', examples: ['sas skill load --name sas-terminology', 'sas skill_load --name mir-bpm-detection'] },
  readOnly: true,
  deferLoading: true,
  async handler(params: Record<string, unknown>): Promise<OperationResult> {
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    const loader = await getSharedSkillLoader();
    const skill = name === '' ? null : loader.readSkill(name);
    if (!skill) {
      const available = loader.listSkills().map((m) => m.name);
      return {
        success: false,
        action: 'skill_load',
        message: `No skill named '${name}'`,
        error: 'skill_not_found',
        changes: { available },
        remediation: mkRemediation('unsupported_value', {
          reason: `'${name}' is not in the skills corpus.`,
          fix: `Use one of: ${available.join(', ')}.`,
          cli: 'sas skill_search --query "<topic>"',
          retryable: true,
        }),
      };
    }
    return {
      success: true,
      action: 'skill_load',
      message: `Skill ${skill.metadata.name}`,
      changes: {
        name: skill.metadata.name,
        description: skill.metadata.description,
        metadata: skill.metadata,
        body: skill.body,
      },
    };
  },
};

export const skillTools: ToolDefinition[] = [skill_search, skill_load];
