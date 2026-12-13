/**
 * Album-shape fixture generator CLI (S-591, D-882). live.mjs runs it before the album-shape checks. It can also be run
 * alone:
 *
 *   node scripts/feature-census/album-shapes/generate.js --cache <dir> --sas-convert <bin> [--album-shapes default|all|1,2,..]
 *
 * It prints one JSON line, `{ dir, reused, manifest: <manifest.json path> }`, on stdout; progress goes to stderr.
 */
import * as path from 'path';
import { ensureShapePackages } from './build';
import { selectShapes } from './shapes';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i >= 0) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

export async function main(): Promise<number> {
  const cache = arg('--cache');
  const sasConvert = arg('--sas-convert');
  if (!cache || !sasConvert) {
    process.stderr.write('usage: generate --cache <dir> --sas-convert <bin> [--album-shapes default|all|1,2,..]\n');
    return 2;
  }
  // Module chatter (console.log) goes to stderr: stdout carries the one result line.
  console.log = (...a: unknown[]): void => {
    process.stderr.write(`${a.map(String).join(' ')}\n`);
  };
  const rows = selectShapes(arg('--album-shapes'));
  const started = Date.now();
  const r = await ensureShapePackages({
    cacheRoot: path.resolve(cache),
    sasConvert: path.resolve(sasConvert),
    rows,
    log: (s: string): void => {
      process.stderr.write(`[album-shapes] ${s}\n`);
    },
  });
  process.stderr.write(`[album-shapes] ${r.reused ? 'reused' : 'made'} ${r.manifest.shapes.length} packages in ${Date.now() - started} ms (${r.dir})\n`);
  // A short line (a pipe that outlives process.exit holds at most 64 KiB): live.mjs reads the manifest from its file.
  await new Promise<void>((resolve) => process.stdout.write(`${JSON.stringify({ dir: r.dir, reused: r.reused, manifest: path.join(r.dir, 'manifest.json') })}\n`, () => resolve()));
  return r.manifest.shapes.every((s) => s.convert.ok) ? 0 : 1;
}
