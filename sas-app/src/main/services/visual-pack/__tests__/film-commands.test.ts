import {
  codecsFor,
  filmFactsFrom,
  h264EncodersFrom,
  loopArgs,
  posterArgs,
  posterKindFrom,
  squareFilter,
  stageArgs,
} from '../film-commands';

const REPORT = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'in.mov':
  Metadata:
    major_brand     : qt
  Duration: 00:03:45.51, start: 0.000000, bitrate: 8123 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1920x1080 [SAR 1:1 DAR 16:9], 7990 kb/s, 29.97 fps, 29.97 tbr, 30k tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 128 kb/s (default)
At least one output file must be specified`;

describe('what ffmpeg says of a film', () => {
  it('size, length, rate, codec and whether it has sound', () => {
    expect(filmFactsFrom(REPORT)).toEqual({ width: 1920, height: 1080, durationMs: 225510, fps: 29.97, videoCodec: 'h264', videoProfile: 'High', hasSound: true });
    expect(filmFactsFrom(REPORT.replace('h264 (High)', 'h264 (Constrained Baseline)'))).toMatchObject({ videoProfile: 'Constrained Baseline' });
    expect(filmFactsFrom(REPORT.replace('h264 (High) (avc1 / 0x31637661)', 'mpeg4 (mp4v / 0x7634706D)'))).toMatchObject({ videoCodec: 'mpeg4', videoProfile: null, width: 1920 });
  });

  it('the size is not taken from the codec tag', () => {
    const silent = REPORT.split('\n').filter((line) => !line.includes('Audio:')).join('\n').replace('1920x1080 [SAR 1:1 DAR 16:9]', '640x360');
    expect(filmFactsFrom(silent)).toMatchObject({ width: 640, height: 360, hasSound: false });
  });

  it('a phone film stored on its side is reported upright', () => {
    const turned = `${REPORT}\n    Side data:\n      displaymatrix: rotation of -90.00 degrees`;
    expect(filmFactsFrom(turned)).toMatchObject({ width: 1080, height: 1920 });
  });

  it('a sound file, a still without length and nonsense are not films', () => {
    expect(filmFactsFrom(REPORT.split('\n').filter((line) => !line.includes('Video:')).join('\n'))).toBeNull();
    expect(filmFactsFrom(REPORT.replace('Duration: 00:03:45.51', 'Duration: N/A'))).toBeNull();
    expect(filmFactsFrom('in.txt: Invalid data found when processing input')).toBeNull();
  });
});

const ENCODERS = ` V....D libx264              libx264 H.264 / AVC
 V....D libopenh264          OpenH264 H.264
 V....D h264_videotoolbox    VideoToolbox H.264 Encoder (codec h264)
 V....D libwebp_anim         libwebp WebP image (codec webp)
 V....D libwebp              libwebp WebP image (codec webp)
 A....D aac                  AAC (Advanced Audio Coding)`;

describe('what this ffmpeg can write', () => {
  it('x264 first, then the system\'s own encoder, then OpenH264; never one that needs a maker\'s hardware', () => {
    expect(h264EncodersFrom(ENCODERS)).toEqual(['libx264', 'h264_videotoolbox', 'libopenh264']);
    const windows = [' V....D libopenh264          OpenH264 H.264', ' V....D h264_amf             AMD AMF H.264 Encoder', ' V....D h264_mf              H264 via MediaFoundation',
      ' V....D h264_nvenc           NVIDIA NVENC H.264 encoder', ' V..... h264_qsv             H.264 (Intel Quick Sync Video acceleration)',
      ' V....D h264_vaapi           H.264/AVC (VAAPI)', ' V..... h264_v4l2m2m         V4L2 mem2mem H.264 encoder wrapper'].join('\n');
    expect(h264EncodersFrom(windows)).toEqual(['h264_mf', 'libopenh264']);
    expect(h264EncodersFrom(' A....D pcm_f32le            PCM 32-bit floating point little-endian')).toEqual([]);
    expect(h264EncodersFrom(' V....D libx264rgb           libx264 RGB')).toEqual([]);
  });

  it('stills are WebP where it is built in, else JPEG', () => {
    expect(posterKindFrom(ENCODERS)).toBe('webp');
    expect(posterKindFrom(ENCODERS.replace(/^.*libwebp {2}.*$/m, ''))).toBe('jpg');
  });
});

describe('the commands', () => {
  const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it('the stage film has no sound, one key frame a second, the index in front and never more than 1280x720', () => {
    const args = stageArgs('/in/a film.mov', '/out/x.mp4', 'libx264');
    expect(args).toEqual(expect.arrayContaining(['-an', '-sn', '-nostdin', '-y']));
    expect(after(args, '-i')).toBe('/in/a film.mov');
    expect(after(args, '-map')).toBe('0:v:0');
    expect([after(args, '-r'), after(args, '-g'), after(args, '-keyint_min'), after(args, '-sc_threshold')]).toEqual(['24', '24', '24', '0']);
    expect([after(args, '-c:v'), after(args, '-profile:v'), after(args, '-pix_fmt'), after(args, '-movflags')]).toEqual(['libx264', 'high', 'yuv420p', '+faststart']);
    expect(after(args, '-vf')).toBe("scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1");
    expect(args[args.length - 1]).toBe('/out/x.mp4');
    expect(args.indexOf('-an')).toBeGreaterThan(args.indexOf('-i'));
  });

  it('every encoder gets the same key frame distance', () => {
    for (const encoder of ['libx264', 'h264_videotoolbox', 'h264_mf', 'libopenh264'] as const) {
      const args = stageArgs('in.mp4', 'out.mp4', encoder);
      expect([after(args, '-c:v'), after(args, '-g'), after(args, '-keyint_min')]).toEqual([encoder, '24', '24']);
    }
    // a second of film has a most: x264 by quality under a cap, the others by a rate under the same cap
    const x264 = stageArgs('in.mp4', 'out.mp4', 'libx264');
    expect([after(x264, '-crf'), after(x264, '-maxrate'), after(x264, '-bufsize'), x264.includes('-b:v')]).toEqual(['23', '3500k', '7000k', false]);
    for (const encoder of ['h264_videotoolbox', 'h264_mf', 'libopenh264'] as const) {
      const args = stageArgs('in.mp4', 'out.mp4', encoder);
      expect([after(args, '-b:v'), after(args, '-maxrate'), after(args, '-bufsize'), args.includes('-crf')]).toEqual(['3000k', '3500k', '7000k', false]);
    }
    expect(after(loopArgs('s.mp4', 'l.mp4', { inMs: 0, outMs: 3000, focalPoint: [0.5, 0.5] }, 'libopenh264'), '-maxrate')).toBe('400k');
    // the system's encoder on Windows refuses a profile by name
    expect(after(stageArgs('in.mp4', 'out.mp4', 'h264_mf'), '-profile:v')).toBe('100');
    expect(after(stageArgs('in.mp4', 'out.mp4', 'h264_videotoolbox'), '-profile:v')).toBe('high');
  });

  it('a loop is the start of the clip, at most 2.5 s, square around the focal point', () => {
    const clip = { inMs: 4000, outMs: 20000, focalPoint: [0.25, 1] as const };
    const args = loopArgs('stage.mp4', 'loop.mp4', clip, 'libx264');
    expect([after(args, '-ss'), after(args, '-t')]).toEqual(['4.000', '2.500']);
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(after(args, '-vf')).toBe("crop='min(iw,ih)':'min(iw,ih)':'max(0,min(iw-min(iw,ih),iw*0.2500-min(iw,ih)/2))':'max(0,min(ih-min(iw,ih),ih*1.0000-min(iw,ih)/2))',scale=256:256,setsar=1");
    expect(after(loopArgs('stage.mp4', 'loop.mp4', { ...clip, outMs: 4800 }, 'libx264'), '-t')).toBe('0.800');
  });

  it('a still is one frame a quarter second into the clip, sooner in a very short one', () => {
    const clip = { inMs: 4000, outMs: 20000, focalPoint: [0.5, 0.5] as const };
    const args = posterArgs('stage.mp4', 'p.webp', clip, 'webp');
    expect([after(args, '-ss'), after(args, '-frames:v'), after(args, '-c:v')]).toEqual(['4.250', '1', 'libwebp']);
    expect(after(posterArgs('stage.mp4', 'p.webp', { ...clip, outMs: 4400 }, 'webp'), '-ss')).toBe('4.100');
    expect(after(posterArgs('stage.mp4', 'p.jpg', clip, 'jpg'), '-c:v')).toBe('mjpeg');
  });

  it('a focal point outside the picture is held at its edge', () => {
    expect(squareFilter([-1, 2])).toContain("iw*0.0000-min(iw,ih)/2))':'max(0,min(ih-min(iw,ih),ih*1.0000-min(iw,ih)/2))'");
  });

  it('the codecs word follows the profile the encoder wrote and the size', () => {
    expect(codecsFor('High', 1280, 720)).toBe('avc1.64001f');
    expect(codecsFor('High', 1920, 1080)).toBe('avc1.640028');
    expect(codecsFor('Constrained Baseline', 1280, 720)).toBe('avc1.42e01f');
    expect(codecsFor('Baseline', 640, 360)).toBe('avc1.42001f');
    expect(codecsFor('Main', 1280, 720)).toBe('avc1.4d001f');
    expect(codecsFor(null, 1280, 720)).toBe('avc1.64001f');
  });
});
