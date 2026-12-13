/**
 * audio-routing — PI's reach for audio device / routing tools.
 *
 * audio_* actions are project-scope on the registry side. From PI's default
 * scene-scope surface they're either invisible or reached via `tool_search`.
 * This spec measures the friction of audio asks on the chat surface — high
 * friction here is the signal for promoting key audio_* tools into the
 * scene scope (or auto-surfacing them when the user's ask mentions
 * "device", "output", "channels" etc.).
 */
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
});

test('agent lists audio output devices', async ({ pi }) => {
  const result = await pi.run({ message: 'List every audio output device the engine can use.' });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(audio_list_devices|tool_search)' });
});

test('agent reads which output channels the app plays on', async ({ pi }) => {
  const result = await pi.run({
    message: 'Which output channels of the audio device is the app playing on right now?',
  });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({
    matches: '(audio_get_routing_config|tool_search)',
  });
  void result;
});

test('agent inspects the audio routing config', async ({ pi }) => {
  const result = await pi.run({
    message: 'Show me the full audio routing configuration (output device + output channel pair).',
  });

  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(audio_get_routing_config|tool_search)' });
  void result;
});
