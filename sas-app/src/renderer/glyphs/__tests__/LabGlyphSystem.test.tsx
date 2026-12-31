import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import type { AudioTrack, LoopTrack, Scene } from '../../../music-engine/models/LoopProject';
import { createMasterLevelsStore } from '../../hooks/master-levels-store';
import { SceneTab } from '../../components/SceneTab';
import { VerticalSceneNavigator } from '../../components/VerticalSceneNavigator';
import { AudioPriorityGlyphGovernor } from '../AudioPriorityScheduler';
import {
  compileBrowserSceneRecordGlyph,
  compileLabSceneGlyph,
  resolveCamelotFromKey,
  serializePublishedSceneGlyphRecipe,
} from '../glyph-compiler';
import {
  getCachedGlyphBadgeDataUrl,
  renderLabGlyph3DInspector,
  renderLabGlyphCanvas,
} from '../glyph-renderer';

function makeScene(overrides: Partial<Scene> = {}): Scene {
  return {
    id: 'scene-1',
    name: '76b0bf',
    displayName: 'Midnight Forge',
    position: 0,
    color: '#3B82F6',
    chordProgression: {
      key: { tonic: 'D', mode: 'minor' },
      // Dense 16-slot 4-bar 4/4 grid (4 beats per chord)
      chords: [
        'D:min7', 'D:min7', 'D:min7', 'D:min7',
        'Bb:maj7', 'Bb:maj7', 'Bb:maj7', 'Bb:maj7',
        'G:min9', 'G:min9', 'G:min9', 'G:min9',
        'A:7alt', 'A:7alt', 'A:7alt', 'A:7alt',
      ],
      barsPerChord: 1,
      locked: false,
    },
    bars: 4,
    startBar: 0,
    engineFolderId: null,
    collapsed: false,
    timeSignature: '4/4',
    createdAt: new Date('2026-12-30T00:00:00Z'),
    ...overrides,
  };
}

function makeMidiTrack(id: string, sceneId: string, prompt: string, preset: string, density = 0.7): LoopTrack {
  return {
    id,
    name: prompt,
    index: 0,
    sceneId,
    prompt,
    seed: 42,
    params: { bars: 8, density, humanize: 0.1, velocity: 0.8 },
    plugin: { type: 'surge-xt', preset },
    ui: {
      color: '#3B82F6',
      muted: false,
      soloed: false,
      volume: 0.8,
      pan: 0,
      expanded: false,
      generating: false,
    },
  };
}

function createMock2DContext(): CanvasRenderingContext2D {
  return {
    clearRect: jest.fn(),
    fillRect: jest.fn(),
    beginPath: jest.fn(),
    closePath: jest.fn(),
    moveTo: jest.fn(),
    lineTo: jest.fn(),
    arc: jest.fn(),
    fill: jest.fn(),
    stroke: jest.fn(),
    save: jest.fn(),
    restore: jest.fn(),
    translate: jest.fn(),
    setLineDash: jest.fn(),
    createRadialGradient: jest.fn(() => ({
      addColorStop: jest.fn(),
    })),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
  } as unknown as CanvasRenderingContext2D;
}

describe('Studio Lab Composing Glyph System', () => {
  describe('compileLabSceneGlyph', () => {
    it('maps key, meter, collapsed chord slots, additive track roles, and patch hashes deterministically', () => {
      const sparseScene = makeScene({ id: 'sparse-1', timeSignature: '3/4' });
      const padOnly = [makeMidiTrack('t-pad', 'sparse-1', 'warm ethereal pad', 'Warm Sine Pad', 0.3)];
      const sparseGlyph = compileLabSceneGlyph(sparseScene, padOnly);

      expect(sparseGlyph.kind).toBe('scene');
      expect(sparseGlyph.camelotCode).toBe('7A');
      expect(sparseGlyph.isMajor).toBe(false);
      expect(sparseGlyph.meterPillars).toBe(3);
      // 16 dense slots collapse into 4 unique chord shutters
      expect(sparseGlyph.chords.map((c) => c.symbol)).toEqual(['D:min7', 'Bb:maj7', 'G:min9', 'A:7alt']);
      expect(sparseGlyph.parts.map((p) => p.role)).toEqual(['pad_halo']);

      const denseScene = makeScene({ id: 'dense-1', timeSignature: '7/8' });
      const fullStack: LoopTrack[] = [
        makeMidiTrack('t1', 'dense-1', 'punchy 808 kick', '808 Sub Kick', 0.85),
        makeMidiTrack('t2', 'dense-1', 'crisp hi-hat shaker', 'Trap Hats', 0.9),
        makeMidiTrack('t3', 'dense-1', 'acid 303 saw bass', 'Acid Saw 303', 0.82),
        makeMidiTrack('t4', 'dense-1', 'dark choir pad', ' Hollow Square Choir', 0.65),
        makeMidiTrack('t5', 'dense-1', 'crystal fm bell arp lead', 'FM Glass Bell', 0.88),
      ];
      const audioTextures: AudioTrack[] = [
        {
          id: 'a1',
          sceneId: 'dense-1',
          description: 'cinematic riser texture',
          ui: { color: '#fff', muted: false, soloed: false, volume: 0.7, generating: false },
        },
      ];
      const denseGlyph = compileLabSceneGlyph(denseScene, fullStack, audioTextures);
      const denseGlyphRepeat = compileLabSceneGlyph(denseScene, fullStack, audioTextures);

      expect(denseGlyph.digest).toBe(denseGlyphRepeat.digest);
      expect(denseGlyph.meterPillars).toBe(7);
      expect(denseGlyph.parts.length).toBe(5);
      expect(denseGlyph.sparseness).toBeLessThan(sparseGlyph.sparseness);
      expect(denseGlyph.intensity).toBeGreaterThan(sparseGlyph.intensity);
      expect(denseGlyph.energy).toBeGreaterThan(sparseGlyph.energy);
    });

    it('compiles dual-Camelot Transition Glyphs for transition scenes', () => {
      const fromScene = makeScene({
        id: 'sc-a',
        chordProgression: { key: { tonic: 'C', mode: 'minor' }, chords: ['C:min'], barsPerChord: 1, locked: false },
      });
      const toScene = makeScene({
        id: 'sc-b',
        chordProgression: { key: { tonic: 'G', mode: 'major' }, chords: ['G:maj'], barsPerChord: 1, locked: false },
      });
      const bridgeScene = makeScene({
        id: 'sc-tr',
        displayName: 'Filter Risers',
        sceneType: 'transition',
        transitionFromSceneId: 'sc-a',
        transitionToSceneId: 'sc-b',
        bars: 2,
      });

      const trGlyph = compileLabSceneGlyph(bridgeScene, [], [], [fromScene, toScene, bridgeScene]);
      expect(trGlyph.kind).toBe('transition');
      expect(trGlyph.transitionKind).toBe('bridge');
      expect(trGlyph.hueDeg).not.toBe(trGlyph.secondaryHueDeg);
    });

    it('matches Minstrel Camelot hue wheel 1:1 and serializes Web Lab plugin tracks into publishable recipes', () => {
      expect(resolveCamelotFromKey('Ab', 'minor').hue).toBe(102);
      expect(resolveCamelotFromKey('Bb', 'minor').hue).toBe(168);
      expect(resolveCamelotFromKey('F', 'minor').hue).toBe(192);
      expect(resolveCamelotFromKey('D', 'minor').hue).toBe(274);
      expect(resolveCamelotFromKey('B', 'minor').hue).toBe(18);
      expect(resolveCamelotFromKey('F#', 'minor').hue).toBe(46);
      expect(resolveCamelotFromKey('E', 'major').hue).toBe(80);

      const glyph = compileBrowserSceneRecordGlyph(
        'web-sc-1',
        {
          name: 'Simulacrum Pulse',
          key: { tonic: 'D', mode: 'minor' },
          chords: ['D:min7', 'D:min7', 'D:min7', 'D:min7', 'A:7alt', 'A:7alt', 'A:7alt', 'A:7alt'],
          timeSignature: '4/4',
          bars: 2,
        },
        [
          { id: 'bt-1', sceneId: 'web-sc-1', pluginId: 'drum-kit', name: '808 Kit', role: 'drums', presetHint: '808 Sub Kit', noteCount: 16, bars: 2 },
          { id: 'bt-2', sceneId: 'web-sc-1', pluginId: 'simulacrum', name: 'Acid Bass', role: 'bass', presetHint: '303 Acid Saw', noteCount: 12, bars: 2 },
          { id: 'bt-3', sceneId: 'web-sc-1', pluginId: 'simulacrum', name: 'Glass Arp', role: 'lead', presetHint: 'FM Crystal Bell', noteCount: 20, bars: 2 },
        ],
      );

      const recipe = serializePublishedSceneGlyphRecipe(glyph);
      expect(recipe.camelotKey).toBe('7A');
      expect(recipe.timeSig).toBe('4/4');
      expect(recipe.chords.map((c) => c.symbol)).toEqual(['D:min7', 'A:7alt']);
      expect(recipe.tracks.map((t) => t.role)).toEqual(['kick_core', 'bass_coil', 'lead_crown']);
      expect(recipe.tracks.find((t) => t.role === 'bass_coil')?.patchWave).toBe('saw');
      expect(recipe.tracks.find((t) => t.role === 'lead_crown')?.patchWave).toBe('fm');
    });
  });

  describe('AudioPriorityGlyphGovernor', () => {
    it('immediately yields to 0 FPS during recording, freezing, rendering, generation, hidden tab, or stopped idle', () => {
      const gov = new AudioPriorityGlyphGovernor();

      expect(gov.shouldYieldCompletely({ isPlaying: false, isInspectorOpen: false })).toBe(true);
      expect(gov.getFrameIntervalMs({ isPlaying: false, isInspectorOpen: false })).toBe(Number.POSITIVE_INFINITY);

      expect(gov.shouldYieldCompletely({ isPlaying: true, isRecording: true })).toBe(true);
      expect(gov.shouldYieldCompletely({ isPlaying: true, isFreezing: true })).toBe(true);
      expect(gov.shouldYieldCompletely({ isPlaying: true, isRendering: true })).toBe(true);
      expect(gov.shouldYieldCompletely({ isPlaying: true, isGenerating: true })).toBe(true);
      expect(gov.shouldYieldCompletely({ isPlaying: true, isDocumentHidden: true })).toBe(true);

      // Playing & unblocked -> 24 FPS docked (41.6ms), 30 FPS inspector (33.3ms)
      expect(gov.shouldYieldCompletely({ isPlaying: true })).toBe(false);
      expect(gov.getFrameIntervalMs({ isPlaying: true })).toBeCloseTo(41.6, 1);
      expect(gov.getFrameIntervalMs({ isPlaying: true, isInspectorOpen: true })).toBeCloseTo(33.3, 1);
    });

    it('auto-sheds from full -> 8 FPS low-fps -> 0 FPS static under sustained main-thread contention', () => {
      const gov = new AudioPriorityGlyphGovernor();
      expect(gov.getTier()).toBe('full');

      // 3 consecutive slow frames (> 2.8ms render cost) step down to 'low-fps'
      gov.recordFrameSample(4.2, 42, 41.6);
      gov.recordFrameSample(4.5, 42, 41.6);
      expect(gov.recordFrameSample(5.0, 42, 41.6)).toBe('low-fps');
      expect(gov.getFrameIntervalMs({ isPlaying: true })).toBe(125);

      // 3 more contended frames step down to 'static' (0 FPS)
      gov.recordFrameSample(4.0, 140, 125);
      gov.recordFrameSample(4.1, 140, 125);
      expect(gov.recordFrameSample(4.3, 140, 125)).toBe('static');
      expect(gov.shouldYieldCompletely({ isPlaying: true })).toBe(true);

      // With the transport stopped an open inspector goes on slowly, and quickly again once the frames are
      const open = { isPlaying: false, isInspectorOpen: true };
      expect(gov.getFrameIntervalMs(open)).toBe(125);
      for (let i = 0; i < 24; i++) gov.recordFrameSample(0.5, 125, 125);
      expect(gov.getFrameIntervalMs(open)).toBeCloseTo(33.3, 1);
    });
  });

  describe('Canvas 2D & 3D Perspective Renderers', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('renders 2D stepped-relief medallions, cached Data-URLs, and 3D depth-sorted perspective locks', () => {
      const mockCtx = createMock2DContext();
      jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mockCtx as unknown as RenderingContext);
      jest.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,iVBORw0KGgo=');

      const glyph = compileLabSceneGlyph(
        makeScene(),
        [
          makeMidiTrack('t1', 'scene-1', '808 kick', '808 Kick'),
          makeMidiTrack('t2', 'scene-1', 'acid 303 bass', 'Acid Saw'),
        ]
      );

      const canvas = document.createElement('canvas');
      canvas.width = 104;
      canvas.height = 104;

      expect(renderLabGlyphCanvas(canvas, glyph, { isPlaying: true, progress: 0.35, audioPulse: 0.6 })).toBe(true);
      expect(mockCtx.arc).toHaveBeenCalled();

      const inspectorCanvas = document.createElement('canvas');
      inspectorCanvas.width = 240;
      inspectorCanvas.height = 240;
      expect(
        renderLabGlyph3DInspector(
          inspectorCanvas,
          glyph,
          { pitch: -0.32, yaw: 0.45 },
          { isPlaying: true, progress: 0.5, audioPulse: 0.4 }
        )
      ).toBe(true);

      const url1 = getCachedGlyphBadgeDataUrl(glyph, 64);
      const url2 = getCachedGlyphBadgeDataUrl(glyph, 64);
      expect(url1).toBe('data:image/png;base64,iVBORw0KGgo=');
      expect(url2).toBe(url1);
    });
  });

  describe('SceneTab Dock + 3D Inspector & VerticalSceneNavigator Badges', () => {
    it('docks the live Glyph on SceneTab, opens the 3D Inspector on click without bubbling to SceneTab, and yields when audioPriorityBlocked', () => {
      const onSelectScene = jest.fn();
      const levelStore = createMasterLevelsStore({ leftDb: -12, rightDb: -11, active: true });
      const glyph = compileLabSceneGlyph(makeScene());

      const { rerender } = render(
        <SceneTab
          variant="source"
          sourceSceneName="Midnight Forge"
          hasContract={true}
          contractSummary="D minor · 120 BPM"
          onSelectScene={onSelectScene}
          sceneGlyph={glyph}
          isPlaying={true}
          playbackProgress={0.25}
          levelSource={levelStore}
          audioPriorityBlocked={false}
          testIdPrefix="left-deck-scene-tab"
        />
      );

      const dock = screen.getByTestId('left-deck-scene-tab-glyph-dock');
      expect(dock.getAttribute('data-audio-yielded')).toBe('false');

      // Clicking the Glyph button opens the 3D Inspector WITHOUT triggering SceneTab's onSelectScene
      fireEvent.click(screen.getByTestId('left-deck-scene-tab-glyph-dock-btn'));
      expect(onSelectScene).not.toHaveBeenCalled();
      expect(screen.getByTestId('left-deck-scene-tab-glyph-inspector')).toBeTruthy();
      expect(screen.getByText('7A Min')).toBeTruthy();
      expect(screen.getByText('4/4')).toBeTruthy();

      // Blocking for audio priority immediately yields animation to 0 FPS and surfaces badge
      rerender(
        <SceneTab
          variant="source"
          sourceSceneName="Midnight Forge"
          hasContract={true}
          contractSummary="D minor · 120 BPM"
          onSelectScene={onSelectScene}
          sceneGlyph={glyph}
          isPlaying={true}
          playbackProgress={0.25}
          levelSource={levelStore}
          audioPriorityBlocked={true}
          testIdPrefix="left-deck-scene-tab"
        />
      );
      expect(screen.getByTestId('left-deck-scene-tab-glyph-dock').getAttribute('data-audio-yielded')).toBe('true');
      expect(screen.getByTestId('left-deck-scene-tab-glyph-audio-priority-badge')).toBeTruthy();

      // Escape closes the 3D Inspector
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('left-deck-scene-tab-glyph-inspector')).toBeNull();
    });

    it('renders 32px left-side Scene & Transition Glyph badges on VerticalSceneNavigator cards', () => {
      const sceneA = makeScene({ id: 'sc-1', displayName: 'Intro Pulse', position: 0 });
      const sceneB = makeScene({ id: 'sc-2', displayName: 'Peak Drop', position: 2 });
      const transitionAB = makeScene({
        id: 'tr-1',
        displayName: 'Riser Bridge',
        position: 1,
        sceneType: 'transition',
        transitionFromSceneId: 'sc-1',
        transitionToSceneId: 'sc-2',
      });

      render(
        <VerticalSceneNavigator
          scenes={[sceneA, transitionAB, sceneB]}
          activeSceneId="sc-1"
          onSceneSwitch={jest.fn()}
          onSceneCreate={jest.fn()}
          testIdPrefix="nav"
        />
      );

      const badgeA = screen.getByTestId('nav-glyph-badge-sc-1');
      const badgeTr = screen.getByTestId('nav-glyph-badge-tr-1');
      const badgeB = screen.getByTestId('nav-glyph-badge-sc-2');

      expect(badgeA.getAttribute('data-glyph-kind')).toBe('scene');
      expect(badgeTr.getAttribute('data-glyph-kind')).toBe('transition');
      expect(badgeB.getAttribute('data-glyph-kind')).toBe('scene');
    });
  });
});
