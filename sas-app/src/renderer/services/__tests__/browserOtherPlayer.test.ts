import { tellWhenAnotherTabPlays } from '../browserOtherPlayer';

const channels = new Set<Channel>();
class Channel {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor() { channels.add(this); }
  postMessage(data: unknown): void { for (const other of channels) if (other !== this) other.onmessage?.({ data }); }
}

function tab() {
  let tell: (state: { playing: boolean }) => void = () => undefined;
  tellWhenAnotherTabPlays({
    getState: () => ({ playing: false }), onStateChanged: (cb: typeof tell) => { tell = cb; return () => undefined; },
  } as unknown as Parameters<typeof tellWhenAnotherTabPlays>[0]);
  return { play: () => tell({ playing: true }), stop: () => tell({ playing: false }) };
}

it('says it once per Play, only while another tab plays', () => {
  Object.assign(globalThis, { BroadcastChannel: Channel });
  const said = jest.fn();
  window.addEventListener('sas:plugin-toast', said);
  const [first, second] = [tab(), tab(), tab()];
  first.play();
  expect(said).not.toHaveBeenCalled();
  second.play();
  second.play();
  expect(said).toHaveBeenCalledTimes(1);
  first.stop();
  second.stop();
  second.play();
  expect(said).toHaveBeenCalledTimes(1);
});
