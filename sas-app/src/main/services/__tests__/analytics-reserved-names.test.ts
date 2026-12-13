/**
 * Guard: no tracked event may use a GA4-reserved name.
 *
 * GA4's Measurement Protocol NEVER errors on a reserved event name — mp/collect
 * returns 204 and silently discards the event. Only the validation endpoint
 * (/debug/mp/collect) reports NAME_RESERVED. This bit us for the product's
 * entire history: 'app_install' was reserved, so the install step of the
 * website → install → signup funnel showed zero forever while the adjacent
 * 'app_start' flowed fine.
 *
 * This test AST-greps the AnalyticsEventName union out of analytics.ts (the
 * union is a type, so it cannot be iterated at runtime) and checks every
 * member against the reserved list. If GA4 rejects a new name at runtime that
 * this list doesn't know about, validate it manually:
 *
 *   curl -X POST 'https://www.google-analytics.com/debug/mp/collect?measurement_id=...&api_secret=...' \
 *     -d '{"client_id":"test","events":[{"name":"<name>"}]}'
 *
 * and add it to RESERVED_EVENT_NAMES below.
 */

import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

// Google's documented reserved event names for the Measurement Protocol, plus
// 'app_install' which the validation endpoint reports as NAME_RESERVED even
// though the public docs omit it (verified 2026-07-18).
const RESERVED_EVENT_NAMES = new Set([
  'ad_activeview',
  'ad_click',
  'ad_exposure',
  'ad_impression',
  'ad_query',
  'adunit_exposure',
  'app_clear_data',
  'app_exception',
  'app_install',
  'app_remove',
  'app_store_refund',
  'app_store_subscription_cancel',
  'app_store_subscription_convert',
  'app_store_subscription_renew',
  'app_update',
  'app_upgrade',
  'dynamic_link_app_open',
  'dynamic_link_app_update',
  'dynamic_link_first_open',
  'error',
  'firebase_campaign',
  'first_open',
  'first_visit',
  'in_app_purchase',
  'notification_dismiss',
  'notification_foreground',
  'notification_open',
  'notification_receive',
  'os_update',
  'screen_view',
  'session_start',
  'user_engagement',
]);

const RESERVED_PREFIXES = ['_', 'firebase_', 'ga_', 'google_', 'gtag.'];

function extractTrackedEventNames(): string[] {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'analytics.ts'),
    'utf-8'
  );

  const unionMatch = source.match(
    /type AnalyticsEventName =([\s\S]*?);/
  );
  if (!unionMatch) {
    throw new Error('AnalyticsEventName union not found in analytics.ts');
  }

  const names = [...unionMatch[1].matchAll(/'([a-z0-9_.]+)'/g)].map(
    (m: RegExpMatchArray) => m[1]
  );
  if (names.length === 0) {
    throw new Error('AnalyticsEventName union parsed to zero members');
  }
  return names;
}

describe('analytics reserved event names', () => {
  const trackedNames = extractTrackedEventNames();

  it('parses a plausible number of tracked event names', () => {
    expect(trackedNames.length).toBeGreaterThan(20);
  });

  it.each(trackedNames)('"%s" is not a GA4-reserved event name', (name: string) => {
    expect(RESERVED_EVENT_NAMES.has(name)).toBe(false);
  });

  it.each(trackedNames)('"%s" does not use a reserved prefix', (name: string) => {
    const hasReservedPrefix = RESERVED_PREFIXES.some((prefix: string) =>
      name.startsWith(prefix)
    );
    expect(hasReservedPrefix).toBe(false);
  });

  it('GA4 event-name length limit (40 chars) is respected', () => {
    for (const name of trackedNames) {
      expect(name.length).toBeLessThanOrEqual(40);
    }
  });
});
