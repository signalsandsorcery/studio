#!/usr/bin/env python3
"""rf-1 rhythm features: REFERENCE implementation (S-010, the executable Appendix A).

This is the spec sas-engine ports to `sas-audio-tool rhythm` (C++). A C++ build
must match this output to +-0.002 per field on the same input (the parity_*.sh
precedent). Only numpy and stdlib: no librosa/scipy/soundfile.

Usage:
  S-010-rf1-reference.py WAV --bpm 104 --qn-per-bar 4 --bars 8   → one JSON line
  S-010-rf1-reference.py WAV --bpm 104                          → bars from the file length
  S-010-rf1-reference.py --synth OUT_DIR                        → the 4 synthetic fixtures + expected.json

Stems are frozen scene renders: bar 1's downbeat is sample 0, and the grid is
EXACT (project bpm + the scene's meter + the scene's bars). Nothing here tracks
beats or tempo.
"""
import argparse
import json
import math
import os
import struct
import sys

import numpy as np

VERSION = 'rf-1'
N_FFT = 2048
HOP = 256
LOW_HZ = (30.0, 150.0)
TONAL_HZ = (150.0, 4000.0)
ONSET_MEDIAN_HALF = 8        # frames each side for the adaptive threshold
ONSET_PEAK_HALF = 3          # frames each side for the local-maximum test
ONSET_MULT = 1.5
ONSET_FLOOR_OF_MAX = 0.10
ONSET_MIN_GAP_S = 0.030
GRID_TOL_S = 0.030
KICK_WINDOW_S = 0.080
KICK_OVER_MEDIAN = 8.0       # ~9 dB over the loop's median low-band level
KICK_MIN_LOW_SHARE = 0.04
ACTIVITY_RANGE_DB = 30.0


class InsufficientSignal(Exception):
    pass


# ---------------------------------------------------------------------------
# WAV I/O (RIFF chunk walk; PCM 16/24/32 and float32, incl. WAVE_FORMAT_EXTENSIBLE)
# ---------------------------------------------------------------------------

def read_wav(path):
    with open(path, 'rb') as f:
        data = f.read()
    if data[:4] != b'RIFF' or data[8:12] != b'WAVE':
        raise ValueError('not a RIFF/WAVE file')
    pos, fmt, pcm = 12, None, None
    while pos + 8 <= len(data):
        cid = data[pos:pos + 4]
        size = struct.unpack('<I', data[pos + 4:pos + 8])[0]
        body = data[pos + 8:pos + 8 + size]
        if cid == b'fmt ':
            tag, ch, sr, _, _, bits = struct.unpack('<HHIIHH', body[:16])
            if tag == 0xFFFE and len(body) >= 26:
                tag = struct.unpack('<H', body[24:26])[0]  # SubFormat GUID's first 2 bytes
            fmt = (tag, ch, sr, bits)
        elif cid == b'data':
            pcm = body
        pos += 8 + size + (size & 1)
    if fmt is None or pcm is None:
        raise ValueError('missing fmt/data chunk')
    tag, ch, sr, bits = fmt
    if tag == 3 and bits == 32:
        x = np.frombuffer(pcm[: len(pcm) // 4 * 4], '<f4').astype(np.float64)
    elif tag == 1 and bits == 16:
        x = np.frombuffer(pcm[: len(pcm) // 2 * 2], '<i2').astype(np.float64) / 32768.0
    elif tag == 1 and bits == 24:
        b = np.frombuffer(pcm[: len(pcm) // 3 * 3], np.uint8).reshape(-1, 3).astype(np.int32)
        v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
        v = np.where(v >= 1 << 23, v - (1 << 24), v)
        x = v.astype(np.float64) / float(1 << 23)
    elif tag == 1 and bits == 32:
        x = np.frombuffer(pcm[: len(pcm) // 4 * 4], '<i4').astype(np.float64) / float(1 << 31)
    else:
        raise ValueError(f'unsupported WAV format tag={tag} bits={bits}')
    x = x[: len(x) // ch * ch].reshape(-1, ch)
    return x.mean(axis=1), sr  # MONO SUM = channel mean


def write_wav24(path, y, sr):
    y = np.clip(y, -1.0, 1.0 - 1.0 / (1 << 23))
    v = np.round(y * (1 << 23)).astype(np.int32)
    v = np.where(v < 0, v + (1 << 24), v).astype(np.uint32)
    raw = np.stack([(v & 0xFF), (v >> 8) & 0xFF, (v >> 16) & 0xFF], axis=1).astype(np.uint8).tobytes()
    with open(path, 'wb') as f:
        f.write(b'RIFF' + struct.pack('<I', 36 + len(raw)) + b'WAVE')
        f.write(b'fmt ' + struct.pack('<IHHIIHH', 16, 1, 1, sr, sr * 3, 3, 24))
        f.write(b'data' + struct.pack('<I', len(raw)) + raw)


# ---------------------------------------------------------------------------
# Features
# ---------------------------------------------------------------------------

def features(y, sr, bpm, qn_per_bar=4, bars=None):
    """rf-1 feature dict for a mono signal on the known grid."""
    y = np.asarray(y, dtype=np.float64)
    rms = float(np.sqrt(np.mean(y ** 2))) if len(y) else 0.0
    peak = float(np.max(np.abs(y))) if len(y) else 0.0
    if peak == 0.0 or rms < 1e-9:
        raise InsufficientSignal('silent input')
    spb = 60.0 / bpm                              # seconds per quarter note
    if bars is None:
        bars = max(1, int(round(len(y) / sr / spb / qn_per_bar)))
    beats = bars * qn_per_bar                     # quarter-note beats
    slots_per_bar = qn_per_bar * 4                # 16ths
    slots = bars * slots_per_bar

    # STFT: symmetric Hann, 2048 / 256, over the signal with N_FFT zeros PREPENDED and
    # APPENDED (so a hit at sample 0 — the downbeat — has silent frames before it and
    # is picked like any other onset). Frame time = window CENTRE in the ORIGINAL
    # timeline: t_i = (i*HOP - N_FFT/2) / sr (negative for pre-roll frames).
    dur = len(y) / sr
    y_pad = np.concatenate([np.zeros(N_FFT), y, np.zeros(N_FFT)])
    frames = 1 + (len(y_pad) - N_FFT) // HOP
    idx = np.arange(N_FFT)[None, :] + HOP * np.arange(frames)[:, None]
    win = np.hanning(N_FFT)
    mag = np.abs(np.fft.rfft(y_pad[idx] * win, axis=1))
    freqs = np.arange(mag.shape[1]) * sr / N_FFT
    t = (np.arange(frames) * HOP - N_FFT / 2.0) / sr
    # Onset-strength time: log compression fires as soon as a hit ENTERS the window,
    # i.e. during frame i's newest hop, original samples [(i-1)*HOP, i*HOP). Flux-based
    # measures (onsets, per-16th strength) use the START of that hop — no centre bias.
    t_flux = (np.arange(frames) - 1) * HOP / sr
    inside = (t >= 0.0) & (t < dur)   # frames centred inside the audio
    power = mag ** 2

    # Onset strength: mean positive log-magnitude difference (global max normalisation).
    logm = np.log1p(1000.0 * mag / (mag.max() + 1e-12))
    flux = np.zeros(frames)
    if frames > 1:
        flux[1:] = np.maximum(0.0, logm[1:] - logm[:-1]).mean(axis=1)
    fmax = flux.max()
    onsets = []
    last = -1e9
    for i in range(1, frames):
        lo, hi = max(0, i - ONSET_MEDIAN_HALF), min(frames, i + ONSET_MEDIAN_HALF + 1)
        if flux[i] <= ONSET_MULT * np.median(flux[lo:hi]) + 1e-4:
            continue
        if flux[i] != flux[max(0, i - ONSET_PEAK_HALF):i + ONSET_PEAK_HALF + 1].max():
            continue
        if flux[i] <= ONSET_FLOOR_OF_MAX * fmax:
            continue
        if t_flux[i] - last >= ONSET_MIN_GAP_S:
            onsets.append(t_flux[i])
            last = t_flux[i]
    onsets = np.array(onsets)

    def grid_share(step_qn):
        if len(onsets) == 0:
            return 0.0
        period = spb * step_qn
        phase = np.mod(onsets / period, 1.0)
        dist = np.minimum(phase, 1.0 - phase) * period
        return float(np.mean(dist <= GRID_TOL_S))

    # Per-16th energy (activity, concentration, downbeat share).
    edges = np.floor(np.arange(slots + 1) * (spb / 4.0) * sr).astype(np.int64)
    e16 = np.zeros(slots)
    for k in range(slots):
        a, b = int(edges[k]), int(max(edges[k] + 1, edges[k + 1]))
        if a < len(y):
            seg = y[a:min(b, len(y))]
            e16[k] = float(np.mean(seg ** 2)) if len(seg) else 0.0
    e_db = 10.0 * np.log10(e16 + 1e-12)
    activity = float(np.mean(e_db >= e_db.max() - ACTIVITY_RANGE_DB))
    beat_e = e16.reshape(beats, 4).sum(axis=1)
    total_e = beat_e.sum()
    if total_e > 0 and beats > 2:
        top2 = np.sort(beat_e)[::-1][:2].sum() / total_e
        concentration = float((top2 - 2.0 / beats) / (1.0 - 2.0 / beats))
    else:
        concentration = 0.0
    downbeat_share = float(beat_e[0] / total_e) if total_e > 0 else 0.0

    # Low band (kick).
    low_mask = (freqs >= LOW_HZ[0]) & (freqs <= LOW_HZ[1])
    e_low = power[:, low_mask].sum(axis=1)
    e_all = power.sum(axis=1)
    low_share = float(e_low.sum() / (e_all.sum() + 1e-12))
    if low_share >= KICK_MIN_LOW_SHARE:
        ref = float(np.median(e_low[inside])) + 1e-12
        flags = np.zeros(beats, dtype=bool)
        for b in range(beats):
            m = (t >= b * spb) & (t <= b * spb + KICK_WINDOW_S)
            flags[b] = bool(m.any() and e_low[m].max() > KICK_OVER_MEDIAN * ref)
        kick_downbeat = float(np.mean(flags.reshape(bars, qn_per_bar)[:, 0]))
        kick_beats = float(np.mean(flags))
    else:
        kick_downbeat = kick_beats = 0.0

    # Regularity: per-16th max onset strength, one row per bar, mean off-diagonal cosine.
    fl16 = np.zeros(slots)
    for k in range(slots):
        m = np.abs(t_flux - k * spb / 4.0) <= GRID_TOL_S
        if m.any():
            fl16[k] = flux[m].max()

    def mean_cos(rows):
        n = np.linalg.norm(rows, axis=1, keepdims=True)
        r = np.divide(rows, n, out=np.zeros_like(rows), where=n > 0)
        c = r @ r.T
        k = rows.shape[0]
        return float((c.sum() - np.trace(c)) / (k * (k - 1)))

    if bars >= 2:
        regularity = mean_cos(fl16.reshape(bars, slots_per_bar))
    elif slots_per_bar % 2 == 0:
        regularity = mean_cos(fl16.reshape(2, slots_per_bar // 2))
    else:
        regularity = 0.0

    # Tonal guard: 1 - mean spectral flatness over 150 Hz - 4 kHz on ACTIVE frames
    # (band energy >= 1e-6 x the loudest frame's band energy).
    tonal_mask = (freqs >= TONAL_HZ[0]) & (freqs <= TONAL_HZ[1])
    p = power[:, tonal_mask] + 1e-12
    band_e = p.sum(axis=1)
    active = band_e >= 1e-6 * band_e.max()
    flat = np.exp(np.mean(np.log(p[active]), axis=1)) / np.mean(p[active], axis=1)
    tonal = float(1.0 - np.mean(flat))

    out = {
        'v': VERSION,
        'low_share': low_share,
        'kick_downbeat': kick_downbeat,
        'kick_beats': kick_beats,
        'onset_density': float(len(onsets) / beats),
        'grid_16': grid_share(0.25),
        'grid_8': grid_share(0.5),
        'grid_beat': grid_share(1.0),
        'regularity': regularity,
        'activity': activity,
        'concentration': concentration,
        'downbeat_share': downbeat_share,
        'tonal': tonal,
        'rms_dbfs': 20.0 * math.log10(rms + 1e-12),
        'crest_db': 20.0 * math.log10((peak + 1e-12) / (rms + 1e-12)),
    }
    return {k: (round(v, 3) if isinstance(v, float) else v) for k, v in out.items()}


# ---------------------------------------------------------------------------
# Synthetic fixtures (deterministic; the S2 smoke inputs)
# ---------------------------------------------------------------------------

SYNTH_SR = 48000
SYNTH_BPM = 120.0


def _kick(sr, n):
    tt = np.arange(n) / sr
    f = 50.0 + 90.0 * np.exp(-tt * 30.0)
    return np.sin(2 * np.pi * np.cumsum(f) / sr) * np.exp(-tt * 9.0)


def _noise_hit(sr, n, decay, seed, hp=True):
    rng = np.random.default_rng(seed)
    x = rng.standard_normal(n)
    if hp:
        x = np.diff(x, prepend=0.0)  # crude high-pass: hats/snare air
    return x * np.exp(-np.arange(n) / sr * decay) * 0.5


def synth_fixtures():
    """name → (mono signal, bars). 120 bpm, 4/4, 48 kHz, 2 bars each."""
    sr, spb, bars = SYNTH_SR, 60.0 / SYNTH_BPM, 2
    n = int(round(bars * 4 * spb * sr))
    s16 = spb / 4.0

    def place(buf, at_s, hit):
        a = int(round(at_s * sr))
        b = min(n, a + len(hit))
        if a < n:
            buf[a:b] += hit[: b - a]

    fixtures = {}
    # 1. four-on-the-floor kick + 8th hats (foundation).
    y = np.zeros(n)
    for beat in range(bars * 4):
        place(y, beat * spb, 0.8 * _kick(sr, int(0.35 * sr)))
    for e in range(bars * 8):
        place(y, e * spb / 2, 0.25 * _noise_hit(sr, int(0.05 * sr), 60.0, 100 + e))
    fixtures['kick_hat_groove'] = (y, bars)
    # 2. one crash on the downbeat, then silence (fx accent).
    y = np.zeros(n)
    place(y, 0.0, 0.9 * _noise_hit(sr, int(1.2 * sr), 4.0, 7))
    fixtures['downbeat_crash'] = (y, bars)
    # 3. 16th hats, no low end (groove top).
    y = np.zeros(n)
    for k in range(bars * 16):
        place(y, k * s16, (0.35 if k % 4 == 0 else 0.2) * _noise_hit(sr, int(0.04 * sr), 90.0, 300 + k))
    fixtures['hats_16ths'] = (y, bars)
    # 4. sparse, off-grid percussion (perc texture): 5 hits per bar at irregular times.
    y = np.zeros(n)
    offsets = [0.07, 0.61, 1.13, 1.52, 1.83]  # in beats; deliberately off the 16th grid
    for bar in range(bars):
        for j, off in enumerate(offsets):
            place(y, (bar * 4 + off + 0.13 * bar) * spb,
                  0.4 * _noise_hit(sr, int(0.12 * sr), 25.0, 500 + 10 * bar + j, hp=False))
    fixtures['sparse_perc'] = (y, bars)
    return fixtures


def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument('wav', nargs='?')
    ap.add_argument('--bpm', type=float)
    ap.add_argument('--qn-per-bar', type=int, default=4)
    ap.add_argument('--bars', type=int)
    ap.add_argument('--synth', metavar='OUT_DIR')
    a = ap.parse_args(argv)
    if a.synth:
        os.makedirs(a.synth, exist_ok=True)
        expected = {}
        for name, (y, bars) in synth_fixtures().items():
            path = os.path.join(a.synth, f'{name}.wav')
            write_wav24(path, y / max(1.0, np.max(np.abs(y)) / 0.9), SYNTH_SR)
            yy, sr = read_wav(path)  # features of the WRITTEN file (24-bit quantised)
            expected[name] = {'bpm': SYNTH_BPM, 'qn_per_bar': 4, 'bars': bars,
                              'features': features(yy, sr, SYNTH_BPM, 4, bars)}
        with open(os.path.join(a.synth, 'expected.json'), 'w') as f:
            json.dump(expected, f, indent=1, sort_keys=True)
            f.write('\n')
        print(json.dumps({k: v['features'] for k, v in expected.items()}, indent=1))
        return 0
    if not a.wav or not a.bpm:
        ap.error('WAV and --bpm are required (or --synth OUT_DIR)')
    y, sr = read_wav(a.wav)
    try:
        f = features(y, sr, a.bpm, a.qn_per_bar, a.bars)
    except InsufficientSignal as exc:
        print(json.dumps({'type': 'error', 'code': 'INSUFFICIENT_SIGNAL', 'message': str(exc),
                          'severity': 'fatal'}), file=sys.stderr)
        return 1
    print(json.dumps({'type': 'rhythm', 'success': True, **f}, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
