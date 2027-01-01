import * as fs from 'fs';
import * as path from 'path';

import { isSasprojectPath, projectPathToOpen } from '../../shared/types/project-ref';

/**
 * The path to open for what a person picked: the project around it ([`projectPathToOpen`]), or the one project that a
 * picked folder holds. Two projects in it are a choice that only the person can make, so the folder stays as picked, and
 * so does one that cannot be listed: the open then says what is wrong with it.
 */
export async function pickedProjectPath(picked: string): Promise<string> {
  const named = projectPathToOpen(picked);
  if (isSasprojectPath(named)) return named;
  const entries = await fs.promises.readdir(named, { withFileTypes: true }).catch(() => []);
  const projects = entries.filter((e) => e.isDirectory() && isSasprojectPath(e.name));
  return projects.length === 1 ? path.join(named, projects[0].name) : named;
}
