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
  'projectBinding.beginFreezeOperation': 'It holds Play on Desktop while the engine bounces; a Web freeze makes no bounce.',
  'projectBinding.endFreezeOperation': 'It lets go of what beginFreezeOperation held.',
  'audioTrack.loadToEngine': 'The page plays from the project, so there is no second copy to load.',
  'namespaces.synthTrack.loadToEngine': 'The page plays from the project, so there is no second copy to load.',
  'namespaces.synthTrack.invalidateEngineMap': 'There is no engine map in a browser.',
  'namespaces.synthTrack.syncBulkTracks': 'The page plays from the project, so nothing is out of step.',
  'logging.tag': 'A browser writes no log file.',
  'window.minimize': 'The browser draws its own window buttons; the page shows none.',
  'window.maximize': 'The browser draws its own window buttons; the page shows none.',
  'window.close': 'The browser draws its own window buttons; the page shows none.',
  'engineState.refreshState': 'The page holds the state itself, and nothing on the page calls this.',
  'audio.getStoragePath': 'It answers an empty path: a browser has no folder.',
  'audioTexture.getStoragePath': 'It answers an empty path: a browser has no folder.',
  'mcp.start': 'The page has no local server to start.',
  'mcp.stop': 'The page has no local server to stop.',
  'samplePack.cancelDownload': 'Web refuses to start a pack download, so none is running.',
  removeAllListeners: 'Each Web listener is removed by the function its own subscription returned.',
  acknowledgeNewLayer: 'Replaced by the arrangement host, which refuses it by name.',
  renderStale: 'Replaced by the arrangement host, which refuses it by name.',
  getPeaks: 'Replaced by the arrangement host, which refuses it by name.',
  exportCancel: 'Replaced by the arrangement host, which refuses it by name.',
  getView: 'Replaced by the arrangement host, which keeps the real view.',
  clipboardGet: 'Replaced by the arrangement host, which keeps the real clipboard.',
  'namespaces.reconcile.scan': 'There is one copy of the tracks, so none is missing or left over.',
  'namespaces.uiCommands.postCatalogue': 'No local agent listens to a page.',
  'namespaces.uiCommands.reply': 'No local agent listens to a page.',
  'namespaces.dialog.showMessageBox': 'The page asks its own questions; no native box exists.',
};

/** Calls whose whole body is a fixed "success", or nothing at all. */
function fixedAnswers(name: string): string[] {
  const source = ts.createSourceFile(name, fs.readFileSync(path.join(SERVICES, name), 'utf8'), ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const isFixed = (body: ts.ConciseBody): boolean => {
    if (ts.isBlock(body)) return body.statements.length === 0;
    if (ts.isParenthesizedExpression(body)) return isFixed(body.expression);
    if (!ts.isObjectLiteralExpression(body)) return false;
    const fixed = (p: ts.ObjectLiteralElementLike): boolean =>
      ts.isShorthandPropertyAssignment(p) || (ts.isPropertyAssignment(p) && !/[(?]/.test(p.initializer.getText(source)));
    return body.properties.every(fixed)
      && body.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText(source) === 'success' && p.initializer.kind === ts.SyntaxKind.TrueKeyword);
  };
  const walk = (node: ts.Node, at: string[]): void => {
    const here = ts.isPropertyAssignment(node) ? [...at, node.name.getText(source)] : at;
    if (ts.isPropertyAssignment(node) && ts.isArrowFunction(node.initializer) && isFixed(node.initializer.body)) out.push(here.join('.'));
    ts.forEachChild(node, (child) => walk(child, here));
  };
  walk(source, []);
  return out;
}

describe('a Web call that always answers "success"', () => {
  const found = ['browserElectronApiShim.ts', 'browserShimFallbacks.ts'].flatMap(fixedAnswers);

  it('is found in the code, and says why doing nothing is right', () => {
    expect(found.length).toBeGreaterThan(10);
    expect([...new Set(found)].sort()).toEqual(Object.keys(NOTHING_TO_DO).sort());
  });

  it('is not what the arrangement host answers: those are refused by name', async () => {
    const { arrangement } = loadBrowserShim<{ arrangement: Record<string, () => Promise<{ success: boolean; error?: unknown }>> }>();
    for (const method of ['acknowledgeNewLayer', 'renderStale', 'getPeaks', 'exportCancel']) {
      const answer = await arrangement[method]();
      expect({ method, success: answer.success }).toEqual({ method, success: false });
      expect(JSON.stringify(answer)).toContain('only available in the desktop app');
    }
  });

  it('is not what measuring for Anchor Mix answers: the window shows the reason', async () => {
    const { projectBinding } = loadBrowserShim<{ projectBinding: { anchorMixPlan(p: object): Promise<{ success: boolean; error?: string }> } }>();
    expect(await projectBinding.anchorMixPlan({ targetPeakDb: -6 }))
      .toMatchObject({ success: false, error: 'Measuring the anchor track: not available in Web Studio. Use the desktop app.' });
  });
});
