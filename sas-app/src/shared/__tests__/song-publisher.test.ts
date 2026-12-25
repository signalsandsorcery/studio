/** @jest-environment node */
import { describe, expect, it } from '@jest/globals';
import { SongPublisher } from '../sasplay/song-publisher';

const ID = 'abcdefghij012345';
const publish = async (answer: object): Promise<string> => {
  const publisher = new SongPublisher({
    song: async () => ({ ok: true, data: { projectId: 'p', name: 'Song', length: async () => ({ seconds: 1, transitions: 0 }), make: async () => ({ bytes: new Uint8Array(3), seconds: 1, changed: false }) } }),
    signedIn: async () => true, online: () => true, origin: () => 'https://service.test',
    request: async () => Response.json({ id: ID, ...answer }, { status: 201 }),
    list: { read: async () => null, write: async () => undefined },
  });
  const reply = await publisher.publish({ title: 'Song', listed: false }, () => undefined, new AbortController().signal);
  if (!reply.ok) throw Error(reply.error);
  return reply.data.song.link;
};

describe('the link of a published song', () => {
  it('is the page that the service tells', async () => {
    expect(await publish({ pageUrl: `https://music.test/s/${ID}` })).toBe(`https://music.test/s/${ID}`);
  });

  it.each([
    ['nothing is told', {}],
    ['not secure', { pageUrl: `http://music.test/s/${ID}` }],
    ['another song', { pageUrl: 'https://music.test/s/zzzzzzzzzz012345' }],
    ['more behind it', { pageUrl: `https://music.test/s/${ID}/edit` }],
    ['another folder', { pageUrl: `https://music.test/x/s/${ID}` }],
    ['a script', { pageUrl: `javascript:/s/${ID}` }],
    ['no address', { pageUrl: 'music' }],
    ['no text', { pageUrl: 7 }],
  ])('is on the service itself when the page cannot be used: %s', async (_, answer) => {
    expect(await publish(answer)).toBe(`https://service.test/s/${ID}`);
  });
});
