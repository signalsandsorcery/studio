/** @jest-environment node */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { BUS_SHAPE_WORKLET, FX_RACK_WORKLET, LOAD_WATCH_WORKLET, RECORDER_WORKLET, TRACK_RENDER } from '../browserWorklets';

it.each([BUS_SHAPE_WORKLET, FX_RACK_WORKLET, LOAD_WATCH_WORKLET, RECORDER_WORKLET, TRACK_RENDER])('%s names the file as it is: after a change of the file, change its address', (address) => {
  const [file, version] = address.split('?v=');
  const code = readFileSync(join(__dirname, '../../../../public', file!));
  expect(version).toBe(createHash('sha256').update(code).digest('hex').slice(0, 8));
});
