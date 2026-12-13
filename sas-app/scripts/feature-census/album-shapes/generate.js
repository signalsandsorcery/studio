#!/usr/bin/env node
/**
 * Album-shape fixture generator (S-591): loads generate.ts through the app's ts-node config (tsconfig.scripts.json,
 * transpile-only) and runs it. The arguments are documented in generate.ts.
 */
/* eslint-disable @typescript-eslint/no-var-requires -- a plain CommonJS launcher */
const path = require('path');

const APP = path.resolve(__dirname, '..', '..', '..');
require(path.join(APP, 'node_modules', 'ts-node')).register({ transpileOnly: true, project: path.join(APP, 'tsconfig.scripts.json') });
require('./generate.ts')
  .main()
  .then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`[album-shapes] error: ${err instanceof Error ? err.stack : String(err)}\n`);
      process.exit(2);
    }
  );
