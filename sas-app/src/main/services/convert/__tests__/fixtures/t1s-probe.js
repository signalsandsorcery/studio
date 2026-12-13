/* eslint-disable @typescript-eslint/no-var-requires */
/**
 * S-550 T1s probe: run as a child `node` under the lab's pinned fswatch recorder (DYLD_INSERT_LIBRARIES). Each mode
 * is one behaviour the oracle must judge: `null` (the do-nothing converter: it only READS its input), and the
 * syscall mutants of note §5 T1s (a source sample opened O_RDWR without writing; the live DB opened without
 * SQLITE_OPEN_READONLY; a file created outside the run's own folder). Synthetic fixture paths only (D-456).
 *
 * argv: <mode> <json args>
 */
'use strict';
const fs = require('fs');

const mode = process.argv[2];
const args = JSON.parse(process.argv[3] || '{}');

function main() {
  switch (mode) {
    case 'null': {
      // The do-nothing converter: it reads its input and writes nothing anywhere.
      fs.readFileSync(args.input);
      return;
    }
    case 'rdwr-sample': {
      fs.readFileSync(args.input);
      const fd = fs.openSync(args.sample, 'r+'); // O_RDWR, no write: still a write-mode open
      fs.closeSync(fd);
      return;
    }
    case 'db-rw': {
      fs.readFileSync(args.input);
      const Database = require(args.sqlite);
      const db = new Database(args.dbPath); // no readonly flag: SQLITE_OPEN_READWRITE
      db.prepare('SELECT COUNT(*) AS n FROM projects').get();
      db.close();
      return;
    }
    case 'outside-dest': {
      fs.readFileSync(args.input);
      fs.writeFileSync(args.outside, 'x'); // a create outside the run's folder
      return;
    }
    case 'snapshot': {
      // The real snapshot's syscalls (slice A3): a READONLY handle, VACUUM INTO a target under the run's folder.
      const Database = require(args.sqlite);
      const src = new Database(args.dbPath, { readonly: true, fileMustExist: true });
      src.prepare('VACUUM INTO ?').run(args.target);
      src.close();
      const copy = new Database(args.target, { fileMustExist: true });
      copy.pragma('journal_mode = DELETE');
      copy.close();
      return;
    }
    default:
      throw new Error(`unknown mode ${mode}`);
  }
}

main();
