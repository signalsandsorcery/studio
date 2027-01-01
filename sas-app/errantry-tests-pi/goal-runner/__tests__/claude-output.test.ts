/** @jest-environment node */
import * as os from 'os';

import { parseClaudeStream, withUserName } from '../drivers/claude-code';
import { claudeStream as stream } from './helpers';

describe('what claude prints', () => {
  it('counts the answers in the stream, whatever num_turns says, and reads the result line', () => {
    const out = stream(3, { num_turns: 7, total_cost_usd: 0.42, result: 'done\nSAS-VERDICT: partial' });
    expect(parseClaudeStream(out)).toEqual({ turns: 3, result: { costUsd: 0.42, text: 'done\nSAS-VERDICT: partial', isError: false } });
    expect(parseClaudeStream(`${stream(2)}{"type":"assis`)).toEqual({ turns: 2, result: null }); // stopped
    expect(parseClaudeStream('not json')).toEqual({ turns: 0, result: null });
  });

  it('says why a run ended in an error, also when there is no text', () => {
    expect(parseClaudeStream(stream(1, { is_error: true, result: 'Credit balance is too low' })).result?.text).toBe('Credit balance is too low');
    expect(parseClaudeStream(stream(1, { is_error: true, subtype: 'error_max_budget_usd', errors: ['over $3'] })).result?.text).toBe('error_max_budget_usd: over $3');
  });

  it('gives the child a user name', () => {
    expect(withUserName({})).toEqual({ USER: os.userInfo().username, LOGNAME: os.userInfo().username });
    expect(withUserName({ USER: 'ann', PATH: '/bin' })).toEqual({ USER: 'ann', LOGNAME: 'ann', PATH: '/bin' });
  });
});
