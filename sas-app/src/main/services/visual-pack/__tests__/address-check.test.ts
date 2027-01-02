/**
 * The check of an artist's address, against a stand-in for the network: what is asked, and what is said.
 *
 * @jest-environment node
 */
import { checkAddresses, PLAYER_SITE, type AddressCheck, type Ask } from '../address-check';

type Answer = { status: number; share?: string | null } | Error;
function net(answers: Record<string, Answer | Answer[]>) {
  const asked: [string, string, Record<string, string>][] = [];
  const ask: Ask = async (address, init) => {
    asked.push([init.method, address, init.headers]);
    const file = decodeURIComponent(address.split('/').pop()!);
    const listed = answers[file] ?? { status: 200, share: '*' };
    const answer = Array.isArray(listed) ? listed[asked.filter(([, at]) => at === address).length - 1] : listed;
    if (answer instanceof Error) throw answer;
    return { status: answer.status, headers: { get: (name) => (name.toLowerCase() === 'access-control-allow-origin' ? answer.share ?? null : null) }, body: null };
  };
  return { ask, asked };
}
const FILES = ['film-stage-0a1b2c3d.mp4', 'scene-1-poster-11111111.webp', 'scene-1-loop-22222222.mp4', 'scene-2-poster-33333333.webp', 'scene-2-loop-44444444.mp4'];
const BASE = 'https://media.example.org/night';

describe('the check of the address of a song\'s pictures', () => {
  it('asks for every file once, as the music site would, and reads none', async () => {
    const { ask, asked } = net({});
    const found = (await checkAddresses(`${BASE}/`, FILES, ask)) as AddressCheck;
    expect(found).toEqual({ address: BASE, files: 5, missing: [], unshared: [], unreachable: [], words: 'All 5 files are there, and the music site may show them.' });
    expect(asked.map(([method, at]) => [method, at]).sort()).toEqual(FILES.map((file) => ['HEAD', `${BASE}/${file}`]).sort());
    expect(asked.every(([, , headers]) => headers.Origin === PLAYER_SITE && Object.keys(headers).length === 1)).toBe(true);
  });

  it('says which files are not there, which did not answer, and which the server does not share', async () => {
    const down = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const { ask } = net({
      [FILES[1]]: { status: 404 }, [FILES[2]]: { status: 403 }, [FILES[3]]: { status: 200, share: null }, [FILES[4]]: down,
      [FILES[0]]: { status: 200, share: PLAYER_SITE },
    });
    const found = (await checkAddresses(BASE, FILES, ask)) as AddressCheck;
    expect([found.missing, found.unshared, found.unreachable]).toEqual([
      [{ file: FILES[1], status: 404 }, { file: FILES[2], status: 403 }], [FILES[3]], [{ file: FILES[4], why: 'ENOTFOUND' }],
    ]);
    expect(found.words).toBe(
      `2 files of 5 are not there (the server says 404, 403): ${FILES[1]}, ${FILES[2]}. 1 file did not answer: ${FILES[4]}. 1 file is there, but the server does not let the music site show them on its stage: it sends no Access-Control-Allow-Origin header. Allow ${PLAYER_SITE}, or every site.`,
    );
  });

  it('a server that takes no HEAD is asked for one byte; a share for another site alone does not count', async () => {
    const { ask, asked } = net({ [FILES[0]]: [{ status: 405 }, { status: 206, share: 'https://elsewhere.example' }] });
    const found = (await checkAddresses(BASE, FILES.slice(0, 1), ask)) as AddressCheck;
    expect(asked.map(([method, , headers]) => [method, headers.Range])).toEqual([['HEAD', undefined], ['GET', 'bytes=0-0']]);
    expect([found.missing, found.unshared]).toEqual([[], [FILES[0]]]);
    expect(found.words).toMatch(/^The files are there, but the server does not let the music site show them/);
  });

  it('an address that does not answer at all is said once; many files are not all named', async () => {
    const gone = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const none = (await checkAddresses(BASE, FILES, net(Object.fromEntries(FILES.map((file) => [file, gone]))).ask)) as AddressCheck;
    expect(none.words).toBe('The address did not answer (ECONNREFUSED). Is it written right, and is the server up?');
    const all = (await checkAddresses(BASE, FILES, net(Object.fromEntries(FILES.map((file) => [file, { status: 404 }]))).ask)) as AddressCheck;
    expect(all.words).toBe(`5 files of 5 are not there (the server says 404): ${FILES[0]}, ${FILES[1]}, ${FILES[2]} and 2 more.`);
  });

  it('with the real network: an address of this computer where nothing listens did not answer', async () => {
    const found = (await checkAddresses('https://127.0.0.1:12997/night', FILES.slice(0, 2))) as AddressCheck;
    expect(found.unreachable).toEqual(FILES.slice(0, 2).map((file) => ({ file, why: 'ECONNREFUSED' })));
    expect(found.words).toBe('The address did not answer (ECONNREFUSED). Is it written right, and is the server up?');
  });

  it('only an https address is asked; a folder beside the song, or no files, says why not; no address that cannot be one', async () => {
    const { ask, asked } = net({});
    expect(await checkAddresses('visuals', FILES, ask)).toEqual({ cannot: 'This is a folder beside the song on its own server: it can be looked at only when the song is published.' });
    expect(await checkAddresses(BASE, [], ask)).toEqual({ cannot: 'The song has no picture files yet.' });
    for (const bad of ['', 'http://media.example.org/a', 'https://user:word@media.example.org/a', 'https://media.example.org/a?x=1', 'https://media.example.org/../a']) {
      await expect(checkAddresses(bad, FILES, ask)).rejects.toThrow();
    }
    expect(asked).toEqual([]);
  });
});
