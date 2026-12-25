import { cutText, jsonToSend, wholeText } from '../cut-text';

/** A server that reads strictly refuses a text with half of a character; encodeURIComponent throws on one. */
const sendable = (text: string): string => encodeURIComponent(text);

describe('a text that is cut keeps whole characters', () => {
  it('an emoji on the limit goes as a whole, and one just before it stays', () => {
    expect(cutText('abc🥁d', 4)).toBe('abc');
    expect(cutText('abc🥁d', 5)).toBe('abc🥁');
    expect(cutText('🥁', 1)).toBe('');
  });

  it('a name of any length cut anywhere can be sent', () => {
    const name = '🥁a🎹🎹é'.repeat(5);
    for (let max = 0; max <= name.length + 1; max++) {
      const cut = cutText(name, max);
      expect(() => sendable(cut)).not.toThrow();
      expect(name.startsWith(cut)).toBe(true);
      expect(cut.length).toBeGreaterThanOrEqual(Math.min(max, name.length) - 1);
    }
  });

  it('nothing else changes: shorter texts, plain ones, and halves that were there before', () => {
    expect(cutText('Drums', 120)).toBe('Drums');
    expect(cutText('Drums', 3)).toBe('Dru');
    expect(cutText('a\uD83Db', 2)).toBe('a\uD83D');
  });
});

describe('what an older project holds is mended on the way out', () => {
  it('halves go, whole characters stay', () => {
    expect(wholeText('Drums \uD83E')).toBe('Drums ');
    expect(wholeText('\uDD41 and 🥁')).toBe(' and 🥁');
  });

  it('in every text of what is sent, however deep, and nothing else is touched', () => {
    const body = { title: 'Night \uD83C', scenes: [{ name: 'A🎹', stems: [{ name: 'Kick\uD83E', volume: 0.5 }] }], none: null, on: true };
    expect(JSON.parse(jsonToSend(body))).toEqual({ title: 'Night ', scenes: [{ name: 'A🎹', stems: [{ name: 'Kick', volume: 0.5 }] }], none: null, on: true });
  });
});
