/**
 * What main answers has the shape the page was promised. The page's calls and main's handlers meet only by the name of
 * a channel, so the compiler alone never compares the two: an export's report once had another shape on each side, and
 * the page broke when it showed it. This asks the compiler, call by call.
 *
 * A difference that cannot hurt stands in KNOWN with what it is. Take a call out when it is mended; add none.
 */
import path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(__dirname, '../..');

/** The answer of the left call does not fit the page's type, and why that is harmless. */
const KNOWN: Readonly<Record<string, string>> = {
  'projectBinding.getCurrentProject': 'main builds the project from the document as a plain record',
  'scene.setTimeSignature': 'main names more reasons than the page knows; it shows the error text',
  'audioRouting.probeMicLatency': 'a refusal has no samples; the page reads its error first',
  'pluginHost.subscribe': 'the preload answers with its own function to end it',
  // The engine client may answer "done" without data, by its type; the engine never does for these.
  'audioDevice.list': 'by type maybe nothing', 'audioDevice.listInputs': 'by type maybe nothing',
  'audioDevice.getCurrentInput': 'by type maybe nothing', 'audioDevice.setInput': 'by type maybe nothing',
  'audioDevice.getRecordingLatencyOffset': 'by type maybe nothing', 'audioDevice.setRecordingLatencyOffset': 'by type maybe nothing',
  'audioDevice.setInputGain': 'by type maybe nothing', 'audioDevice.getInputGain': 'by type maybe nothing',
  'audioDevice.clearInputClipIndicator': 'by type maybe nothing', 'audioDevice.startInputMonitoring': 'by type maybe nothing',
  'audioDevice.stopInputMonitoring': 'by type maybe nothing',
  'clipLauncher.isEnabled': 'by type maybe nothing', 'clipLauncher.getQuantisation': 'by type maybe nothing',
};

/** One side says any or unknown, so nothing is compared: what is read from these must be looked at where it is read. */
const UNTYPED: readonly string[] = [
  'tools.execute', 'mcp.execute', 'pluginHost.invoke', 'store.get', 'mcp.updateApiKey', 'mcp.getToolMismatches',
  'mcp.getToolValidationReport', 'mcp.exportToolMappings', 'gateway.geminiChatCompletion', 'gateway.getUser', 'gateway.getUsage',
  'uiCommands.postCatalogue', 'uiCommands.reply', 'system.getTransportState', 'connection.status', 'projectBinding.createScene',
  'binding.getState', 'binding.launchProject', 'binding.listProjects', 'binding.openProject', 'binding.removeProject',
];

interface Compared { fits: string[]; differs: string[]; untyped: string[] }

function program(): ts.Program {
  const config = ts.getParsedCommandLineOfConfigFile(path.join(ROOT, 'tsconfig.json'), { noEmit: true }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
  });
  return ts.createProgram(config!.fileNames.filter((name) => !name.includes('__tests__')), config!.options);
}


function compareAnswers(from: ts.Program): Compared {
  const checker = from.getTypeChecker();
  const visit = (node: ts.Node, see: (n: ts.Node) => void): void => { see(node); ts.forEachChild(node, (n) => visit(n, see)); };
  const awaited = (t: ts.Type): ts.Type => checker.getAwaitedType(t) ?? t;
  const channelOf = (n: ts.Expression): string | null => {
    const t = checker.getTypeAtLocation(n);
    return t.isStringLiteral() && /[:-]/.test(t.value) ? t.value : null;
  };
  const loose = (t: ts.Type): boolean => (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;

  const answers = new Map<string, ts.Type>();
  for (const file of from.getSourceFiles()) {
    if (file.isDeclarationFile || !file.fileName.includes('/src/main/')) continue;
    visit(file, (n) => {
      if (!ts.isCallExpression(n) || n.arguments.length < 2 || !/\.handle$/.test(n.expression.getText(file))) return;
      const channel = channelOf(n.arguments[0]!);
      const answer = checker.getTypeAtLocation(n.arguments[n.arguments.length - 1]!).getCallSignatures()[0];
      if (channel && answer) answers.set(channel, awaited(answer.getReturnType()));
    });
  }

  const preload = from.getSourceFiles().find((file) => file.fileName.endsWith('/src/preload/index.ts'))!;
  const channels = new Map<string, string>();
  const bare = (n: ts.Expression): ts.Expression =>
    ts.isAsExpression(n) || ts.isParenthesizedExpression(n) || ts.isSatisfiesExpression(n) ? bare(n.expression) : n;
  const read = (object: ts.ObjectLiteralExpression, above: readonly string[]): void => {
    for (const property of object.properties) {
      if (!property.name) continue;
      const at = [...above, property.name.getText(preload).replace(/['"]/g, '')];
      const value = ts.isPropertyAssignment(property) ? bare(property.initializer) : property;
      if (ts.isObjectLiteralExpression(value)) { read(value, at); continue; }
      visit(value, (n) => {
        if (!channels.has(at.join('.')) && ts.isCallExpression(n) && n.expression.getText(preload) === 'ipcRenderer.invoke') {
          const channel = channelOf(n.arguments[0]!);
          if (channel) channels.set(at.join('.'), channel);
        }
      });
    }
  };
  let api: ts.Type | undefined;
  visit(preload, (n) => {
    if ((ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) && n.name.text === 'ElectronAPI') api = checker.getTypeAtLocation(n);
    if (!ts.isCallExpression(n) || !n.expression.getText(preload).endsWith('exposeInMainWorld')) return;
    let object = bare(n.arguments[1]!);
    if (ts.isIdentifier(object)) {
      const made = checker.getSymbolAtLocation(object)?.valueDeclaration;
      if (made && ts.isVariableDeclaration(made) && made.initializer) object = bare(made.initializer);
    }
    if (ts.isObjectLiteralExpression(object)) read(object, []);
  });

  const out: Compared = { fits: [], differs: [], untyped: [] };
  for (const [call, channel] of channels) {
    let promised: ts.Type | null = api ?? null;
    for (const part of call.split('.')) {
      const member: ts.Symbol | undefined = promised?.getProperty(part);
      promised = member ? checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(member, preload)) : null;
    }
    const signature = promised?.getCallSignatures()[0], answer = answers.get(channel);
    if (!signature || !answer) continue;
    const page = awaited(signature.getReturnType());
    if (page.flags & ts.TypeFlags.Void) continue;
    (loose(page) || loose(answer) ? out.untyped : checker.isTypeAssignableTo(answer, page) ? out.fits : out.differs).push(call);
  }
  return out;
}

describe('main answers the page in the shape it was promised', () => {
  let seen: Compared;
  beforeAll(() => { seen = compareAnswers(program()); }, 120_000);

  it('compares nearly every call', () => expect(seen.fits.length).toBeGreaterThanOrEqual(205));

  it('has no other difference than the known ones, and lists none that is mended', () => {
    expect([...seen.differs].sort()).toEqual(Object.keys(KNOWN).sort());
  });

  it('leaves no other call untyped than those listed', () => {
    expect([...seen.untyped].sort()).toEqual([...UNTYPED].sort());
  });
});
