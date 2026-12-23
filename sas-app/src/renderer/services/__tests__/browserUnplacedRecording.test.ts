import type { RecordingChunkFinalizedEvent } from '../../../shared/types/plugin-sdk.types';
import { takeWav } from '../browserTakes';
import { downloadUnplacedRecording, hasUnplacedRecording, holdUnplacedRecording } from '../browserUnplacedRecording';

let behind = false;
jest.mock('../browserProjectSession', () => ({ changedInAnotherTab: () => behind }));
const files: Record<string, Uint8Array<ArrayBuffer>> = {
  a: takeWav(new Int16Array([1, 2, 3]), 48000), b: takeWav(new Int16Array([4, 5]), 48000),
};
jest.mock('../browserSamples', () => ({ readAudioPath: async (path: string) => files[path].buffer }));

const take = (filePath: string) => ({ filePath, sampleRate: 48000 }) as RecordingChunkFinalizedEvent;
const asks = (): boolean => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

it('keeps a recording only when the project changed elsewhere, asks before leaving, and gives it as one file', async () => {
  holdUnplacedRecording([take('a')]);
  expect(hasUnplacedRecording()).toBe(false);
  behind = true;
  holdUnplacedRecording([]);
  expect(hasUnplacedRecording()).toBe(false);
  holdUnplacedRecording([take('a'), take('b')]);
  expect(hasUnplacedRecording()).toBe(true);
  expect(asks()).toBe(true);

  let given: Blob | undefined;
  URL.createObjectURL = (file) => { given = file as Blob; return 'blob:x'; };
  URL.revokeObjectURL = () => undefined;
  const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  await downloadUnplacedRecording();
  expect(click).toHaveBeenCalledTimes(1);
  const bytes = await new Promise<ArrayBuffer>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(given!);
  });
  expect(new Uint8Array(bytes)).toEqual(takeWav(new Int16Array([1, 2, 3, 4, 5]), 48000));
  expect(asks()).toBe(false);
  expect(hasUnplacedRecording()).toBe(true);
});
