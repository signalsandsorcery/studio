/** Publish… in the Arranger on Desktop: what arrives at the music site, the list, Take down, and a window that is loaded again. Both services are this test's own. */
import type { ElectronApplication, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { serializePublishedSceneGlyphRecipe, type CompiledLabGlyph, type PublishedSceneGlyphRecipe } from '../../src/shared/glyphs/glyph-compiler';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, settled, tool } from './tones';

const BAR = 96_000; // frames at 120 BPM
interface Site { songs: Record<string, { bytes: string; title: string | null; visibility: string | null; glyphs: string | null }>; posts: number; hold: boolean }

/** Stands for the account's service and the music site: `hold` lets it take a song without an answer. */
const services = (app: ElectronApplication): Promise<void> => app.evaluate((_, bar) => {
  const real = globalThis.fetch;
  const site: Site = (globalThis as unknown as { site: Site }).site = { songs: {}, posts: 0, hold: false };
  process.env.CLERK_AUTH_TOKEN = `x.${Buffer.from('{"sub":"ann"}').toString('base64url')}.y`;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === '127.0.0.1') return real(input, init);
    if (url.pathname === '/v1/me') return Response.json({ email: 'ben of the band' });
    if (url.pathname.endsWith('/lyria/transitions')) {
      const words = Buffer.from(init!.body as Uint8Array).toString('latin1'), end = words.lastIndexOf('\r\n--');
      const { gapFrames: [from, to] } = JSON.parse(words.slice(words.lastIndexOf('\r\n\r\n', end) + 4, end)) as { gapFrames: [number, number] };
      const frames = to - from + 2 * bar, wav = Buffer.alloc(44 + frames * 4);
      wav.write('RIFF', 0); wav.writeUInt32LE(36 + frames * 4, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22);
      wav.writeUInt32LE(48_000, 24); wav.writeUInt32LE(192_000, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 4, 40);
      for (let i = 0; i < frames * 2; i++) wav.writeInt16LE(Math.round(3000 * Math.sin((2 * Math.PI * 900 * (i >> 1)) / 48_000)), 44 + i * 2);
      return Response.json({ audio_content: wav.toString('base64'), clip_frames: [from - bar, to + bar], model: 'stand-in', prompt_used: 'one', result_sha256: 'a'.repeat(64), audio_usage_info: { daily_transitions_used: 1, daily_transition_limit: 30 } });
    }
    if (!url.pathname.startsWith('/v1/songs')) return new Response('{}', { status: 404 });
    if (init!.method === 'POST') {
      site.posts += 1;
      if (site.hold) return new Promise<Response>((__, refuse) => { init!.signal!.addEventListener('abort', () => refuse(init!.signal!.reason)); });
      const bytes = Buffer.from(init!.body as Uint8Array), headers = new Headers(init!.headers);
      const id = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
      const known = id in site.songs;
      site.songs[id] ??= { bytes: bytes.toString('base64'), title: headers.get('X-Song-Title'), visibility: headers.get('X-Song-Visibility'), glyphs: headers.get('X-Song-Glyphs') };
      return Response.json({ id, pageUrl: `https://music.test/s/${id}` }, { status: known ? 200 : 201 });
    }
    const id = url.pathname.split('/').pop()!;
    if (!(id in site.songs)) return Response.json({}, { status: 404 });
    if (init!.method === 'DELETE') delete site.songs[id];
    return Response.json({});
  }) as typeof fetch;
}, BAR);
const site = (app: ElectronApplication): Promise<Site> => app.evaluate(() => (globalThis as unknown as { site: Site }).site);
const hold = (app: ElectronApplication, on: boolean): Promise<void> => app.evaluate((_, on) => { (globalThis as unknown as { site: Site }).site.hold = on; }, on);
const signInAs = (app: ElectronApplication, sub: string): Promise<void> => app.evaluate((_, sub) => { process.env.CLERK_AUTH_TOKEN = `x.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.y`; }, sub);

/** The Glyphs that a song was sent with are those of its scenes' cards, and none is empty. */
async function expectGlyphs(page: Page, header: string | null, names: string[]): Promise<void> {
  const sent = JSON.parse(decodeURIComponent(header ?? '[]')) as PublishedSceneGlyphRecipe[];
  const shown = await page.evaluate(() => (window as unknown as { electronAPI: { scene: { getGlyphs(): Promise<Record<string, CompiledLabGlyph>> } } }).electronAPI.scene.getGlyphs());
  expect(sent.map(({ name }) => name)).toEqual(names);
  for (const one of sent) {
    expect(one.tracks.length, `${one.name} has its layer`).toBeGreaterThan(0);
    expect(one).toEqual(serializePublishedSceneGlyphRecipe(shown[one.id]!));
  }
}

async function publish(page: Page, title: string): Promise<void> {
  await page.getByTestId('arrangement-publish').click();
  await page.getByTestId('publish-title').fill(title);
  await page.getByTestId('publish-start').click();
}

test.describe('Publishing the arrangement, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('song-publish: the song arrives whole with its transition, keeps its link, belongs to its account, and is taken down', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    await services(electronApp);
    await settled(page, 'generate_transition_options', { from: 'A', to: 'B' });

    await page.getByTestId('arrangement-publish').click();
    await expect(page.getByTestId('publish-transitions')).toContainText('One transition goes with the song.');
    await expect(page.getByTestId('publish-link-only')).toBeChecked();
    await page.getByTestId('publish-title').fill('Night Drive');
    await page.getByTestId('publish-start').click();
    await expect(page.getByTestId('publish-link')).toHaveValue(/^https:\/\/music\.test\/s\/[0-9a-f]{16}$/, { timeout: 90_000 });
    await expect(page.getByTestId('publish-state')).toHaveText('It plays now.');

    const [[id, sent], ...more] = Object.entries((await site(electronApp)).songs);
    expect([more, sent!.title, sent!.visibility]).toEqual([[], 'Night Drive', 'unlisted']);
    await expectGlyphs(page, sent!.glyphs, ['A', 'B']);
    const bytes = Buffer.from(sent!.bytes, 'base64');
    const song = readSong(bytes);
    expect(spoiled(song)).toEqual([]);
    // A scene that the arrangement plays twice has a number the second time.
    expect([...new Set(Object.values(song.manifest.song.scenes).map(({ displayName }) => displayName.replace(/ \(\d\)$/, '')))].sort()).toEqual(['A', 'B']);
    expect(Object.entries(song.manifest.assets).filter(([key, { frames }]) => /^scene-\d+-to-scene-\d+$/.test(key) && frames >= BAR)).toHaveLength(1);
    const { sasplay } = await settled(page, 'arrangement_export', { path: info.outputDir, name: 'Night Drive', outputs: ['sasplay'] }) as { sasplay: { path: string } };
    expect(bytes.equals(readFileSync(sasplay.path)), 'the very file that an export writes').toBe(true);
    // How loud the transition was made to fit: only softer, by 24 dB at most, or nothing is said of it.
    const { provenance } = Object.entries(song.manifest.assets).find(([key, { frames }]) => /^scene-\d+-to-scene-\d+$/.test(key) && frames >= BAR)![1];
    expect(provenance, 'it says where it came from').toBeTruthy();
    const { approveGainDb = -1 } = provenance as { approveGainDb?: number };
    expect(approveGainDb).toBeGreaterThanOrEqual(-24);
    expect(approveGainDb).toBeLessThan(0);
    // Nothing of this computer or of what made the sound.
    expect(JSON.stringify(song.manifest)).not.toMatch(/VST3|\.vst|\.component|\/private|\/Users|tone.*\.wav/i);
    for (const place of [homedir(), info.outputDir]) expect(bytes.includes(place), place).toBe(false);

    // By command the same song again: the same link. The list is there after a reload.
    expect(await settled(page, 'publish_song', { title: 'Night Drive' })).toMatchObject({ again: true, song: { id, link: `https://music.test/s/${id}` } });
    expect(Object.keys((await site(electronApp)).songs)).toEqual([id]);
    await page.reload();
    await page.getByTestId('arrangement-publish').click();
    await expect(page.getByTestId('publish-songs')).toContainText('Night Drive');
    await expect(page.getByTestId('publish-account')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    // Somebody else at this computer sees whose songs these are, and not the songs.
    await signInAs(electronApp, 'ben');
    await page.getByTestId('arrangement-publish').click();
    await expect(page.getByTestId('publish-account')).toContainText('You are signed in as ben of the band.');
    await expect(page.getByTestId('publish-songs')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await signInAs(electronApp, 'ann');

    await page.getByTestId('arrangement-publish').click();
    await page.getByTestId('publish-take-down').click();
    expect(Object.keys((await site(electronApp)).songs), 'it asks first').toEqual([id]);
    await page.getByTestId('publish-take-down-yes').click();
    await expect(page.getByTestId('publish-songs')).toHaveCount(0);
    expect((await site(electronApp)).songs).toEqual({});
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    // By command alone: the whole song stands on the site for everybody, and is gone again.
    const { song: byCommand } = await settled(page, 'publish_song', { title: 'By Command', everybody: true }) as { song: { id: string } };
    const there = Object.entries((await site(electronApp)).songs);
    expect(there.map(([key, { title, visibility }]) => [key, title, visibility])).toEqual([[byCommand.id, 'By Command', 'public']]);
    expect(Buffer.from(there[0]![1].bytes, 'base64').equals(bytes), 'the same sound as before').toBe(true);
    await expectGlyphs(page, there[0]![1].glyphs, ['A', 'B']);
    await tool(page, 'take_down_song', { id: byCommand.id });
    expect((await site(electronApp)).songs).toEqual({});
  });

  test('song-publish: a window that is loaded again while the song is sent leaves room for the next one, and so does Cancel', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A'], 'tool');
    await services(electronApp);
    await hold(electronApp, true);
    await publish(page, 'Lost');
    await expect.poll(async () => (await site(electronApp)).posts, { timeout: 90_000 }).toBe(1);
    await page.reload();

    await publish(page, 'Cancelled');
    await expect.poll(async () => (await site(electronApp)).posts, { timeout: 90_000 }).toBe(2);
    await page.getByTestId('publish-cancel').click();
    await expect(page.getByTestId('publish-failed')).toContainText('Publishing was cancelled.');
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    await hold(electronApp, false);
    await publish(page, 'Night Drive');
    await expect(page.getByTestId('publish-link')).toHaveValue(/^https:/, { timeout: 90_000 });
    expect(Object.values((await site(electronApp)).songs).map(({ title }) => title)).toEqual(['Night Drive']);
  });
});
