/**
 * S-111 guard: an agent's play is the user's play. Tools and workflows start a
 * deck ONLY through runDeckPlay (ipc-handlers/deck.ts) — the Play buttons'
 * path: deck exclusivity + bus mutes (PlaybackRuleEngine.prepareForPlayback,
 * CLAUDE.md "always call prepareForPlayback() first"), the S-106 bus-FX
 * handoff, background renders stepping aside (S-115), the readiness and
 * loading gates. A direct engine.deckPlay / performanceDeckPlay skipped all of
 * that (deck_play did until S-111; render_to_performance, dsl_play and play_scene too — the last two via
 * transportPlay).
 */
import * as fs from 'fs';
import * as path from 'path';

const MAIN = path.join(__dirname, '..');

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') out.push(...sources(full));
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('no tool or workflow starts a deck directly (S-111)', () => {
  it.each(['tools', 'workflows'])('src/main/%s never calls engine.deckPlay / performanceDeckPlay / transportPlay', (dir) => {
    const offenders = sources(path.join(MAIN, dir)).filter((file) => /\.(deckPlay|performanceDeckPlay|transportPlay)\(/.test(fs.readFileSync(file, 'utf8')));
    expect(offenders.map((f) => path.relative(MAIN, f))).toEqual([]);
  });

  it('the one play path exists and runs prepareForPlayback', () => {
    const deck = fs.readFileSync(path.join(MAIN, 'ipc-handlers', 'deck.ts'), 'utf8');
    const start = deck.indexOf('export async function runDeckPlay(');
    expect(start).toBeGreaterThan(-1);
    const body = deck.slice(start, deck.indexOf('\n}\n', start));
    expect(body).toContain('ruleEngine.prepareForPlayback(');
    // S-390: the Play button's IPC opens a user intent (userIntentHandler) around the same one play path.
    expect(deck).toContain("ipcMain.handle('deck:play', userIntentHandler('deck:play', (_, req: DeckPlayRequest): Promise<DeckPlayReply> => runDeckPlay(req)));");
  });
});
