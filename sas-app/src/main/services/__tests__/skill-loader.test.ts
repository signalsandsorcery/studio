import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { SkillLoader, parseFrontmatter } from '../skill-loader';

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeSkill(
  rootDir: string,
  dirName: string,
  content: string
): Promise<void> {
  const skillDir = path.join(rootDir, dirName);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), content, 'utf8');
}

describe('parseFrontmatter', () => {
  it('returns null when the file does not start with ---', () => {
    expect(parseFrontmatter('hello world')).toBeNull();
    expect(parseFrontmatter('# Skill\nno frontmatter here')).toBeNull();
  });

  it('returns null when the frontmatter is never closed', () => {
    expect(parseFrontmatter('---\nname: x\nthis never closes')).toBeNull();
  });

  it('parses a simple frontmatter and returns the body', () => {
    const result = parseFrontmatter(
      '---\nname: foo\ndescription: a thing\n---\nbody text\nmore text'
    );
    expect(result).not.toBeNull();
    expect(result!.frontmatter).toEqual({ name: 'foo', description: 'a thing' });
    expect(result!.body).toBe('body text\nmore text');
  });

  it('strips matched single or double quotes from values', () => {
    const result = parseFrontmatter(
      '---\nname: "quoted"\ndescription: \'also quoted\'\n---\n'
    );
    expect(result!.frontmatter).toEqual({
      name: 'quoted',
      description: 'also quoted',
    });
  });

  it('skips comment lines and blank lines inside frontmatter', () => {
    const result = parseFrontmatter(
      '---\n# this is a comment\nname: foo\n\ndescription: bar\n---\n'
    );
    expect(result!.frontmatter).toEqual({ name: 'foo', description: 'bar' });
  });

  it('normalizes CRLF line endings', () => {
    const result = parseFrontmatter('---\r\nname: foo\r\ndescription: bar\r\n---\r\nbody');
    expect(result!.frontmatter).toEqual({ name: 'foo', description: 'bar' });
    expect(result!.body).toBe('body');
  });

  it('handles a frontmatter that ends at EOF without a trailing newline', () => {
    const result = parseFrontmatter('---\nname: foo\ndescription: bar\n---');
    expect(result!.frontmatter).toEqual({ name: 'foo', description: 'bar' });
    expect(result!.body).toBe('');
  });
});

describe('SkillLoader', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await makeTempDir('skill-loader-test-');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns an empty list when the skills directory does not exist', async () => {
    const loader = new SkillLoader({ rootDir: path.join(tmpDir, 'does-not-exist') });
    await loader.load();
    expect(loader.listSkills()).toEqual([]);
    expect(loader.getIssues()).toEqual([]);
  });

  it('discovers and parses valid skills', async () => {
    await writeSkill(
      tmpDir,
      'alpha',
      '---\nname: alpha\ndescription: first skill\n---\nbody A'
    );
    await writeSkill(
      tmpDir,
      'beta',
      '---\nname: beta\ndescription: second skill\n---\nbody B'
    );

    const loader = new SkillLoader({ rootDir: tmpDir });
    await loader.load();

    const skills = loader.listSkills();
    expect(skills.map((s) => s.name)).toEqual(['alpha', 'beta']);
    expect(skills[0].description).toBe('first skill');

    const manifest = loader.readSkill('alpha');
    expect(manifest).not.toBeNull();
    expect(manifest!.body).toBe('body A');
    expect(manifest!.metadata.name).toBe('alpha');
    expect(manifest!.rootDir).toBe(path.join(tmpDir, 'alpha'));
  });

  it('skips directories with no SKILL.md and records the issue', async () => {
    await fs.mkdir(path.join(tmpDir, 'empty'), { recursive: true });
    await writeSkill(
      tmpDir,
      'good',
      '---\nname: good\ndescription: a skill\n---\nhello'
    );

    const loader = new SkillLoader({ rootDir: tmpDir });
    await loader.load();

    expect(loader.listSkills().map((s) => s.name)).toEqual(['good']);
    const issues = loader.getIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0].reason).toMatch(/SKILL\.md not found/);
  });

  it('skips skills missing required frontmatter fields', async () => {
    await writeSkill(
      tmpDir,
      'no-desc',
      '---\nname: no-desc\n---\nbody'
    );
    await writeSkill(
      tmpDir,
      'no-name',
      '---\ndescription: missing name\n---\nbody'
    );
    await writeSkill(
      tmpDir,
      'good',
      '---\nname: good\ndescription: works\n---\nbody'
    );

    const loader = new SkillLoader({ rootDir: tmpDir });
    await loader.load();

    expect(loader.listSkills().map((s) => s.name)).toEqual(['good']);
    expect(loader.getIssues()).toHaveLength(2);
    for (const issue of loader.getIssues()) {
      expect(issue.reason).toMatch(/missing required/);
    }
  });

  it('rejects when frontmatter name disagrees with directory name', async () => {
    await writeSkill(
      tmpDir,
      'my-dir',
      '---\nname: different-name\ndescription: oops\n---\n'
    );

    const loader = new SkillLoader({ rootDir: tmpDir });
    await loader.load();

    expect(loader.listSkills()).toEqual([]);
    expect(loader.getIssues()[0].reason).toMatch(/does not match directory name/);
  });

  it('rejects names that are not kebab-case', async () => {
    await writeSkill(
      tmpDir,
      'Bad_Name',
      '---\nname: Bad_Name\ndescription: invalid name\n---\n'
    );

    const loader = new SkillLoader({ rootDir: tmpDir });
    await loader.load();

    expect(loader.listSkills()).toEqual([]);
  });

  it('returns null for unknown skill names', async () => {
    const loader = new SkillLoader({ rootDir: tmpDir });
    await loader.load();
    expect(loader.readSkill('nope')).toBeNull();
  });

  it('throws if accessed before load()', () => {
    const loader = new SkillLoader({ rootDir: tmpDir });
    expect(() => loader.listSkills()).toThrow(/call load/);
    expect(() => loader.readSkill('any')).toThrow(/call load/);
    expect(() => loader.getIssues()).toThrow(/call load/);
  });

  it('reload() clears cache and re-scans', async () => {
    await writeSkill(
      tmpDir,
      'one',
      '---\nname: one\ndescription: first\n---\n'
    );
    const loader = new SkillLoader({ rootDir: tmpDir });
    await loader.load();
    expect(loader.listSkills()).toHaveLength(1);

    await writeSkill(
      tmpDir,
      'two',
      '---\nname: two\ndescription: second\n---\n'
    );
    await loader.load();
    expect(loader.listSkills().map((s) => s.name)).toEqual(['one', 'two']);
  });

  it('discovers the real shipped skills directory and finds the expected skills', async () => {
    const repoSkillsDir = path.resolve(__dirname, '..', '..', '..', '..', 'skills');
    const exists = await fs
      .stat(repoSkillsDir)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      return;
    }

    const loader = new SkillLoader({ rootDir: repoSkillsDir });
    await loader.load();

    const names = loader.listSkills().map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(['sas-terminology']));
    expect(loader.getIssues()).toEqual([]);
  });
});
