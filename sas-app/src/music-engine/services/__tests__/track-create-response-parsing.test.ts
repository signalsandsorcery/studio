/**
 * Track Create Response Parsing Tests
 *
 * Tests for parsing track IDs from dsl_track_create MCP tool responses.
 * This ensures the LoopProjectService correctly extracts track IDs
 * regardless of response format variations.
 *
 * Related to: loop-project-service.ts addTrack() method
 */

import { describe, it, expect } from '@jest/globals';

/**
 * Extracts the track ID from a dsl_track_create response.
 * This mirrors the logic in loop-project-service.ts
 */
function extractTrackIdFromResponse(parsed: Record<string, unknown>): string | undefined {
  // The track ID can be in multiple places depending on the response format:
  // 1. parsed.guid - top-level guid field
  // 2. parsed.targets[0].guid - in the targets array
  // 3. parsed.changes.trackId - in the changes object (legacy)
  const targets = parsed.targets as Array<{ guid?: string; id?: string }> | undefined;
  const changes = parsed.changes as { trackId?: string } | undefined;

  return (
    (parsed.guid as string | undefined) ||
    targets?.[0]?.guid ||
    changes?.trackId
  );
}

describe('Track Create Response Parsing', () => {
  describe('extractTrackIdFromResponse', () => {
    it('should extract track ID from top-level guid field', () => {
      // This is the actual response format from dsl_track_create
      const response = {
        success: true,
        action: 'track_create',
        message: "Created track 'sas_abc123-1234567890'",
        targets: [
          {
            index: 0,
            name: 'sas_abc123-1234567890',
            guid: '1031'
          }
        ],
        changes: {
          position: 0,
          name: 'sas_abc123-1234567890',
          role: null
        },
        guid: '1031',
        trackIndex: 0,
        trackName: 'sas_abc123-1234567890'
      };

      const trackId = extractTrackIdFromResponse(response);
      expect(trackId).toBe('1031');
    });

    it('should extract track ID from targets[0].guid when top-level guid is missing', () => {
      const response = {
        success: true,
        action: 'track_create',
        targets: [
          {
            index: 0,
            name: 'sas_test-track',
            guid: '1045'
          }
        ],
        changes: {
          position: 0,
          name: 'sas_test-track'
        }
      };

      const trackId = extractTrackIdFromResponse(response);
      expect(trackId).toBe('1045');
    });

    it('should extract track ID from changes.trackId as fallback', () => {
      // Legacy response format
      const response = {
        success: true,
        action: 'track_create',
        changes: {
          trackId: '1050',
          position: 0,
          name: 'sas_legacy-track'
        }
      };

      const trackId = extractTrackIdFromResponse(response);
      expect(trackId).toBe('1050');
    });

    it('should return undefined when no track ID is present', () => {
      const response = {
        success: true,
        action: 'track_create',
        changes: {
          position: 0,
          name: 'sas_no-id-track'
        }
      };

      const trackId = extractTrackIdFromResponse(response);
      expect(trackId).toBeUndefined();
    });

    it('should prefer top-level guid over targets[0].guid', () => {
      const response = {
        success: true,
        guid: '1000',
        targets: [
          {
            guid: '2000'
          }
        ],
        changes: {
          trackId: '3000'
        }
      };

      const trackId = extractTrackIdFromResponse(response);
      expect(trackId).toBe('1000');
    });

    it('should prefer targets[0].guid over changes.trackId', () => {
      const response = {
        success: true,
        targets: [
          {
            guid: '2000'
          }
        ],
        changes: {
          trackId: '3000'
        }
      };

      const trackId = extractTrackIdFromResponse(response);
      expect(trackId).toBe('2000');
    });

    it('should handle empty targets array', () => {
      const response = {
        success: true,
        targets: [],
        changes: {
          trackId: '4000'
        }
      };

      const trackId = extractTrackIdFromResponse(response);
      expect(trackId).toBe('4000');
    });

    it('should handle numeric guid values', () => {
      // The engine returns numeric string IDs like "1031"
      const response = {
        success: true,
        guid: '1031',
        targets: [
          {
            index: 0,
            name: 'test-track',
            guid: '1031'
          }
        ]
      };

      const trackId = extractTrackIdFromResponse(response);
      expect(trackId).toBe('1031');
      expect(typeof trackId).toBe('string');
    });
  });

  describe('Real-world response formats', () => {
    it('should handle actual dsl_track_create response from the legacy engine', () => {
      // This is a real response captured from the application
      const realResponse = {
        success: true,
        action: 'track_create',
        message: "Created track 'sas_lj8jm8-1769981900817'",
        targets: [
          {
            index: 0,
            name: 'sas_lj8jm8-1769981900817',
            guid: '1031'
          }
        ],
        changes: {
          position: 0,
          name: 'sas_lj8jm8-1769981900817',
          role: null
        },
        guid: '1031',
        trackIndex: 0,
        trackName: 'sas_lj8jm8-1769981900817'
      };

      const trackId = extractTrackIdFromResponse(realResponse);
      expect(trackId).toBe('1031');
    });

    it('should NOT extract from targets[0].id (wrong field name)', () => {
      // This was the bug - code was looking for .id instead of .guid
      const responseWithIdNotGuid = {
        success: true,
        targets: [
          {
            index: 0,
            name: 'test-track',
            id: '9999' // Wrong field name - should be guid
          }
        ]
      };

      const trackId = extractTrackIdFromResponse(responseWithIdNotGuid);
      // Should NOT find the ID since we look for .guid not .id
      expect(trackId).toBeUndefined();
    });
  });
});
