/**
 * Analytics Service Tests
 *
 * Tests anonymous GA4 analytics tracking.
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';

// Mock electron
const mockApp = {
  isPackaged: true,
  getVersion: jest.fn().mockReturnValue('1.0.0'),
};

jest.mock('electron', () => ({
  app: mockApp,
}));

// Mock electron-store
const mockStoreData: Record<string, unknown> = {};
const mockStore = {
  get: jest.fn((key: unknown, defaultValue?: unknown) => {
    return mockStoreData[key as string] ?? defaultValue;
  }),
  set: jest.fn((key: unknown, value: unknown) => {
    mockStoreData[key as string] = value;
  }),
};

jest.mock('electron-store', () => {
  return jest.fn().mockImplementation(() => mockStore);
});

// Mock uuid
jest.mock('uuid', () => ({
  v4: jest.fn().mockReturnValue('test-uuid-1234'),
}));

// Mock fetch
const mockFetch = jest.fn().mockResolvedValue({} as never);
global.fetch = mockFetch as unknown as typeof fetch;

// Store original env
const originalEnv = { ...process.env };

describe('analytics', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Clear mock store data
    Object.keys(mockStoreData).forEach((key: string) => delete mockStoreData[key]);
    // Reset env
    delete process.env.DISABLE_ANALYTICS;
    delete process.env.ENABLE_DEV_ANALYTICS;
    // Ensure packaged (production) mode
    mockApp.isPackaged = true;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  // Must re-import after mocks are set up
  let analytics: typeof import('../analytics');

  beforeEach(async () => {
    // Dynamic import to pick up mocks
    analytics = await import('../analytics');
    // Module-level per-session dedup state (surge check, project bound)
    // persists across tests in this file — reset for isolation.
    analytics._resetSessionDedupForTests();
  });

  describe('trackEvent', () => {
    it('should send event payload to GA4', () => {
      analytics.trackEvent('app_start');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('google-analytics.com/mp/collect'),
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: expect.stringContaining('"name":"app_start"'),
        })
      );
    });

    it('should include custom params in event', () => {
      analytics.trackEvent('app_crash', { error_type: 'timeout' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"error_type":"timeout"'),
        })
      );
    });

    it('should not send events when DISABLE_ANALYTICS is true', () => {
      process.env.DISABLE_ANALYTICS = 'true';

      analytics.trackEvent('app_start');

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should not send events in dev mode without ENABLE_DEV_ANALYTICS', () => {
      mockApp.isPackaged = false;

      analytics.trackEvent('app_start');

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should send events in dev mode with ENABLE_DEV_ANALYTICS=true', () => {
      mockApp.isPackaged = false;
      process.env.ENABLE_DEV_ANALYTICS = 'true';

      analytics.trackEvent('app_start');

      expect(mockFetch).toHaveBeenCalled();
    });

    it('should silently ignore fetch errors', () => {
      mockFetch.mockRejectedValue(new Error('Network error') as never);

      expect(() => analytics.trackEvent('app_start')).not.toThrow();
    });
  });

  describe('measurement protocol configuration', () => {
    // Release gate: GA4 silently 204s events sent with a wrong/empty/placeholder
    // api_secret, so "no data" and "misconfigured" look identical in production.
    // This is the cheap pre-ship check that the compiled-in config is usable.
    it('ships a usable (non-placeholder) GA4 config', () => {
      expect(analytics.isMeasurementProtocolConfigured()).toBe(true);
    });
  });

  describe('trackInstallIfFirstRun', () => {
    it('should track install on first run', () => {
      mockStoreData['analytics.hasTrackedInstall'] = undefined;

      analytics.trackInstallIfFirstRun();

      // 'app_installed', NOT 'app_install' — the latter is GA4-reserved and
      // silently dropped server-side (see analytics-reserved-names.test.ts).
      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"app_installed"'),
        })
      );
      expect(mockStore.set).toHaveBeenCalledWith('analytics.hasTrackedInstall', true);
    });

    it('should skip tracking on subsequent runs', () => {
      mockStoreData['analytics.hasTrackedInstall'] = true;

      analytics.trackInstallIfFirstRun();

      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('trackSessionStart', () => {
    it('should send app_start event', () => {
      analytics.trackSessionStart();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"app_start"'),
        })
      );
    });
  });

  describe('trackCrash', () => {
    it('should send app_crash with error type', () => {
      analytics.trackCrash('TypeError');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"error_type":"TypeError"'),
        })
      );
    });

    it('should default error type to unknown', () => {
      analytics.trackCrash();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"error_type":"unknown"'),
        })
      );
    });
  });

  describe('trackGatewayRequest', () => {
    it('should track success event', () => {
      analytics.trackGatewayRequest(true);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"gateway_request_success"'),
        })
      );
    });

    it('should track failure event', () => {
      analytics.trackGatewayRequest(false);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"gateway_request_fail"'),
        })
      );
    });
  });

  describe('setup wizard analytics', () => {
    it('should track surge check', () => {
      analytics.trackSurgeCheck(false);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"setup_surge_check"'),
        })
      );
    });

    it('should dedupe repeated surge checks with the same result', () => {
      analytics.trackSurgeCheck(false);
      analytics.trackSurgeCheck(false);
      analytics.trackSurgeCheck(false);

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('should track a surge check again when the result changes', () => {
      analytics.trackSurgeCheck(false);
      analytics.trackSurgeCheck(true); // user installed Surge mid-wizard

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"success":true'),
        })
      );
    });

    it('should track presets install', () => {
      analytics.trackPresetsInstall(false, 'download_failed');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"setup_presets_install"'),
        })
      );
    });

    it('should track surge install started', () => {
      analytics.trackSurgeInstallStarted();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"setup_surge_install"'),
        })
      );
      const body = (mockFetch.mock.calls[0]![1] as { body: string }).body;
      expect(body).toContain('"status":"started"');
    });

    it('should track surge install success', () => {
      analytics.trackSurgeInstall(true);

      const body = (mockFetch.mock.calls[0]![1] as { body: string }).body;
      expect(body).toContain('"name":"setup_surge_install"');
      expect(body).toContain('"status":"success"');
    });

    it('should track surge install failure with error type', () => {
      analytics.trackSurgeInstall(false, 'timeout');

      const body = (mockFetch.mock.calls[0]![1] as { body: string }).body;
      expect(body).toContain('"status":"failed"');
      expect(body).toContain('"error_type":"timeout"');
    });

    it('should track sample-pack install started with pack_id', () => {
      analytics.trackSamplePackInstallStarted('sas-drum-pack');

      const body = (mockFetch.mock.calls[0]![1] as { body: string }).body;
      expect(body).toContain('"name":"sample_pack_install"');
      expect(body).toContain('"status":"started"');
      expect(body).toContain('"pack_id":"sas-drum-pack"');
    });

    it('should track sample-pack install success keyed by pack_id', () => {
      analytics.trackSamplePackInstall('sas-instrument-pack', true);

      const body = (mockFetch.mock.calls[0]![1] as { body: string }).body;
      expect(body).toContain('"name":"sample_pack_install"');
      expect(body).toContain('"status":"success"');
      expect(body).toContain('"pack_id":"sas-instrument-pack"');
    });

    it('should track sample-pack install failure with pack_id + error_type', () => {
      analytics.trackSamplePackInstall('sas-sample-library', false, 'network_timeout');

      const body = (mockFetch.mock.calls[0]![1] as { body: string }).body;
      expect(body).toContain('"status":"failed"');
      expect(body).toContain('"pack_id":"sas-sample-library"');
      expect(body).toContain('"error_type":"network_timeout"');
    });

    it('should track wizard started', () => {
      analytics.trackWizardStarted();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"setup_wizard_started"'),
        })
      );
    });

    it('should track wizard completed', () => {
      analytics.trackWizardCompleted();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"setup_wizard_completed"'),
        })
      );
    });

    it('should track wizard step', () => {
      analytics.trackWizardStep('audio_setup');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"step_name":"audio_setup"'),
        })
      );
    });
  });

  describe('generation analytics', () => {
    it('should track generation started', () => {
      analytics.trackGenerationStarted('midi');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"generation_started"'),
        })
      );
    });

    it('should track generation completed with duration', () => {
      analytics.trackGenerationCompleted('midi', 5000);

      const body = JSON.parse(
        (mockFetch.mock.calls[0] as unknown[])[1] &&
        typeof (mockFetch.mock.calls[0] as unknown[])[1] === 'object' &&
        'body' in ((mockFetch.mock.calls[0] as unknown[])[1] as Record<string, unknown>)
          ? ((mockFetch.mock.calls[0] as unknown[])[1] as Record<string, unknown>).body as string
          : '{}'
      );

      expect(body.events[0].name).toBe('generation_completed');
      expect(body.events[0].params.generation_type).toBe('midi');
      expect(body.events[0].params.duration_ms).toBe(5000);
    });

    it('should track generation failed', () => {
      analytics.trackGenerationFailed('midi', 'parse_error');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"error_type":"parse_error"'),
        })
      );
    });
  });

  describe('project / scene analytics', () => {
    it('trackProjectBound sends project_bound with NO project identity in the payload', () => {
      analytics.trackProjectBound('project-uuid-1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const body = (mockFetch.mock.calls[0] as unknown[])[1] as { body: string };
      expect(body.body).toContain('"name":"project_bound"');
      expect(body.body).not.toContain('project-uuid-1');
      expect(body.body).not.toContain('project_name');
    });

    it('trackProjectBound dedupes periodic re-binds of the same project', () => {
      analytics.trackProjectBound('project-uuid-1');
      analytics.trackProjectBound('project-uuid-1');
      analytics.trackProjectBound('project-uuid-1');

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('trackProjectBound fires again on a genuine project switch', () => {
      analytics.trackProjectBound('project-uuid-1');
      analytics.trackProjectBound('project-uuid-2');
      analytics.trackProjectBound('project-uuid-1'); // switched back

      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('trackSceneCreated sends scene_created', () => {
      analytics.trackSceneCreated();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"scene_created"'),
        })
      );
    });

    it('trackTransitionCreated sends transition_created', () => {
      analytics.trackTransitionCreated();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"transition_created"'),
        })
      );
    });
  });

  describe('granular auth funnel events (Phase C1)', () => {
    it('trackAuthBrowserOpened sends auth_browser_opened', () => {
      analytics.trackAuthBrowserOpened();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"auth_browser_opened"'),
        }),
      );
    });

    it('trackAuthCallbackReceived sends auth_callback_received', () => {
      analytics.trackAuthCallbackReceived();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"auth_callback_received"'),
        }),
      );
    });

    it('trackAuthCallbackFailed includes error_type', () => {
      analytics.trackAuthCallbackFailed('state_mismatch');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"error_type":"state_mismatch"'),
        }),
      );
    });

    it('trackAuthTokenExchangeSuccess sends success event', () => {
      analytics.trackAuthTokenExchangeSuccess();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"auth_token_exchange_success"'),
        }),
      );
    });

    it('trackAuthTokenExchangeFailed includes error_type', () => {
      analytics.trackAuthTokenExchangeFailed('network');

      const body = JSON.parse(
        ((mockFetch.mock.calls[0] as unknown[])[1] as Record<string, unknown>).body as string,
      );
      expect(body.events[0].name).toBe('auth_token_exchange_failed');
      expect(body.events[0].params.error_type).toBe('network');
    });

    it('trackAuthMeFetchSuccess sends success event', () => {
      analytics.trackAuthMeFetchSuccess();

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"name":"auth_me_fetch_success"'),
        }),
      );
    });

    it('trackAuthMeFetchFailed includes error_type', () => {
      analytics.trackAuthMeFetchFailed('http_401');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"error_type":"http_401"'),
        }),
      );
    });
  });
});
