/**
 * What the code under test says while it runs. Jest prints every line with its stack: that made 200 MB of a whole run.
 * Here each warning and each error is said once per suite, with its first lines;
 * what is only told (log, info, debug) is said with JEST_SAY=1. A test that listens to the console still hears it all,
 * and --silent stays silent.
 */
const { format } = require('util');

const LINES = 6;
if (console.constructor.name !== 'NullConsole') {
  const suite = expect.getState().testPath.split(/[\\/]/).pop();
  const said = new Map();
  const say = (kind) => (...args) => {
    const text = format(...args);
    const lines = text.split('\n').filter((line) => line.trim());
    const key = `${kind} ${lines.slice(0, 2).join(' ')}`;
    const times = said.get(key) ?? 0;
    said.set(key, times + 1);
    if (times === 0) process.stderr.write(`console.${kind} in ${suite}: ${lines.slice(0, LINES).join('\n  ')}${lines.length > LINES ? `\n  … ${lines.length - LINES} more lines` : ''}\n`);
  };
  for (const kind of ['warn', 'error']) console[kind] = say(kind);
  for (const kind of ['log', 'info', 'debug']) console[kind] = process.env.JEST_SAY ? say(kind) : () => undefined;
  afterAll(() => {
    const again = [...said.values()].reduce((sum, times) => sum + times - 1, 0);
    if (again) process.stderr.write(`console in ${suite}: ${again} more that said the same\n`);
  });
}
