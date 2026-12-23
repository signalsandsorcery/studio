import { betweenScenes } from '../../sas-plugin-sdk/test-support/between-scenes';
import Plugin from '../index';

jest.mock('../src/instrument-resolver', () => ({
  ...(jest.requireActual('../src/instrument-resolver') as object),
  loadLibraries: jest.fn(async () => {
    const all = [{ categoryId: 'lead', categoryDisplay: 'Lead', instrumentId: 'flute', displayName: 'Flute', prompt: '', zones: [] }];
    return { categories: ['lead'], byCategory: new Map([['lead', all]]), all };
  }),
}));

betweenScenes(Plugin, { isSamplePackCurrent: async () => true, getSamplePackRoot: async () => '/lib', getSamplePackInstalledVersion: async () => '1' });
