import { createPromptDrafts } from '../prompt-drafts';

describe('createPromptDrafts', () => {
  let saved: Record<string, string>;
  let finish: Array<(failed?: boolean) => void>;
  const save = jest.fn((sceneId: string, dbId: string, prompt: string) =>
    new Promise<void>((resolve, reject) => {
      finish.push((failed) => {
        if (failed) return reject(new Error('no disk'));
        saved[`${sceneId}/${dbId}`] = prompt;
        resolve();
      });
    }));

  beforeEach(() => { jest.useFakeTimers(); save.mockClear(); saved = {}; finish = []; });
  afterEach(() => jest.useRealTimers());

  const settle = async (failed = false): Promise<void> => {
    finish.shift()!(failed);
    await Promise.resolve(); await Promise.resolve();
  };

  it('keeps the typed words through a load that started before them, and one that started before their save', async () => {
    const drafts = createPromptDrafts(save);
    const early = drafts.beginLoad();
    drafts.type('s1', 'a', 'warm pad');
    expect(early('a', '')).toBe('warm pad');
    const between = drafts.beginLoad();
    jest.advanceTimersByTime(500);
    expect(between('a', '')).toBe('warm pad');
    await settle();
    // This load read the store before the save was done.
    expect(between('a', '')).toBe('warm pad');
  });

  it('notes the words with every key, and saves them once, half a second after the last, with or without a host that notes', async () => {
    const notes: string[] = [];
    const note = jest.fn((_scene: string, _track: string, prompt: string) => { notes.push(prompt); return () => { notes.splice(notes.indexOf(prompt), 1); }; });
    for (const [drafts, waiting] of [[createPromptDrafts(save, undefined, note), ['warm']], [createPromptDrafts(save), []]] as const) {
      save.mockClear();
      for (const words of ['w', 'wa', 'war', 'warm']) { drafts.type('s1', 'a', words); jest.advanceTimersByTime(100); }
      jest.advanceTimersByTime(399);
      expect(save).not.toHaveBeenCalled();
      expect(notes).toEqual(waiting);
      jest.advanceTimersByTime(1);
      expect(save.mock.calls).toEqual([['s1', 'a', 'warm']]);
      await settle();
      await Promise.resolve();
      expect(notes).toEqual([]);
    }
    expect(note).toHaveBeenCalledTimes(4);
  });

  it('shows what the store says to a load that starts after the save, for instance an agent\'s newer prompt', async () => {
    const drafts = createPromptDrafts(save);
    drafts.type('s1', 'a', 'warm pad');
    jest.advanceTimersByTime(500);
    await settle();
    expect(drafts.beginLoad()('a', 'dark pad')).toBe('dark pad');
  });

  it('lets unsaved words win over an agent\'s prompt, and saves them', async () => {
    const drafts = createPromptDrafts(save);
    drafts.type('s1', 'a', 'warm pad');
    expect(drafts.beginLoad()('a', 'dark pad')).toBe('warm pad');
    jest.advanceTimersByTime(500);
    await settle();
    expect(saved).toEqual({ 's1/a': 'warm pad' });
  });

  it('saves once, 500 ms after the last key', () => {
    const drafts = createPromptDrafts(save);
    drafts.type('s1', 'a', 'w');
    jest.advanceTimersByTime(499);
    drafts.type('s1', 'a', 'wa');
    jest.advanceTimersByTime(499);
    expect(save).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(save.mock.calls).toEqual([['s1', 'a', 'wa']]);
  });

  it('saves the waiting words of their own scene and track at a flush, once', () => {
    const drafts = createPromptDrafts(save);
    drafts.type('s1', 'a', 'warm pad');
    drafts.type('s1', 'b', 'bass');
    drafts.flush();
    jest.advanceTimersByTime(1000);
    expect(save.mock.calls).toEqual([['s1', 'a', 'warm pad'], ['s1', 'b', 'bass']]);
    expect(drafts.beginLoad()('c', '')).toBe('');
  });

  it('keeps the words on the screen when the save fails', async () => {
    const drafts = createPromptDrafts(save);
    drafts.type('s1', 'a', 'warm pad');
    jest.advanceTimersByTime(500);
    await settle(true);
    expect(drafts.beginLoad()('a', '')).toBe('warm pad');
  });

  it('does not let an old save finish newer words', async () => {
    const drafts = createPromptDrafts(save);
    drafts.type('s1', 'a', 'warm');
    jest.advanceTimersByTime(500);
    drafts.type('s1', 'a', 'warm pad');
    await settle();
    expect(drafts.beginLoad()('a', 'warm')).toBe('warm pad');
  });

  it('saves nothing for a deleted track', () => {
    const drafts = createPromptDrafts(save);
    drafts.type('s1', 'a', 'warm pad');
    drafts.forget('a');
    jest.advanceTimersByTime(500);
    expect(save).not.toHaveBeenCalled();
    expect(drafts.beginLoad()('a', '')).toBe('');
  });
});
