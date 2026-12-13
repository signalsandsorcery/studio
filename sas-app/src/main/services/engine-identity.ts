/**
 * Engine identity (S-481, doc 12 §1.2 `waitForReady`, K7; S-469 C-6).
 *
 * Whatever answers on the engine port after a start must be the engine core the profile launched. The check reads
 * `system.version`: `{version: "sas-core <semver>-L<n>", engine: "sas-core", build: "lab"|"production", buildId,
 * wire, format: {schema, formatVersion}}`. Anything else (the retired C++ engine answered `{version: "<semver>"}`)
 * is not the core.
 *
 * A mismatch is FATAL for that start and is never restarted (a restart would only start the same wrong binary).
 * K7: a packaged app refuses a core whose `build` is not `production`; a dev app accepts a lab core only when the
 * launch asked for one (`SAS_CORE_LAB=1`, never packaged). Pure module.
 */

import type { CoreBuild, EngineKind, EngineProfile } from './engine-profile';

/**
 * The shape of a production buildId: `<12-hex commit>-<UTC stamp>` (tools/build-production.sh `id=`). Anything else
 * (`lab`, the mutation profile's `mutant`, an empty or hand-set id) is not a production build (red team S4c).
 */
export const PRODUCTION_BUILD_ID = /^[0-9a-f]{12}-\d{8}T\d{6}Z$/;

/** The wire contract generations this app speaks (sas-wire WIRE_VERSION). */
export const SUPPORTED_CORE_WIRE_VERSIONS: readonly number[] = [1];

export interface EngineIdentity {
  kind: EngineKind;
  version: string;
  build?: CoreBuild;
  buildId?: string;
  wire?: number;
  format?: { schema: string; formatVersion: number };
}

export type EngineIdentityVerdict = { ok: true; identity: EngineIdentity } | { ok: false; reason: string };

export interface IdentityCheckOptions {
  /** `app.isPackaged` */
  packaged: boolean;
  /** the launch asked for a lab core (dev only; ignored when packaged) */
  allowLabCore: boolean;
}

function record(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function checkEngineIdentity(
  profile: EngineProfile,
  reply: unknown,
  opts: IdentityCheckOptions
): EngineIdentityVerdict {
  const r = record(reply);
  if (!r || typeof r.version !== 'string') {
    return { ok: false, reason: `system.version did not answer {version: string} (got ${JSON.stringify(reply) ?? 'nothing'})` };
  }
  const version = r.version;
  const saysCore = r.engine === 'sas-core';
  if (!saysCore || !profile.identity.test(version)) {
    return { ok: false, reason: `expected the engine core (sas-core), got engine=${String(r.engine)} version="${version}"` };
  }
  const build = r.build;
  if (build !== 'production' && build !== 'lab') {
    return { ok: false, reason: `the engine core did not say its build (build=${String(build)})` };
  }
  if (build === 'lab' && (opts.packaged || !opts.allowLabCore)) {
    return {
      ok: false,
      reason: opts.packaged
        ? 'a packaged app runs a production engine core only, and this one is a lab build (doc 12 K7)'
        : 'this engine core is a lab build, and the launch did not ask for one (SAS_CORE_LAB=1)',
    };
  }
  if (build === 'production' && !opts.packaged && opts.allowLabCore) {
    return { ok: false, reason: 'the launch asked for a lab engine core, and a production one answered' };
  }
  const buildId = typeof r.buildId === 'string' ? r.buildId : undefined;
  if (build === 'production' && (!buildId || !PRODUCTION_BUILD_ID.test(buildId))) {
    return {
      ok: false,
      reason: `a production engine core must name a tools/build-production.sh buildId (<commit>-<UTC stamp>), got ${String(buildId)}`,
    };
  }
  const wire = r.wire;
  if (typeof wire !== 'number' || !SUPPORTED_CORE_WIRE_VERSIONS.includes(wire)) {
    return {
      ok: false,
      reason: `the engine core speaks wire ${String(wire)}; this app speaks ${SUPPORTED_CORE_WIRE_VERSIONS.join(', ')}`,
    };
  }
  const f = record(r.format);
  const format =
    f && typeof f.schema === 'string' && typeof f.formatVersion === 'number'
      ? { schema: f.schema, formatVersion: f.formatVersion }
      : undefined;
  return { ok: true, identity: { kind: 'core', version, build, buildId, wire, format } };
}
