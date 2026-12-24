import { listGenerations, runGeneration } from '../generations';

const about = { id: 'one', pluginId: 'panel', method: 'generate', trackId: 'track' };
const off = jest.fn();
const watching = jest.fn((_name: string, _look: () => void) => off);
let project: () => unknown;

jest.mock('../domain-event-bus', () => ({ DomainEventBus: { getInstance: () => ({ subscribe: watching }) } }));
jest.mock('../core-project-state', () => ({ onCoreProjectStateChanged: () => off }));
jest.mock('../core-document', () => ({ findCoreTrack: () => true }));
jest.mock('../core-document-runtime', () => ({ activeCoreDocument: () => project() }));

beforeEach(() => { project = () => undefined; off.mockClear(); watching.mockClear(); });

it.each([
  ['the project cannot be read', () => { project = () => { throw new Error('gone'); }; }, 2],
  ['its changes cannot be followed', () => { watching.mockImplementationOnce(() => { throw new Error('gone'); }); }, 0],
])('a generation that cannot begin because %s is not listed as running', async (_why, breaks, ended) => {
  breaks();
  const work = jest.fn();
  await expect(runGeneration(about, work)).rejects.toThrow('gone');
  expect(work).not.toHaveBeenCalled();
  expect(listGenerations()).toEqual([]);
  expect(off).toHaveBeenCalledTimes(ended);
});

it('is listed while it runs, and not afterwards', async () => {
  await runGeneration(about, async () => { expect(listGenerations()).toMatchObject([about]); });
  expect(listGenerations()).toEqual([]);
  expect(off).toHaveBeenCalledTimes(2);
});
