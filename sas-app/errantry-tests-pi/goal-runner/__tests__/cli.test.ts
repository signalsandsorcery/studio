/**
 * @jest-environment node
 *
 * S-393: the goal-runner command line. --help names the env flag; real-token drivers refuse (exit 4) before any
 * door is opened; --validate / --list read the shipped goals; a fake-door replay of every goal exits 0.
 */
import { exitCodeFor, HELP, main, parseArgs, UsageError } from '../cli';
import { REAL_TOKENS_ENV } from '../drivers/guard';
import type { GoalReport } from '../report';

const { itWith } = jest.requireActual<{ itWith: (files: string[], name: string, run: () => Promise<void>) => void }>('../../../src/test/jest/left-out');

function capture(): { out: (line: string) => void; lines: string[] } {
  const lines: string[] = [];
  return { out: (line: string): void => void lines.push(line), lines };
}

describe('parseArgs', () => {
  it('defaults to the replay driver over HTTP, mounting each goal', () => {
    const o = parseArgs([]);
    expect(o).toMatchObject({ driver: 'replay', door: 'http', mount: true, restore: false, settleMs: 300, goals: [] });
  });

  it('reads flags and goal names', () => {
    const o = parseArgs(['--driver', 'claude-code', '--no-mount', '--restore', '--out', 'none', '--tag', 'headline', '--settle-ms', '50', 'breakbeat-16-c-minor']);
    expect(o).toMatchObject({ driver: 'claude-code', mount: false, restore: true, out: null, tag: 'headline', settleMs: 50, goals: ['breakbeat-16-c-minor'] });
  });

  it.each([
    [['--driver', 'gpt']],
    [['--door', 'grpc']],
    [['--wat']],
    [['--api']],
    [['--door', 'fake', '--driver', 'claude-code']],
    [['--trace', 'x.json']],
    [['--settle-ms', '-1']],
  ])('rejects %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });
});

describe('main', () => {
  it('--help says the real-token drivers refuse without the env flag', async () => {
    const c = capture();
    expect(await main(['--help'], {}, c.out)).toBe(0);
    expect(c.lines.join('\n')).toBe(HELP);
    expect(HELP).toContain(`REFUSE to start unless ${REAL_TOKENS_ENV}=1`);
    expect(HELP).toContain('LLM-LESS');
  });

  it.each(['claude-code', 'agent-sdk'])('--driver %s without the flag refuses (exit 4) and opens no door', async (driver) => {
    const c = capture();
    const code = await main(['--driver', driver, '--api', 'http://127.0.0.1:1', '--no-mount', '--out', 'none', 'breakbeat-16-c-minor'], {}, c.out);
    expect(code).toBe(4);
    expect(c.lines.join('\n')).toMatch(/refused: the .* driver spends real LLM tokens/);
  });

  it('--validate and --list read the shipped goals', async () => {
    const v = capture();
    expect(await main(['--validate'], {}, v.out)).toBe(0);
    expect(v.lines).toEqual(['goals and traces are valid']);
    const l = capture();
    expect(await main(['--list', '--tag', 'headline'], {}, l.out)).toBe(0);
    expect(l.lines).toEqual(['breakbeat-16-c-minor\t[headline, m0, bars, key, role_present, no_silence]\t"a 16 bar break beat in C minor"']);
  });

  itWith(['errantry-tests-pi/goal-runner/fake-door.ts'], '--door fake replays every goal with no app (exit 0)', async () => {
    const c = capture();
    const code = await main(['--door', 'fake', '--out', 'none', '--settle-ms', '0'], {}, c.out);
    expect(code).toBe(0);
    expect(c.lines.filter((l) => /\tachieved\tvalid$/.test(l))).toHaveLength(5);
  });

  it('a usage error or an unknown goal exits 3', async () => {
    expect(await main(['--driver'], {}, capture().out)).toBe(3);
    expect(await main(['no-such-goal'], {}, capture().out)).toBe(3);
  });
});

describe('exitCodeFor', () => {
  const r = (score: GoalReport['score'], valid: boolean, status: GoalReport['driver']['status'] = 'completed'): GoalReport =>
    ({ score, validity: { valid, reasons: [] }, driver: { status } }) as unknown as GoalReport;
  it('orders refusal > invalid > not achieved > all achieved', () => {
    expect(exitCodeFor([r('achieved', true)])).toBe(0);
    expect(exitCodeFor([r('achieved', true), r('partial', true)])).toBe(1);
    expect(exitCodeFor([r('partial', true), r('failed', false)])).toBe(2);
    expect(exitCodeFor([r('failed', false, 'refused'), r('failed', false)])).toBe(4);
  });
});
