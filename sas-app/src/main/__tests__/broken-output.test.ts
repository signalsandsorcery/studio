import { EventEmitter } from 'events';
import { outliveBrokenOutput } from '../broken-output';

describe('what Studio prints when nobody reads it any more', () => {
  const broken = new Error('EPIPE: broken pipe, write');

  it('fails without an end when nothing listens', () => {
    expect(() => new EventEmitter().emit('error', broken)).toThrow('EPIPE');
  });

  it('is dropped, every time, on either output', () => {
    const outputs = [new EventEmitter(), new EventEmitter()];
    outliveBrokenOutput(outputs);
    for (const output of [...outputs, ...outputs]) expect(output.emit('error', broken)).toBe(true);
  });

  it('is no matter where there is no output', () => {
    expect(() => outliveBrokenOutput([undefined, undefined])).not.toThrow();
  });
});
