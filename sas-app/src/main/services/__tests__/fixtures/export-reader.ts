/** The format's own reader (sas-arranger packages/contract/export/reader), an ES module, built for these tests. */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

export interface ExportReader {
  validateExport(json: unknown): { ok: boolean; errors: unknown[]; warnings: unknown[]; hashes?: Record<string, string> };
}

export function exportReader(): ExportReader {
  const app = path.resolve(__dirname, '../../../../..');
  const source = path.resolve(app, '../sas-arranger/packages/contract/export/reader/src');
  const esbuild = require.resolve('esbuild/bin/esbuild', { paths: [app] });
  const [program, first] = process.platform === 'win32' ? [process.execPath, [esbuild]] : [esbuild, []];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-reader-'));
  try {
    const out = path.join(dir, 'reader.cjs');
    const packages = [path.join(app, 'node_modules'), process.env.NODE_PATH].filter(Boolean).join(path.delimiter);
    execFileSync(program, [...first, path.join(source, 'read.ts'), '--bundle', '--platform=node', '--format=cjs', '--log-level=error', `--outfile=${out}`,
      `--define:import.meta.url=${JSON.stringify(pathToFileURL(path.join(source, 'schemas.ts')).href)}`], { env: { ...process.env, NODE_PATH: packages } });
    return jest.requireActual<ExportReader>(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
