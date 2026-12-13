#!/usr/bin/env node
/** Recovery uses the exact same fail-closed candidate/publication gates as npm run release. */
const { ReleaseManager } = require('./release');
if (require.main === module) {
  if (!process.argv.includes('--publish-built')) process.argv.push('--publish-built');
  new ReleaseManager().run().catch(error => { console.error(error); process.exitCode = 1; });
}
