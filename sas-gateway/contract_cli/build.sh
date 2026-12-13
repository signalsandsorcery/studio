#!/usr/bin/env bash
# Bundle the shared contract package's engine into vendor/contract.mjs (the
# gateway's Local Arranger sync API runs it under node). Like
# vendor/generator.mjs it is a gitignored build artifact: rebuild after any
# change to sas-arranger/packages/contract/src/arrangement, before a deploy.
# esbuild comes from the sas-arranger workspace (`npm install` there once).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
esbuild="$here/../../sas-arranger/node_modules/.bin/esbuild"
if [ ! -x "$esbuild" ]; then
  echo "esbuild not found at $esbuild — run \`npm install\` in sas-arranger" >&2
  exit 1
fi
"$esbuild" "$here/cli.ts" --bundle --platform=node --format=esm --target=node20 \
  --log-level=warning --outfile="$here/../vendor/contract.mjs"
echo "vendor/contract.mjs built ($(wc -c < "$here/../vendor/contract.mjs" | tr -d ' ') bytes)"
