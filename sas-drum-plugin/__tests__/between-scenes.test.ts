import { betweenScenes } from '../../sas-plugin-sdk/test-support/between-scenes';
import Plugin from '../index';

betweenScenes(Plugin, { isSamplePackCurrent: async () => true, getSamplePackRoot: async () => '/drums', getSamplePackInstalledVersion: async () => '1' });
