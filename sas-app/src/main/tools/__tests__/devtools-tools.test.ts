/**
 * Tests for devtools-tools — Phase 7 surface.
 *
 * Mocks fs, the electron app and the panels' host. Verifies log filtering and the chat export.
 */

const mockReadFile = jest.fn<any>();
const mockGetPath = jest.fn<any>();
const mockInvokeHost = jest.fn<any>();

jest.mock('node:fs', () => ({
  promises: {
    readFile: (...args: unknown[]) => mockReadFile(...args),
  },
}));

jest.mock('electron', () => ({
  app: {
    getPath: (...args: unknown[]) => mockGetPath(...args),
  },
}));

jest.mock('../../ipc-plugin-host', () => ({ invokePluginHostMethod: (...args: unknown[]) => mockInvokeHost(...args) }));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  logs_query,
  pi_ai_export_conversation,
  devtoolsTools,
} from '../devtools-tools';
import { CONVERSATION_KEY } from '../../../../../sas-chat-plugin/src/conversation-store';
import { PanelNotActiveError } from '../../services/panel-not-active';

const CHAT = '@signalsandsorcery/chat-panel';

describe('Devtools Tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetPath.mockReturnValue('/tmp/userdata');
  });

  it('devtoolsTools registers 2 surfaces', () => {
    expect(devtoolsTools).toHaveLength(2);
  });

  describe('logs_query', () => {
    it('returns the tail of the log file with no filters', async () => {
      const lines = [
        '{"src":"r","level":"info","ts":1,"args":["a"]}',
        '{"src":"r","level":"error","ts":2,"args":["b"]}',
        '{"src":"r","level":"info","ts":3,"args":["c"]}',
      ].join('\n');
      mockReadFile.mockResolvedValue(lines);

      const result = await logs_query.handler({ tail: 2 });
      expect(result.success).toBe(true);
      const entries = (result.changes as { entries: unknown[] }).entries;
      expect(entries).toHaveLength(2);
    });

    it('#591: reads the log where the app writes it (getConsistentUserDataPath), not Electron\'s userData', async () => {
      mockReadFile.mockResolvedValue('{"src":"r","level":"info","ts":1,"args":["a"]}');
      await logs_query.handler({ tail: 1 });
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const paths = require('../../../shared/paths') as typeof import('../../../shared/paths');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const os = require('node:os') as typeof import('node:os');
      const expected = paths.rendererLogPathUnder(os.homedir(), paths.getConsistentUserDataPath());
      expect(mockReadFile).toHaveBeenLastCalledWith(expected, 'utf8');
      expect(expected.startsWith('/tmp/userdata')).toBe(false);
    });

    it('filters by tag', async () => {
      const lines = [
        '{"level":"info","tag":"TRACK_FILTERING","args":["a"]}',
        '{"level":"info","tag":"OTHER","args":["b"]}',
        '{"level":"info","tag":"TRACK_FILTERING","args":["c"]}',
      ].join('\n');
      mockReadFile.mockResolvedValue(lines);

      const result = await logs_query.handler({ tag: 'TRACK_FILTERING' });
      expect(result.success).toBe(true);
      const entries = (result.changes as { entries: unknown[] }).entries;
      expect(entries).toHaveLength(2);
    });

    it('filters by level', async () => {
      const lines = [
        '{"level":"info","args":["a"]}',
        '{"level":"error","args":["b"]}',
        '{"level":"warn","args":["c"]}',
      ].join('\n');
      mockReadFile.mockResolvedValue(lines);

      const result = await logs_query.handler({ level: 'error' });
      expect(result.success).toBe(true);
      const entries = (result.changes as { entries: Array<{ level: string }> }).entries;
      expect(entries).toHaveLength(1);
      expect(entries[0].level).toBe('error');
    });

    it('caps tail at 500', async () => {
      const lines = Array.from(
        { length: 1000 },
        (_, i) => `{"level":"info","ts":${i}}`,
      ).join('\n');
      mockReadFile.mockResolvedValue(lines);

      const result = await logs_query.handler({ tail: 9999 });
      expect(result.success).toBe(true);
      const entries = (result.changes as { entries: unknown[] }).entries;
      expect(entries.length).toBeLessThanOrEqual(500);
    });

    it('returns fs_path_invalid remediation when log file is missing', async () => {
      mockReadFile.mockRejectedValue(new Error('ENOENT'));
      const result = await logs_query.handler({});
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('fs_path_invalid');
    });

    it('skips malformed lines', async () => {
      const lines = [
        '{"level":"info","args":["a"]}',
        'not-json',
        '{"level":"info","args":["c"]}',
      ].join('\n');
      mockReadFile.mockResolvedValue(lines);

      const result = await logs_query.handler({});
      expect(result.success).toBe(true);
      const entries = (result.changes as { entries: unknown[] }).entries;
      expect(entries).toHaveLength(2);
    });
  });

  describe('pi_ai_export_conversation', () => {
    const contents = [
      { role: 'user', parts: [{ text: 'make the bass warmer' }] },
      { role: 'model', parts: [{ text: 'done' }] },
    ];

    it('returns the open project\'s conversation, from where the chat panel saves it', async () => {
      mockInvokeHost.mockResolvedValue({ version: 1, projectId: 'p', savedAt: 5, model: 'm', contents });
      const result = await pi_ai_export_conversation.handler({});
      expect(result).toMatchObject({ success: true, changes: { messages: contents, savedAt: 5 } });
      expect(mockInvokeHost.mock.calls).toEqual([[CHAT, 'getProjectData', [CONVERSATION_KEY], undefined]]);
    });

    it('says so when the project has no conversation', async () => {
      mockInvokeHost.mockResolvedValue(null);
      const result = await pi_ai_export_conversation.handler({});
      expect(result).toMatchObject({ success: true, message: 'This project has no chat history', changes: { messages: [] } });
    });

    it('a conversation that cannot be read is a failure, not an empty one', async () => {
      mockInvokeHost.mockRejectedValue(new PanelNotActiveError('panel'));
      const result = await pi_ai_export_conversation.handler({});
      expect(result).toMatchObject({ success: false, error: 'chat_history_unreadable' });
      expect(result.changes).toBeUndefined();
    });
  });
});
