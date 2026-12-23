/** Two Studio tabs that play sound like a fault. The tab where Play was pressed says that another one plays too; both go on. */
import type { BrowserAudioEngine } from './browserAudioEngine';

type Message = 'started' | 'playing-too';

export function tellWhenAnotherTabPlays(engine: Pick<BrowserAudioEngine, 'getState' | 'onStateChanged'>): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel('sas-studio-playing');
  let { playing } = engine.getState();
  let asked = false;
  engine.onStateChanged((state) => {
    if (state.playing === playing) return;
    playing = state.playing;
    asked = playing;
    if (playing) channel.postMessage('started' satisfies Message);
  });
  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data === 'started') {
      if (playing) channel.postMessage('playing-too' satisfies Message);
    } else if (asked) {
      asked = false;
      window.dispatchEvent(new CustomEvent('sas:plugin-toast', { detail: {
        pluginId: 'studio', type: 'warning', title: 'Two tabs are playing',
        message: 'Studio plays in another tab too, so you hear both. Stop one of them.',
      } }));
    }
  };
}
