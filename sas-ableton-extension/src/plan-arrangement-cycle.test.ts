/**
 * Loop cycle — the LIVE IMPORT stage of the bar-loop golden fixture
 * (sas-arranger/packages/contract/fixtures/loop-cycle). The exporter's golden
 * clips.json imports with nothing dropped and nothing new to warn about; every
 * loop repeat becomes an unwarped one-shot whose markers select exactly the
 * repeated source bars, so Live replays what the cloud render played.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { planArrangementImport } from "./plan-arrangement";
import type { ArrangementManifest } from "./bundle-types";

const CLIPS = resolve(process.cwd(), "..", "sas-arranger", "packages", "contract", "fixtures", "loop-cycle", "clips.json");

function fixtureManifest(): ArrangementManifest {
  const plan = JSON.parse(readFileSync(CLIPS, "utf8")) as Pick<
    ArrangementManifest,
    "tempoBpm" | "tracks" | "clips" | "cuePoints" | "totalQn" | "warnings"
  >;
  return {
    schemaVersion: 1,
    kind: "arrangement",
    generator: "loop-cycle fixture",
    exportedAt: "2026-09-13T00:00:00.000Z",
    project: "Loop Cycle",
    draftId: "draft-loop-cycle",
    contractHash: "fixture",
    tempoBpm: plan.tempoBpm,
    tracks: plan.tracks,
    clips: plan.clips,
    cuePoints: plan.cuePoints,
    totalQn: plan.totalQn,
    warnings: plan.warnings,
  };
}

test("loop cycle: every exported clip imports and no new warnings appear", () => {
  const manifest = fixtureManifest();
  const imported = planArrangementImport(manifest, (rel) => `/bundle/${rel}`);
  assert.equal(imported.clips.length, manifest.clips.length);
  assert.deepEqual(imported.warnings, manifest.warnings);
  assert.equal(imported.tempoBpm, 120);
});

test("loop cycle: loop repeats are unwarped one-shots over exactly the repeated source bars", () => {
  const manifest = fixtureManifest();
  const imported = planArrangementImport(manifest, (rel) => `/bundle/${rel}`);
  let withMarkers = 0;
  let fromStart = 0;
  manifest.clips.forEach((clip, i) => {
    const planned = imported.clips[i];
    assert.equal(planned.args.startTime, clip.startQn);
    assert.equal(planned.args.duration, clip.durationQn);
    if (!clip.label.includes(" loop ")) {
      if (clip.looped) {
        assert.equal(planned.args.isWarped, true, clip.label);
        assert.equal(planned.args.loopSettings?.looping, true, clip.label);
      }
      return;
    }
    assert.equal(planned.args.isWarped, false, clip.label);
    if (clip.startMarkerQn > 0) {
      withMarkers += 1;
      assert.deepEqual(planned.args.loopSettings, {
        looping: false,
        startMarker: clip.startMarkerQn,
        endMarker: clip.endMarkerQn,
        loopStart: clip.startMarkerQn,
        loopEnd: clip.endMarkerQn,
      });
    } else {
      fromStart += 1;
      assert.equal(planned.args.loopSettings, undefined, clip.label);
      assert.equal(clip.endMarkerQn, clip.durationQn);
    }
  });
  assert.ok(withMarkers > 0, "expected loop repeats read from inside the stem");
  assert.ok(fromStart > 0, "expected loop repeats read from the stem's first bar");
});
