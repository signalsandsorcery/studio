/**
 * @jest-environment node
 *
 * S-392: skill_search / skill_load serve the ONE skills corpus (sas-app/skills, SAS_SKILLS_DIR overrides) through the
 * registry, plus a drift guard on the shipped corpus: every skill parses, the vocabulary skill's role list is the
 * canonical one, and every backticked snake_case name in a skill is a registered tool (or a named non-tool token).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { skill_search, skill_load, scoreSkillForToken } from '../skill-tools';
import { SkillLoader, _resetSharedSkillLoaderForTests } from '../../services/skill-loader';
import { LLM_PROMPT_ROLES_TUPLE } from '../../../music-engine/constants/instrument-classification';
import { ALLOWED_SCENE_BARS } from '../../../music-engine/services/transition-bars';
import { collectToolDefinitions, findTsFiles, parse, type ScannedToolDefinition } from '../../__tests__/helpers/ast-scan';

const REAL_SKILLS_DIR = path.resolve(__dirname, '..', '..', '..', '..', 'skills');

function writeSkill(root: string, name: string, description: string, body: string): void {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
}

describe('skill_search / skill_load (S-392)', () => {
  let root: string;
  const prev = process.env.SAS_SKILLS_DIR;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-skills-'));
    writeSkill(root, 'mir-bpm-detection', 'Detect the tempo (BPM) of an audio file.', 'Call sas_analyze_audio with analyses bpm.');
    writeSkill(root, 'sas-terminology', 'Full S&S domain vocabulary: roles, panels, decks.', 'The 21 canonical roles. Tempo lives in the contract.');
    writeSkill(root, 'dsp-time-stretch', 'Time-stretch audio to a target BPM.', 'Signalsmith stretch keeps pitch.');
    fs.mkdirSync(path.join(root, 'broken'));
    process.env.SAS_SKILLS_DIR = root;
    _resetSharedSkillLoaderForTests();
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.SAS_SKILLS_DIR;
    else process.env.SAS_SKILLS_DIR = prev;
    _resetSharedSkillLoaderForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('are read-only, deferred, and generate `sas skill search|load`', () => {
    for (const t of [skill_search, skill_load]) {
      expect(t.readOnly).toBe(true);
      expect(t.deferLoading).toBe(true);
      expect(t.emits).toBeUndefined();
    }
    expect(skill_search.cli?.command).toBe('skill search');
    expect(skill_load.cli?.command).toBe('skill load');
  });

  it('an empty query lists the corpus, alphabetically, with loader issues reported', async () => {
    const r = await skill_search.handler({});
    expect(r.success).toBe(true);
    const changes = r.changes as { skills: Array<{ name: string }>; total: number; issues: string[] };
    expect(changes.skills.map((s) => s.name)).toEqual(['dsp-time-stretch', 'mir-bpm-detection', 'sas-terminology']);
    expect(changes.issues).toEqual(['SKILL.md not found']);
  });

  it('ranks by name, then description, then body; misses are dropped; limit applies', async () => {
    const r = await skill_search.handler({ query: 'bpm' });
    const skills = (r.changes as { skills: Array<{ name: string; score: number; snippet?: string }> }).skills;
    expect(skills.map((s) => s.name)).toEqual(['mir-bpm-detection', 'dsp-time-stretch']);
    expect(skills[0].score).toBeGreaterThan(skills[1].score);
    const tempo = await skill_search.handler({ query: 'tempo', limit: 1 });
    const t = tempo.changes as { skills: Array<{ name: string; snippet?: string }>; total: number };
    expect(t.total).toBe(2);
    expect(t.skills).toHaveLength(1);
    expect(t.skills[0].name).toBe('mir-bpm-detection');
    const none = await skill_search.handler({ query: 'zzzz' });
    expect((none.changes as { skills: unknown[] }).skills).toEqual([]);
  });

  it('scoreSkillForToken mirrors tool_search weights (+5 for a body hit)', () => {
    const doc = { name: 'mir-bpm-detection', description: 'Detect the tempo', body: 'onset' };
    expect(scoreSkillForToken(doc, 'mir-bpm-detection')).toBe(100);
    expect(scoreSkillForToken(doc, 'bpm')).toBe(60);
    expect(scoreSkillForToken(doc, 'tempo')).toBe(20);
    expect(scoreSkillForToken(doc, 'tem')).toBe(10);
    expect(scoreSkillForToken(doc, 'onset')).toBe(5);
  });

  it('skill_load returns the body; an unknown name lists what exists', async () => {
    const ok = await skill_load.handler({ name: 'sas-terminology' });
    expect(ok).toMatchObject({ success: true, changes: { name: 'sas-terminology', body: expect.stringContaining('21 canonical roles') } });
    const miss = await skill_load.handler({ name: 'nope' });
    expect(miss).toMatchObject({
      success: false,
      error: 'skill_not_found',
      remediation: { category: 'unsupported_value' },
      changes: { available: ['dsp-time-stretch', 'mir-bpm-detection', 'sas-terminology'] },
    });
  });
});

describe('the shipped skills corpus has not drifted (S-392)', () => {
  let loader: SkillLoader;

  beforeEach(async () => {
    loader = new SkillLoader({ rootDir: REAL_SKILLS_DIR });
    await loader.load();
  });

  it('every skill directory loads cleanly', () => {
    expect(loader.getIssues()).toEqual([]);
    expect(loader.listSkills().length).toBeGreaterThan(0);
  });

  it('sas-terminology lists exactly the canonical roles', () => {
    const body = loader.readSkill('sas-terminology')?.body ?? '';
    const section = body.split('## Roles')[1]?.split('\n## ')[0] ?? '';
    const listed = [...section.matchAll(/^- `([^`]+)`/gm)].map((m: RegExpMatchArray) => m[1]);
    expect([...listed].sort()).toEqual([...LLM_PROMPT_ROLES_TUPLE].sort());
    expect(body).toContain(`(${LLM_PROMPT_ROLES_TUPLE.length}, \`LLM_PROMPT_ROLES\``);
  });

  it('sas-terminology states the allowed scene lengths', () => {
    const body = loader.readSkill('sas-terminology')?.body ?? '';
    const bars = [...ALLOWED_SCENE_BARS];
    const phrase = `${bars.slice(0, -1).join(', ')}, or ${bars[bars.length - 1]} bars`;
    expect(body).toContain(phrase);
  });

  it('every backticked snake_case name in a skill is a registered tool', () => {
    const mainDir = path.resolve(__dirname, '..', '..');
    const defs = new Map<string, ScannedToolDefinition>();
    for (const file of [
      ...findTsFiles(path.join(mainDir, 'tools')),
      ...findTsFiles(path.join(mainDir, 'workflows')),
      path.join(mainDir, 'services', 'tool-search.ts'),
    ]) {
      collectToolDefinitions(parse(file), defs);
    }
    // Snake_case tokens in skills that are deliberately not tool names.
    const NOT_TOOLS = new Set<string>(['unsupported_value']);
    const unknown: string[] = [];
    for (const meta of loader.listSkills()) {
      const body = loader.readSkill(meta.name)?.body ?? '';
      for (const m of body.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
        if (!defs.has(m[1]) && !NOT_TOOLS.has(m[1])) unknown.push(`${meta.name}: ${m[1]}`);
      }
    }
    expect(unknown).toEqual([]);
  });
});
