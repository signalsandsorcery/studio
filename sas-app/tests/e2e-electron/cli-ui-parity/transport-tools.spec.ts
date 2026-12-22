/**
 * Agent tools dsl_set_tempo, dsl_play and dsl_stop against the tempo display and the Play button.
 * The steps and assertions are the shared flow; this file is Desktop's adapter.
 */
import { test, expect } from './_harness';
import type { Page } from '@playwright/test';
import type { CliHttpHelper, ToolResult } from '../fixtures/http-helper';
import { exerciseAddSceneWhilePlaying, exerciseTransportTools, type TransportHost } from '../../flows/transport-tools';

const done = (reply: ToolResult): ToolResult => {
  expect(reply, reply.action).toMatchObject({ success: true });
  return reply;
};

const host = (cli: CliHttpHelper, page: Page): TransportHost => ({
  addTrack: async name => { done(await cli.execute('dsl_track_create', { name, role: 'lead' })); },
  setTempo: async bpm => {
    expect(done(await cli.execute('dsl_set_tempo', { bpm })).changes?.new_tempo).toBe(bpm);
    expect((await cli.execute('dsl_get_tempo_info')).changes?.bpm).toBe(bpm);
  },
  play: async () => { done(await cli.execute('dsl_play')); },
  stop: async () => { done(await cli.execute('dsl_stop')); },
  playing: () => page.evaluate(async () => (await window.electronAPI.deck.getState('loop-a')).data?.state?.isPlaying === true),
  // The agent's events reach the page by themselves.
  shows: async () => {},
});

test.describe('CLI ↔ UI parity · transport-controls', () => {
  test('an agent sets the tempo, plays and stops, and the display and the Play button follow', async ({ cli, page }) => {
    await exerciseTransportTools(page, host(cli, page));
  });

  test('Add Scene while an agent\u2019s Play runs lists the scene and leaves what is heard', async ({ cli, page }) => {
    await exerciseAddSceneWhilePlaying(page, host(cli, page));
  });
});
