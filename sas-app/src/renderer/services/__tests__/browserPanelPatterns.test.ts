import { browserHarmony, browserPattern, browserToolBody, browserToolPattern } from '../browserPanelPatterns';

const scene = {
  id: 'scene-1', updatedAt: 'fixture', bars: 2, timeSignature: '6/8',
  chords: ['C:min', 'F:maj'],
};

describe('browser generator contracts', () => {
  it('translates Arp thinking options without sending SDK-only fields to Gemini', () => {
    const request = {
      model: 'best', contents: [],
      generationConfig: { temperature: 0.9, maxOutputTokens: 4096, thinkingLevel: 'LOW' as const },
    };
    expect(browserToolBody(request)).toEqual({
      model: 'best', body: { contents: [], generationConfig: {
        temperature: 0.9, maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: 'LOW' },
      } },
    });
    expect(browserToolBody({model: 'best', contents: []}).body).toEqual({contents: []});
  });

  it('uses Electron chord spelling and quarter-note timing for the full meter', () => {
    expect(browserHarmony(scene).timing).toEqual([
      {symbol: 'Cm', startQn: 0, endQn: 3},
      {symbol: 'F', startQn: 3, endQn: 6},
    ]);
    const {notes, category} = browserPattern('instrument-generator', 'flute', scene);
    expect(category).toBe('flute');
    expect(notes[0].pitch).toBe(67);
    expect(notes[6].pitch).toBe(72);
    expect(notes.every(n => n.startBeat + n.durationBeats <= 6)).toBe(true);
  });

  it('does not turn melodic tracks into hats when a prompt contains "that"', () => {
    const synth = browserPattern('synth-generator', 'a lead that fits', scene);
    expect(synth.role).toBe('lead');
    expect(new Set(synth.notes.map(n => n.pitch)).size).toBeGreaterThan(1);
    expect(browserPattern('drum-generator', 'kick that swings', scene).role).toBe('kick');
  });

  it.each(['submit_arp', 'submit_ensemble', 'submit_pads'])('honours the requested SDK tool %s', name => {
    const tools = [{functionDeclarations:[{name, description: 'Submit 2 voices'}]}];
    const result = browserToolPattern({tools}, scene);
    expect(result.candidates[0].content.parts[0].functionCall.name).toBe(name);
  });

  it('regenerates distinct MIDI notes when pressing Create repeatedly with the same bass or synth prompt', () => {
    for (const prompt of ['techno bass', 'acid 303 bass', 'dark techno lead', 'warm lush pad', 'plucky arp']) {
      const takes = new Set<string>();
      for (let i = 0; i < 4; i++) {
        const res = browserPattern('synth-generator', `User request: "${prompt}"`, scene);
        expect(res.notes.length).toBeGreaterThan(2);
        takes.add(res.notes.map(n => `${n.pitch}@${n.startBeat}:${n.durationBeats}`).join(','));
      }
      expect(takes.size).toBe(4);
    }
  });
});
