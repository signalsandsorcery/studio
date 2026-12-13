

// --- Mocks ---

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
  },
}));

import { mapEngineNotesToDbFormat } from '../track-persistence-utils';

describe('track-persistence-utils', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('mapEngineNotesToDbFormat', () => {
    it('maps engine note fields to DB format', () => {
      const raw = [
        { start_qn: 0, dur_qn: 1, pitch: 60, vel: 100, chan: 0 },
        { start_qn: 2.5, dur_qn: 0.25, pitch: 48, vel: 127, chan: 1 },
      ];

      const result = mapEngineNotesToDbFormat(raw);

      expect(result).toEqual([
        { startTime: 0, duration: 1, pitch: 60, velocity: 100, channel: 0 },
        { startTime: 2.5, duration: 0.25, pitch: 48, velocity: 127, channel: 1 },
      ]);
    });

    it('defaults channel to 0 when chan is undefined', () => {
      const raw = [{ start_qn: 0, dur_qn: 1, pitch: 60, vel: 100 }];
      const result = mapEngineNotesToDbFormat(raw);
      expect(result[0].channel).toBe(0);
    });

    it('returns empty array for empty input', () => {
      expect(mapEngineNotesToDbFormat([])).toEqual([]);
    });
  });
});
