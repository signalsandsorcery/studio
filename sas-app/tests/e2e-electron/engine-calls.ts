import type { ElectronApplication, Page } from '@playwright/test';
import { engine } from './engine-call';

/** The last calls the app made to its engine, with the answers, for a test whose red has to explain itself. */

type Kept = { at: number; what: string }[];
/** Read again and again, or told: not what changed the sound. */
const READS = /"(method|event)":"(masterMonitor\.getLevels|deck\.getPhase|transport\.getStateLive|engine\.getPerformanceMetrics|system\.ping|event\.[a-zA-Z]*(Levels|Level|Position)[a-zA-Z]*)"/;

export const keepCalls = (app: ElectronApplication): Promise<void> => app.evaluate((_, reads) => {
  const { Socket } = process.getBuiltinModule('net');
  const kept: Kept = (globalThis as unknown as { engineCalls: Kept }).engineCalls = [];
  const skip = new RegExp(reads), quiet = new Set<string>();
  const keep = (sign: string, line: string) => {
    const id = /"id":(\d+)/.exec(line)?.[1] ?? '';
    if (skip.test(line)) { if (sign === '>') quiet.add(id); return; }
    if (sign === '<' && quiet.delete(id)) return;
    // Of a whole project: which scene the deck holds, and whether sounds are still being read.
    const state = sign === '<' && line.length > 220 ? (line.match(/"(activeSceneId|samplesPending|adopted|published)":[^,}]+/g) ?? []).join(' ') : '';
    kept.push({ at: Date.now(), what: `${sign} ${line.slice(0, 220)}${state && ` ... ${state}`}` });
    if (kept.length > 200) kept.shift();
  };
  const { write, emit } = Socket.prototype;
  Socket.prototype.write = function (this: InstanceType<typeof Socket>, ...args: unknown[]) {
    if (typeof args[0] === 'string' && args[0].includes('"jsonrpc"')) args[0].split('\n').filter(Boolean).forEach(line => keep('>', line));
    return (write as (...a: unknown[]) => boolean).apply(this, args);
  } as typeof write;
  Socket.prototype.emit = function (this: InstanceType<typeof Socket>, ...args: unknown[]) {
    if (args[0] === 'data' && String(args[1]).startsWith('{"')) String(args[1]).split('\n').filter(line => line.startsWith('{')).forEach(line => keep('<', line));
    return (emit as (...a: unknown[]) => boolean).apply(this, args);
  } as typeof emit;
}, READS.source);

/** Whether the engine has the newest schedule and its sounds, and where each clock is. Ask it soon after Play too: later it has moved on. */
export async function clocks(): Promise<string> {
  const find = (value: unknown): Record<string, unknown> | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    if ('samplesPending' in value && 'clocks' in value) return value as Record<string, unknown>;
    for (const inner of Object.values(value)) { const found = find(inner); if (found) return found; }
    return undefined;
  };
  const { samplesPending, published, adopted, running, playing, clocks: at, frame, nodes, files, deviceRunning, switchJoin } = find(await engine('project.snapshot')) ?? {};
  return JSON.stringify({ samplesPending, published, adopted, running, playing, clocks: at, frame, nodes, files, deviceRunning, switchJoin });
}

/** What to say when nothing is heard: the deck's place, what the engine holds, and the calls that led here. */
export async function whySilent(app: ElectronApplication, page: Page): Promise<string> {
  const deck = await page.evaluate(async () => {
    const { deck } = (window as unknown as { electronAPI: { deck: { getPhase(id: string): Promise<unknown>; getState?(id: string): Promise<unknown> } } }).electronAPI;
    return { phase: await deck.getPhase('loop-a'), state: await deck.getState?.('loop-a') };
  });
  const kept = await app.evaluate(() => (globalThis as unknown as { engineCalls: Kept }).engineCalls.slice(-60));
  const end = kept.at(-1)?.at ?? 0;
  return [`deck: ${JSON.stringify(deck)}`, `engine: ${await clocks()}`, ...kept.map(({ at, what }) => `${at - end} ms ${what}`)].join('\n');
}
