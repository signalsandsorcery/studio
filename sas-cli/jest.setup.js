// S-387: point the app's door discovery file at a path that does not exist, so no test reads the real
// ~/.signals-and-sorcery/api.json (a test that needs one sets SAS_API_DISCOVERY_FILE itself).
if (!process.env.SAS_API_DISCOVERY_FILE) {
  process.env.SAS_API_DISCOVERY_FILE = require('path').join(require('os').tmpdir(), 'sas-cli-jest-no-door', 'api.json');
}
delete process.env.SAS_API_TOKEN;
// Linux: the runtime folder the CLI reads (config runtimeDirsUnder) is never the session's real $XDG_RUNTIME_DIR.
process.env.XDG_RUNTIME_DIR = require('path').join(require('os').tmpdir(), 'sas-cli-jest-runtime');
// The XDG base folders follow the test's home, never the runner's session (GitHub's Ubuntu runner sets XDG_CONFIG_HOME).
for (const v of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) delete process.env[v];
