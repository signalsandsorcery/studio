import { promises as fs } from 'fs';
import path from 'path';

import type {
  AgentSkillMetadata,
  AgentSkillManifest,
} from '../../shared/types/plugin-sdk.types';

export type SkillMetadata = AgentSkillMetadata;
export type SkillManifest = AgentSkillManifest;

export interface SkillLoaderOptions {
  rootDir: string;
}

export interface SkillLoadIssue {
  skillDir: string;
  reason: string;
}

interface ParsedFrontmatter {
  frontmatter: Record<string, string>;
  body: string;
}

const FRONTMATTER_DELIMITER = '---';

export class SkillLoader {
  private cache = new Map<string, SkillManifest>();
  private issues: SkillLoadIssue[] = [];
  private loaded = false;

  constructor(private opts: SkillLoaderOptions) {}

  async load(): Promise<void> {
    this.cache.clear();
    this.issues = [];

    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(this.opts.rootDir, { withFileTypes: true });
    } catch (err) {
      const errno = (err as NodeJS.ErrnoException).code;
      if (errno === 'ENOENT') {
        this.loaded = true;
        return;
      }
      throw err;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const skillDir = path.join(this.opts.rootDir, entry.name);
      const skillMdPath = path.join(skillDir, 'SKILL.md');

      let raw: string;
      try {
        raw = await fs.readFile(skillMdPath, 'utf8');
      } catch (err) {
        const errno = (err as NodeJS.ErrnoException).code;
        if (errno === 'ENOENT') {
          this.issues.push({ skillDir, reason: 'SKILL.md not found' });
          continue;
        }
        throw err;
      }

      const parsed = parseFrontmatter(raw);
      if (!parsed) {
        this.issues.push({ skillDir, reason: 'no YAML frontmatter' });
        continue;
      }

      const metadata = validateMetadata(parsed.frontmatter);
      if (!metadata) {
        this.issues.push({
          skillDir,
          reason: 'frontmatter missing required "name" or "description"',
        });
        continue;
      }

      if (metadata.name !== entry.name) {
        this.issues.push({
          skillDir,
          reason: `frontmatter name "${metadata.name}" does not match directory name "${entry.name}"`,
        });
        continue;
      }

      if (this.cache.has(metadata.name)) {
        this.issues.push({
          skillDir,
          reason: `duplicate skill name "${metadata.name}"`,
        });
        continue;
      }

      this.cache.set(metadata.name, {
        metadata,
        body: parsed.body,
        rootDir: skillDir,
        skillMdPath,
      });
    }

    this.loaded = true;
  }

  listSkills(): SkillMetadata[] {
    this.assertLoaded();
    return Array.from(this.cache.values())
      .map((m) => m.metadata)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  readSkill(name: string): SkillManifest | null {
    this.assertLoaded();
    return this.cache.get(name) ?? null;
  }

  getIssues(): SkillLoadIssue[] {
    this.assertLoaded();
    return [...this.issues];
  }

  private assertLoaded(): void {
    if (!this.loaded) {
      throw new Error('SkillLoader: call load() before accessing skills');
    }
  }
}

export function parseFrontmatter(raw: string): ParsedFrontmatter | null {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith(`${FRONTMATTER_DELIMITER}\n`)) {
    return null;
  }

  const afterOpen = normalized.slice(FRONTMATTER_DELIMITER.length + 1);
  const closeIdx = afterOpen.indexOf(`\n${FRONTMATTER_DELIMITER}\n`);
  const closeIdxEof = afterOpen.endsWith(`\n${FRONTMATTER_DELIMITER}`)
    ? afterOpen.length - FRONTMATTER_DELIMITER.length - 1
    : -1;

  let yamlBlock: string;
  let body: string;

  if (closeIdx >= 0) {
    yamlBlock = afterOpen.slice(0, closeIdx);
    body = afterOpen.slice(closeIdx + FRONTMATTER_DELIMITER.length + 2);
  } else if (closeIdxEof >= 0) {
    yamlBlock = afterOpen.slice(0, closeIdxEof);
    body = '';
  } else {
    return null;
  }

  const frontmatter: Record<string, string> = {};
  for (const line of yamlBlock.split('\n')) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx < 0) continue;

    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) frontmatter[key] = value;
  }

  return { frontmatter, body };
}

function validateMetadata(frontmatter: Record<string, string>): SkillMetadata | null {
  const name = frontmatter.name;
  const description = frontmatter.description;
  if (!name || !description) return null;
  if (!/^[a-z0-9-]+$/.test(name)) return null;
  return { ...frontmatter, name, description };
}

let sharedLoaderPromise: Promise<SkillLoader> | null = null;

export function resolveDefaultSkillsDir(): string {
  if (process.env.SAS_SKILLS_DIR) return process.env.SAS_SKILLS_DIR;
  return path.resolve(__dirname, '..', '..', '..', 'skills');
}

export async function getSharedSkillLoader(rootDir?: string): Promise<SkillLoader> {
  if (!sharedLoaderPromise) {
    const resolvedRoot = rootDir ?? resolveDefaultSkillsDir();
    sharedLoaderPromise = (async () => {
      const loader = new SkillLoader({ rootDir: resolvedRoot });
      await loader.load();
      return loader;
    })();
  }
  return sharedLoaderPromise;
}

export function _resetSharedSkillLoaderForTests(): void {
  sharedLoaderPromise = null;
}
