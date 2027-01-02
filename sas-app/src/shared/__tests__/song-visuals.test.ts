import {
  checkedBaseAddress,
  checkStoryboard,
  songVisualObjects,
  storyboardAlongArrangement,
  storyboardFromSpans,
  withSongVisuals,
  StoryboardError,
  type Storyboard,
  type StoryboardFilm,
} from '../sasplay/song-visuals';

const SHA = 'ab'.repeat(32);
const film: StoryboardFilm = {
  fileName: 'night-drive-stage-0a1b2c3d.mp4', sha256: SHA, bytes: 1234567, width: 1280, height: 720, durationMs: 96000, gopMs: 1000, mime: 'video/mp4', codecs: 'avc1.64001f',
};
const board = (change: (b: { -readonly [K in keyof Storyboard]: any }) => void = () => undefined): Storyboard => {
  const made = JSON.parse(JSON.stringify({
    version: 1, joinStyle: 'dissolve', films: { film },
    clips: { dawn: { film: 'film', inMs: 4000, outMs: 20000, tailHandleMs: 1500, overflow: 'crossfade-loop', focalPoint: [0.5, 0.4] } },
  }));
  change(made);
  return made;
};
const fault = (b: Storyboard) => {
  try {
    checkStoryboard(b);
  } catch (e) {
    expect(e).toBeInstanceOf(StoryboardError);
    return (e as Error).message;
  }
  return null;
};

describe('a storyboard keeps the rules a published song is checked by', () => {
  it('passes as written', () => expect(fault(board())).toBeNull());

  it('a clip names a film of the song', () => {
    expect(fault(board((b) => (b.clips.dawn.film = 'other')))).toBe('scene "dawn": its film "other" is not one of the song\'s films');
    expect(fault(board((b) => (b.clips.dawn.film = 'constructor')))).toMatch(/is not one of the song's films/);
  });

  it('a clip is at least 100 ms long', () => {
    expect(fault(board((b) => Object.assign(b.clips.dawn, { inMs: 19901, outMs: 20000 })))).toMatch(/at least 100 ms long/);
    expect(fault(board((b) => Object.assign(b.clips.dawn, { inMs: 19900, outMs: 20000 })))).toBeNull();
  });

  it('a clip and its tail end inside the film', () => {
    expect(fault(board((b) => (b.clips.dawn.outMs = 94501)))).toBe('scene "dawn": out 94501 + tail 1500 is past the film\'s end at 96000 ms');
    expect(fault(board((b) => (b.clips.dawn.outMs = 94500)))).toBeNull();
  });

  it('times are whole and not negative; the focal point lies in the picture', () => {
    expect(fault(board((b) => (b.clips.dawn.inMs = 4000.5)))).toMatch(/whole milliseconds/);
    expect(fault(board((b) => (b.clips.dawn.tailHandleMs = -1)))).toMatch(/whole milliseconds/);
    expect(fault(board((b) => (b.clips.dawn.focalPoint = [1.2, 0.5])))).toMatch(/focal point/);
    expect(fault(board((b) => (b.clips.dawn.focalPoint = [0.5])))).toMatch(/focal point/);
    expect(fault(board((b) => (b.clips.dawn.overflow = 'freeze')))).toMatch(/starts again or changes its rate/);
  });

  it('at most 16 films; a file name is plain', () => {
    const many = board((b) => {
      for (let n = 0; n < 16; n++) b.films[`f${n}`] = film;
    });
    expect(fault(many)).toBe('storyboard: 17 films, more than 16');
    expect(fault(board((b) => (b.films.film.fileName = '../x.mp4')))).toMatch(/file name may hold/);
    expect(fault(board((b) => (b.films.film.sha256 = SHA.toUpperCase())))).toMatch(/64 lower-case hex digits/);
    expect(fault(board((b) => (b.clips.dawn.poster = { fileName: 'a b.webp', sha256: SHA })))).toMatch(/plain file name/);
  });
});

describe('where the files will stand', () => {
  it('is an https folder or a path on the song\'s own server', () => {
    expect(checkedBaseAddress(' https://media.example.org/films/ ')).toBe('https://media.example.org/films');
    expect(checkedBaseAddress('visuals')).toBe('visuals');
    expect(checkedBaseAddress('/films/night-drive/')).toBe('/films/night-drive');
  });

  it.each([
    '', '   ', 'http://media.example.org/films', 'ftp://media.example.org/films', 'javascript:alert(1)', '//media.example.org/films',
    'https://user:word@media.example.org/films', 'https://media.example.org/films?x=1', 'https://media.example.org/films#top',
    '../films', 'films/../../x', 'films\\x', 'my films', 'films?x=1', 'file:///tmp/films',
  ])('refuses %j', (given) => {
    expect(() => checkedBaseAddress(given)).toThrow(StoryboardError);
  });
});

describe('the first storyboard for a film cut to the song', () => {
  const scenes = [
    { sceneId: 'dawn', lengthMs: 43146 }, { sceneId: 'dawn', lengthMs: 43146 }, { sceneId: 'road', lengthMs: 43146 }, { sceneId: 'night', lengthMs: 43146 },
  ];

  it('gives each scene the film under its first pass, with film after it as the tail', () => {
    const made = storyboardAlongArrangement('film', { ...film, durationMs: 225512 }, scenes);
    expect(Object.keys(made.clips)).toEqual(['dawn', 'road', 'night']);
    expect(made.clips.dawn).toMatchObject({ inMs: 0, outMs: 43146, tailHandleMs: 2000, overflow: 'crossfade-loop', focalPoint: [0.5, 0.5] });
    expect(made.clips.road).toMatchObject({ inMs: 86292, outMs: 129438 });
    expect(made.clips.night).toMatchObject({ inMs: 129438, outMs: 172584, tailHandleMs: 2000 });
  });

  it('a film that ends early: the last clip is cut at its end with no tail, and later scenes have none', () => {
    const made = storyboardAlongArrangement('film', { ...film, durationMs: 100000 }, scenes);
    expect(Object.keys(made.clips)).toEqual(['dawn', 'road']);
    expect(made.clips.road).toMatchObject({ inMs: 86292, outMs: 100000, tailHandleMs: 0 });
    expect(Object.keys(storyboardAlongArrangement('film', { ...film, durationMs: 86350 }, scenes).clips)).toEqual(['dawn']);
  });

  it('the tail never runs past the film', () => {
    const made = storyboardAlongArrangement('film', { ...film, durationMs: 173000 }, scenes);
    expect(made.clips.night.tailHandleMs).toBe(416);
  });
});

describe('a storyboard from the stretches of a film that lie under the scenes', () => {
  it('a published song of three scenes whose arrangement plays them as A A B C A', () => {
    // each scene is published once; its clip is the film under its first pass in the arrangement
    const spans = [
      { sceneId: 'scene-1', startMs: 0, lengthMs: 43146, madeFor: 'canonical-a' },
      { sceneId: 'scene-2', startMs: 86292, lengthMs: 43146, madeFor: 'canonical-b' },
      { sceneId: 'scene-3', startMs: 129438, lengthMs: 43146, madeFor: 'canonical-c' },
    ];
    const made = storyboardFromSpans('film', { ...film, durationMs: 225512 }, spans);
    expect(made.clips['scene-2']).toEqual({ film: 'film', inMs: 86292, outMs: 129438, tailHandleMs: 2000, overflow: 'crossfade-loop', focalPoint: [0.5, 0.5], madeFor: 'canonical-b' });
    expect(JSON.stringify(songVisualObjects(made, 'visuals'))).not.toContain('madeFor');
  });

  it('refuses a start or a length that is not a whole number of milliseconds, and an empty name of a part', () => {
    expect(() => storyboardFromSpans('film', film, [{ sceneId: 'scene-1', startMs: 0.5, lengthMs: 1000 }])).toThrow(StoryboardError);
    expect(() => storyboardFromSpans('film', film, [{ sceneId: 'scene-1', startMs: 0, lengthMs: 0 }])).toThrow(StoryboardError);
    expect(fault(board((b) => (b.clips.dawn.madeFor = '')))).toMatch(/made for/);
  });
});

describe('the objects a published song carries', () => {
  const full = board((b) => {
    b.clips.dawn.poster = { fileName: 'dawn-poster-11223344.webp', sha256: SHA };
    b.clips.dawn.loop = { fileName: 'dawn-loop-55667788.mp4', sha256: SHA };
    b.films.unused = { ...film, fileName: 'other-stage-99aabbcc.mp4' };
  });

  it('name every file at the base address, and leave out a film no clip uses', () => {
    const made = songVisualObjects(full, 'https://media.example.org/films/');
    expect(made).toEqual({
      song: {
        defaultJoinStyle: 'dissolve',
        stageAssets: {
          film: {
            mime: 'video/mp4', codecs: 'avc1.64001f', width: 1280, height: 720, durationMs: 96000, gopMs: 1000, bytes: 1234567, sha256: SHA,
            uris: ['https://media.example.org/films/night-drive-stage-0a1b2c3d.mp4'],
          },
        },
      },
      scenes: {
        dawn: {
          posterUri: 'https://media.example.org/films/dawn-poster-11223344.webp', posterSha256: SHA,
          nodeLoopUri: 'https://media.example.org/films/dawn-loop-55667788.mp4', nodeLoopSha256: SHA,
          focalPoint: [0.5, 0.4],
          stage: { asset: 'film', inMs: 4000, outMs: 20000, tailHandleMs: 1500, overflow: 'crossfade-loop' },
        },
      },
    });
  });

  it('a storyboard without clips gives no extension at all', () => {
    expect(songVisualObjects(board((b) => (b.clips = {})), 'visuals')).toBeNull();
  });

  it('a faulty storyboard or address is refused, never written', () => {
    expect(() => songVisualObjects(board((b) => (b.clips.dawn.outMs = 99999)), 'visuals')).toThrow(StoryboardError);
    expect(() => songVisualObjects(full, 'http://media.example.org')).toThrow(StoryboardError);
  });
});

describe('a published manifest with its pictures', () => {
  const objects = songVisualObjects(
    board((b) => {
      b.clips['scene-2'] = { ...b.clips.dawn, inMs: 20000, outMs: 40000 };
      b.clips['scene-1'] = b.clips.dawn;
      delete b.clips.dawn;
      b.films.second = { ...film, fileName: 'second-stage-99aabbcc.mp4' };
      b.clips['scene-9'] = { ...b.clips['scene-1'], film: 'second' };
    }),
    'visuals'
  )!;
  const v3 = { proposalVersion: 3, song: { id: 's', scenes: { 'scene-1': { asset: 'clip-scene-1' }, 'scene-2': { asset: 'clip-scene-2' }, 'scene-3': { asset: 'clip-scene-3' } } } };
  const v1 = { protocolVersion: '1.0.0', extensionsUsed: ['runepact.rational_ticks.v1'], nodes: [{ id: 'scene-1', lengthTicks: 1 }, { id: 'scene-2', lengthTicks: 2 }] };

  it('scenes by id: the song\'s object, each scene\'s object, and the name in extensionsUsed', () => {
    const { manifest, leftOut } = withSongVisuals(v3, objects) as { manifest: any; leftOut: string[] };
    expect(leftOut).toEqual(['scene-9']);
    expect(manifest.extensionsUsed).toEqual(['runepact.visual.v1']);
    expect(Object.keys(manifest['runepact.visual.v1'].stageAssets)).toEqual(['film']); // the film of the clip that was left out is not named
    expect(manifest.song.scenes['scene-1']).toEqual({ asset: 'clip-scene-1', 'runepact.visual.v1': objects.scenes['scene-1'] });
    expect(manifest.song.scenes['scene-2']['runepact.visual.v1'].stage.inMs).toBe(20000);
    expect(manifest.song.scenes['scene-3']).toEqual({ asset: 'clip-scene-3' });
    expect(manifest.song.id).toBe('s');
    expect(JSON.stringify(v3)).not.toContain('runepact.visual.v1'); // what was given is not changed
  });

  it('a list of nodes: the same, and a list of extensions is added to, once', () => {
    const { manifest } = withSongVisuals(v1, objects) as { manifest: any };
    expect(manifest.extensionsUsed).toEqual(['runepact.rational_ticks.v1', 'runepact.visual.v1']);
    expect(manifest.nodes.map((node: Record<string, unknown>) => Object.keys(node))).toEqual([['id', 'lengthTicks', 'runepact.visual.v1'], ['id', 'lengthTicks', 'runepact.visual.v1']]);
    expect(withSongVisuals(manifest, objects).manifest.extensionsUsed).toEqual(['runepact.rational_ticks.v1', 'runepact.visual.v1']);
  });

  it('no pictures, or none that fits a scene of the song: the very manifest that was given', () => {
    expect(withSongVisuals(v3, null)).toEqual({ manifest: v3, leftOut: [] });
    expect(withSongVisuals(v3, null).manifest).toBe(v3);
    const elsewhere = { song: objects.song, scenes: { 'scene-9': objects.scenes['scene-9'] } };
    const made = withSongVisuals(v3, elsewhere);
    expect(made.manifest).toBe(v3);
    expect(made.leftOut).toEqual(['scene-9']);
    expect(withSongVisuals({ protocolVersion: '1.0.0', nodes: [{ id: 'constructor' }] }, elsewhere).manifest).not.toHaveProperty('extensionsUsed');
  });
});
