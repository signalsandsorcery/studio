"use strict";
/**
 * sas engine — engine status
 *
 * The engine doesn't expose a status tool yet. For health-style checks use
 * `sas health` (hits /api/v1/health), which confirms the API server is up
 * and reachable.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerEngineCommand = registerEngineCommand;
function registerEngineCommand(program) {
    const engine = program
        .command('engine')
        .description('Audio engine status and control');
    engine
        .command('status')
        .description('Show engine state (not exposed via the tool surface — use `sas health`)')
        .action(() => {
        console.error('engine status is not exposed via the tool surface.');
        console.error("For a basic reachability check, run 'sas health' (uses /api/v1/health).");
        console.error('For live deck/track state, run \'sas deck watch\' (SSE).');
        process.exit(2);
    });
}
//# sourceMappingURL=engine.js.map