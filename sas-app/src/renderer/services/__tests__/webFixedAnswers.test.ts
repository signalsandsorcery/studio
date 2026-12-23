/** A call that always answers "success" without doing anything makes a dead control look alive. Each one here says why it is right. */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { loadBrowserShim } from './loadBrowserShim';

const SERVICES = path.resolve(__dirname, '..');

/** Why "it worked" is the truth although nothing is done. */
const NOTHING_TO_DO: Readonly<Record<string, string>> = {
  addTrack: 'A Web track belongs to its scene, not to a deck, so it needs no adding.',
  'auth.clerkCancelLogin': 'No sign-in server runs in a browser, so there is none to stop.',
  'audioTrack.loadToEngine': 'The page plays from the project, so there is no second copy to load.',
  'namespaces.synthTrack.loadToEngine': 'The page plays from the project, so there is no second copy to load.',
  'namespaces.synthTrack.invalidateEngineMap': 'There is no engine map in a browser.',
  'namespaces.synthTrack.syncBulkTracks': 'The page plays from the project, so nothing is out of step.',
  ...Object.fromEntries(['wizardStarted', 'wizardCompleted', 'wizardStep', 'signupGateShown', 'signupBrowserAbandoned']
    .map((name) => [`namespaces.analytics.${name}`, 'Web Studio counts nobody\'s steps, so nothing is kept or sent.'])),
  'logging.tag': 'A browser writes no log file.',
  'window.minimize': 'The browser draws its own window buttons; the page shows none.',
  'window.maximize': 'The browser draws its own window buttons; the page shows none.',
  'window.close': 'The browser draws its own window buttons; the page shows none.',
  'engineState.refreshState': 'The page holds the state itself. EngineContext offers this to components, and none of them uses it.',
  'audio.getStoragePath': 'It answers an empty path: a browser has no folder.',
  'audioTexture.getStoragePath': 'It answers an empty path: a browser has no folder.',
  'mcp.start': 'The page has no local server to start.',
  'mcp.stop': 'The page has no local server to stop.',
  'setup.checkAudioTool': 'First-run setup asks: the page plays sound itself, so there is nothing to install.',
  'setup.checkPresets': 'First-run setup asks: the page brings its presets, so there is nothing to install.',
  'setup.checkSurgeXt': 'First-run setup asks: Web uses its own synth, so setup must not wait for Surge XT.',
  'samplePack.cancelDownload': 'Web refuses to start a pack download, so none is running.',
  removeAllListeners: 'Each Web listener is removed by the function its own subscription returned.',
  acknowledgeNewLayer: 'Replaced by the arrangement host, which refuses it by name.',
  renderStale: 'Replaced by the arrangement host, which refuses it by name.',
  getPeaks: 'Replaced by the arrangement host, which draws the lanes from its own render.',
  exportCancel: 'Replaced by the arrangement host, which refuses it by name.',
  getView: 'Replaced by the arrangement host, which keeps the real view.',
  clipboardGet: 'Replaced by the arrangement host, which keeps the real clipboard.',
  'namespaces.reconcile.scan': 'There is one copy of the tracks, so none is missing or left over.',
  'namespaces.uiCommands.postCatalogue': 'No local agent listens to a page.',
  'namespaces.uiCommands.reply': 'No local agent listens to a page.',
  'namespaces.dialog.showMessageBox': 'The page asks its own questions; no native box exists.',
};

/** Words that say "it worked" or "it is there". */
const YES = new Set(['success', 'ok', 'installed', 'loadable']);

/** Calls whose whole body is a fixed "it worked", or nothing at all, however they are written. */
function fixedAnswers(name: string, code = fs.readFileSync(path.join(SERVICES, name), 'utf8')): string[] {
  const source = ts.createSourceFile(name, code, ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const isFixed = (body: ts.Node | undefined): boolean => {
    if (!body) return false;
    if (ts.isBlock(body)) {
      if (body.statements.length === 0) return true;
      const [only] = body.statements;
      return body.statements.length === 1 && ts.isReturnStatement(only) && isFixed(only.expression);
    }
    if (ts.isParenthesizedExpression(body) || ts.isAsExpression(body) || ts.isSatisfiesExpression(body)) return isFixed(body.expression);
    if (!ts.isObjectLiteralExpression(body)) return false;
    const fixed = (p: ts.ObjectLiteralElementLike): boolean =>
      ts.isShorthandPropertyAssignment(p) || (ts.isPropertyAssignment(p) && !/[(?]/.test(p.initializer.getText(source)));
    return body.properties.every(fixed)
      && body.properties.some((p) => ts.isPropertyAssignment(p) && YES.has(p.name.getText(source)) && p.initializer.kind === ts.SyntaxKind.TrueKeyword);
  };
  const walk = (node: ts.Node, at: string[]): void => {
    const named = ts.isPropertyAssignment(node) || (ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent));
    const here = named ? [...at, (node as ts.PropertyAssignment | ts.MethodDeclaration).name.getText(source)] : at;
    const made = ts.isPropertyAssignment(node) ? node.initializer : node;
    if (named && (ts.isArrowFunction(made) || ts.isFunctionExpression(made) || ts.isMethodDeclaration(made)) && isFixed(made.body)) out.push(here.join('.'));
    ts.forEachChild(node, (child) => walk(child, here));
  };
  walk(source, []);
  return out;
}

describe('a Web call that always answers "success"', () => {
  const found = ['browserElectronApiShim.ts', 'browserShimFallbacks.ts'].flatMap((name) => fixedAnswers(name));

  it('is found in the code, and says why doing nothing is right', () => {
    expect(found.length).toBeGreaterThan(10);
    expect([...new Set(found)].sort()).toEqual(Object.keys(NOTHING_TO_DO).sort());
  });

  it('is found however it is written, and a call that does something is not', () => {
    const code = `const api = { a: { arrow: async () => ({ success: true }), block: () => { return { ok: true }; }, method() {},
      old: function () { return { installed: true, version: 'x' } as const; } }, works: async () => ({ success: save() }),
      no: () => ({ success: false }), two: () => { save(); return { success: true }; } }`;
    expect(fixedAnswers('example.ts', code)).toEqual(['a.arrow', 'a.block', 'a.method', 'a.old']);
  });

  it('is not what the arrangement host answers: those are refused by name', async () => {
    const { arrangement } = loadBrowserShim<{ arrangement: Record<string, () => Promise<{ success: boolean; error?: unknown }>> }>();
    for (const method of ['acknowledgeNewLayer', 'renderStale', 'exportCancel']) {
      const answer = await arrangement[method]();
      expect({ method, success: answer.success }).toEqual({ method, success: false });
      expect(JSON.stringify(answer)).toContain('only available in the desktop app');
    }
  });
});

/** Events that Web offers and never sends: a page that waits for one waits for ever. Each says why nothing is missed. */
const NEVER_SENT: Readonly<Record<string, string>> = {
  onDirtyChanged: 'Every change is saved as it is made, so no song has unsaved changes.',
  onAutoHealed: 'There is one copy of the tracks, so nothing is out of step and nothing is repaired.',
  onRequest: 'No local agent asks a page.',
  onCommand: 'The page has no native Edit menu.',
  onLateCallback: 'The sign-in ends in the page itself, not in a second program.',
  onProjectReset: 'A new song is told by "sas:project-switched", which the same listeners hear.',
  onSceneActivated: 'Which scene is active changes nothing about the open song.',
  onSceneQueueChanged: 'The page itself keeps which scene comes next.',
  onPresetsStatusChanged: 'The page brings its presets; nothing is unpacked after the start.',
  onInstallProgress: 'Nothing is installed in a browser.',
  onAudioDevicesChanged: 'The browser chooses the output.',
  onSystemDefaultDeviceChanged: 'The browser follows the system\'s output by itself.',
  onGraphReady: 'The page\'s engine is ready when it answers; no second program starts.',
  onPerformanceDeckStateChanged: 'No page listens to it.',
  onTrackStateChanged: 'A panel hears of its tracks from the plug-in host. This one tells of an engine beside the page.',
  onStateChanged: 'It tells a whole engine state, which only an engine beside the page holds.',
  onProjectLoadingState: 'A song opens in one step.',
  onError: 'A failed call answers with its error; no connection stays open that could fail by itself.',
  onStatusChange: 'The page runs no local server.',
  onProgress: 'Web refuses to start a pack download, so none makes progress.',
  onScanComplete: 'No folder is scanned.',
  onStructureValid: 'No folder is scanned.',
  onStructureViolation: 'No folder is scanned.',
  onShow: 'It brings the messages of the main process. The page shows its own.',
  onUpdateAvailable: 'A reload brings the newest page.',
  onMCPStatus: 'No page listens to it.',
  onMCPTracking: 'No page listens to it.',
};

it('an event that Web never sends says why', () => {
  const silent = ['browserElectronApiShim.ts', 'browserShimFallbacks.ts']
    .flatMap((name) => [...fs.readFileSync(path.join(SERVICES, name), 'utf8').matchAll(/\b(on[A-Z]\w*): \([^)]*\)(?:: \w+)? => noopUnsub\b/g)].map(([, event]) => event));
  expect([...new Set(silent)].sort()).toEqual(Object.keys(NEVER_SENT).sort());
});
