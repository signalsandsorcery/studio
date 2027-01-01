/** @jest-environment node */
import { expect, it } from '@jest/globals';
import { startupFailureWords } from '../startup-failure-words';

it('an engine that did not start is named, with what to do and where the log is', () => {
  const words = startupFailureWords(true, '/logs');
  expect(words).toContain('its audio engine did not start');
  expect(words).toContain('virus scanner');
  expect(words).toContain('Your projects stay where they are');
  expect(words.endsWith('/logs')).toBe(true);
});

it('any other failure does not blame the engine or a virus scanner', () => {
  expect(startupFailureWords(false, '/logs')).not.toMatch(/engine|virus/);
});
