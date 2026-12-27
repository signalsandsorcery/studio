#!/usr/bin/env node
/**
 * Downloads (or reads from a local cache), SHA-256-verifies, and unpacks the pinned
 * Wave-1 headless WebAssembly synthesizer, sampler, and studio FX release bundles
 * (`src/renderer/services/browserWasmEngines.pin.json`) into a Web Lab static root.
 *
 * Usage:
 *   node scripts/stage-wasm-engines.mjs [target-dir] [--local-repos <repos-parent-dir>] [--include-surge]
 *
 * Examples:
 *   node scripts/stage-wasm-engines.mjs                       # stages into sas-app/public/{instruments,effects}/
 *   node scripts/stage-wasm-engines.mjs dist/browser          # stages into built Vite output dist/browser/{instruments,effects}/
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirnameSafe(__filename);
const APP_ROOT = path.resolve(__dirname, '..');
const PIN_PATH = path.join(APP_ROOT, 'src/renderer/services/browserWasmEngines.pin.json');

function dirnameSafe(p) {
  return path.dirname(p);
}

function sha256File(filePath) {
  const bytes = fs.readFileSync(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

async function fetchArchive(url, destFile) {
  const resp = await fetch(url, { redirect: 'follow' });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} downloading ${url}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(destFile, buf);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let targetDir = path.join(APP_ROOT, 'public');
  let localReposDir = null;
  let archivesDir = null;
  let includeSurge = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--local-repos') {
      localReposDir = path.resolve(args[i + 1]);
      i += 1;
    } else if (a === '--archives-dir') {
      archivesDir = path.resolve(args[i + 1]);
      i += 1;
    } else if (a === '--include-surge') {
      includeSurge = true;
    } else if (!a.startsWith('--')) {
      targetDir = path.resolve(APP_ROOT, a);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return { targetDir, localReposDir, archivesDir, includeSurge };
}

async function main() {
  const { targetDir, localReposDir, archivesDir, includeSurge } = parseArgs(process.argv);
  const pinDoc = JSON.parse(fs.readFileSync(PIN_PATH, 'utf8'));
  const entries = [...pinDoc.engines];
  if (includeSurge && pinDoc.surgeBaseline) {
    entries.unshift(pinDoc.surgeBaseline);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-stage-wasm-'));
  try {
    for (const engine of entries) {
      const repoName = engine.repo.split('/')[1];
      const flatCandidate = archivesDir ? path.join(archivesDir, engine.archive) : null;
      const localCandidate = localReposDir
        ? path.join(localReposDir, repoName, 'dist-web', engine.archive)
        : null;

      let archivePath;
      if (flatCandidate && fs.existsSync(flatCandidate)) {
        archivePath = flatCandidate;
      } else if (localCandidate && fs.existsSync(localCandidate)) {
        archivePath = localCandidate;
      } else {
        archivePath = path.join(tmpRoot, engine.archive);
        await fetchArchive(engine.url, archivePath);
      }

      const actualSha = sha256File(archivePath);
      if (actualSha !== engine.sha256) {
        throw new Error(
          `SHA-256 mismatch for ${engine.archive}: expected ${engine.sha256}, got ${actualSha}`,
        );
      }

      const extractTmp = path.join(tmpRoot, `extract-${engine.folder}`);
      fs.mkdirSync(extractTmp, { recursive: true });
      execFileSync('tar', ['-xzf', archivePath, '-C', extractTmp]);

      const unpackedSubdirs = fs.readdirSync(extractTmp);
      if (unpackedSubdirs.length !== 1) {
        throw new Error(`Expected 1 top-level folder in ${engine.archive}, got ${unpackedSubdirs.length}`);
      }
      const unpackedRoot = path.join(extractTmp, unpackedSubdirs[0]);

      const destDir =
        engine.kind === 'surge'
          ? path.join(targetDir, 'surge')
          : path.join(targetDir, engine.kind === 'effect' ? 'effects' : 'instruments', engine.folder);

      fs.mkdirSync(destDir, { recursive: true });
      for (const item of fs.readdirSync(unpackedRoot)) {
        // Keep tracked public/surge/worklet.js and ATTRIBUTION.md intact if staging into public/surge
        const srcPath = path.join(unpackedRoot, item);
        const dstPath = path.join(destDir, item);
        fs.rmSync(dstPath, { recursive: true, force: true });
        fs.cpSync(srcPath, dstPath, { recursive: true });
      }
      console.log(
        `staged ${engine.id} (${engine.license}) [${actualSha.slice(0, 12)}] -> ${path.relative(APP_ROOT, destDir) || destDir}`,
      );
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
