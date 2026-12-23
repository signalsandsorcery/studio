import { panelOpens } from '../../sas-plugin-sdk/test-support/panel-opens';
import Plugin from '../index';

panelOpens(Plugin, { getRecordingTargetInfo: async () => null, getCurrentInputDevice: async () => null });
