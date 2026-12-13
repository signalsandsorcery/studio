/**
 * @jest-environment jsdom
 */
/**
 * #591: the browser fallback store (no Electron) keeps its values under the `sas-` prefix. A value stored under the
 * app's first name (`reaper-chat-`) is read once and moved, so nothing a user kept is lost; delete clears both.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { electronAPI } from '../electronApi';

describe('the browser fallback store', () => {
  beforeEach(() => localStorage.clear());

  it('writes and reads under the sas- prefix', async () => {
    await electronAPI.store.set('theme', { dark: true });
    expect(localStorage.getItem('sas-theme')).toBe('{"dark":true}');
    expect(await electronAPI.store.get('theme')).toEqual({ dark: true });
  });

  it('reads a value kept under the old prefix once and moves it', async () => {
    localStorage.setItem('reaper-chat-theme', '{"dark":false}');
    expect(await electronAPI.store.get('theme')).toEqual({ dark: false });
    expect(localStorage.getItem('reaper-chat-theme')).toBeNull();
    expect(localStorage.getItem('sas-theme')).toBe('{"dark":false}');
  });

  it('the new value wins over an old one, and delete clears both', async () => {
    localStorage.setItem('reaper-chat-k', '1');
    localStorage.setItem('sas-k', '2');
    expect(await electronAPI.store.get('k')).toBe(2);
    await electronAPI.store.delete('k');
    expect(localStorage.getItem('sas-k')).toBeNull();
    expect(localStorage.getItem('reaper-chat-k')).toBeNull();
  });
});
