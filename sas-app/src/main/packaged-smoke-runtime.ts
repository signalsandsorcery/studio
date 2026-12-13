/** Concrete headless bootstrap for the bounded synthetic proof. Entry remains review-gated. */
import * as fs from 'fs';
import { claimSmokeBootstrap, type ValidatedSmokeContract } from './packaged-smoke-contract';
import { StartupFailureBoundary } from './services/startup-failure-boundary';
import { PackagedSmokeLifecycle, installSmokeLifecycle, captureSmokeLease } from './services/packaged-smoke-lifecycle';
import { ownedSmokeLaunchIO, waitForOwnedSmokeServers } from './services/packaged-smoke-owned-launch';
import { syntheticSmokeAdmission } from './services/packaged-smoke-admission';
import { createSmokeProofSession } from './packaged-smoke-proof-session';

export async function runPackagedSmoke(validated: ValidatedSmokeContract): Promise<void> {
  const { contract: c, layout } = validated;
  if (!process.getuid) throw new Error('Smoke ownership unavailable');
  claimSmokeBootstrap(validated, { uid: process.getuid(), pid: process.pid, execPath: process.execPath, resourcesPath: process.resourcesPath });
  const { app } = await import('electron');
  if (!app.isPackaged) throw new Error('Smoke requires the packaged candidate');
  // Before any ordinary app module, logger or Store import.
  app.setPath('home', c.paths.home);
  app.setPath('appData', c.paths.appData);
  app.setPath('userData', c.paths.userData);
  app.setPath('sessionData', c.paths.userData);
  app.setPath('logs', c.paths.logs);
  app.setPath('temp', c.paths.tmp);
  const { initializeSettingsStore } = await import('./config-store');
  initializeSettingsStore();
  const boundary = new StartupFailureBoundary(code => app.exit(code), () => console.error('Packaged smoke terminated'), 2000);
  const fatal = (error: unknown): void => { void boundary.fail(error); };
  app.on('before-quit', event => { event.preventDefault(); fatal(new Error('Smoke quit requested')); });
  const active = (): void => { if (boundary.failed) throw new Error('Smoke startup revoked'); };
  await boundary.run(async () => {
    await app.whenReady();
    active();
    const { activeCoreDocument } = await import('./services/core-document-runtime');
    active();
    const { coreScenes } = await import('./services/core-document');
    active();
    const admission = syntheticSmokeAdmission(c, () => {
      const active = activeCoreDocument();
      return active ? { path: active.state.path, sceneIds: coreScenes(active.doc.project).map(item => item.scene.id) } : null;
    });
    const lifecycle = new PackagedSmokeLifecycle(layout, ownedSmokeLaunchIO(validated, process.pid), 10000, admission.assertRpc);
    const uninstall = installSmokeLifecycle(lifecycle);
    boundary.own(uninstall);
    boundary.own(() => lifecycle.stop());
    const { getAudioEngineManager } = await import('./services/audio-engine-manager');
    active();
    const manager = getAudioEngineManager();
    boundary.own(() => manager.stopOwnedStartupChild());
    // Default profile is already Rust. No experimental selector or alternate binary override.
    const status = await manager.start();
    if (boundary.failed || status.status !== 'running' || !status.pid) throw new Error('Smoke core startup failed');
    await manager.verifyOwnedSmokeCore();
    const child = await lifecycle.start('core', 21850, c.engine.executable);
    child.process.once('exit', () => fatal(new Error('Owned smoke core exited')));
    child.process.once('error', () => fatal(new Error('Owned smoke core failed')));
    const lease = captureSmokeLease(21850, () => fatal(new Error('Owned smoke core revoked')));
    if (!lease) throw new Error('Smoke ownership lease unavailable');
    boundary.own(() => lease.dispose());
    const proof = createSmokeProofSession({ validatedSmoke: true, nonce: c.nonce, key: c.auth.key, pid: process.pid, corePid: status.pid, mcpPort: 21870, assertOwned: lease, onSocketClosed: () => fatal(new Error('Authenticated smoke socket closed')) });
    boundary.own(() => proof.revoke());
    const { defaultCoreProjectSessionDeps, setCoreProjectSessionDeps } = await import('./services/core-project-session');
    active();
    const session = defaultCoreProjectSessionDeps();
    // Same core project implementation; only storage is scoped to the launcher-owned scratch root.
    setCoreProjectSessionDeps({ ...session, defaultProjectsFolder: () => c.paths.projects });
    boundary.own(() => setCoreProjectSessionDeps(null));
    const { wireRustCoreStartup } = await import('./services/rust-core-startup');
    active();
    await wireRustCoreStartup();
    active();
    const { registerAllTools } = await import('./tools/register-all-tools');
    active();
    registerAllTools();
    const { SASApiServer } = await import('./api-server');
    active();
    const api = new SASApiServer({ proof, assertToolRequest: admission.assertToolRequest, observeToolResult: admission.observeToolResult, fatal });
    boundary.own(() => api.stop());
    api.start();
    const { SasMcpServer } = await import('./mcp-server');
    active();
    const mcp = new SasMcpServer({ port: 21870, smokeFatal: fatal });
    boundary.own(() => mcp.stop());
    await mcp.start();
    await waitForOwnedSmokeServers(validated, process.pid);
    lease();
    if (boundary.failed) throw new Error('Smoke startup already failed');
    // Auth key is deliberately absent. ACK is readiness, never a passing functional/release receipt.
    const ack = { schema: 1, nonce: c.nonce, status: 'ready', packaged: true, metadataHelper: c.metadataHelper, pid: process.pid, corePid: status.pid, engine: c.engine, paths: c.paths, ports: c.ports, policy: c.policy };
    if (fs.existsSync(c.ack)) throw new Error('Smoke acknowledgement already exists');
    fs.writeFileSync(`${c.control}/bootstrap-ready.tmp`, JSON.stringify(ack), { flag: 'wx', mode: 0o600 });
    lease();
    if (boundary.failed) throw new Error('Smoke startup revoked before acknowledgement');
    fs.renameSync(`${c.control}/bootstrap-ready.tmp`, c.ack);
  });
}
