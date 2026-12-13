#!/usr/bin/env python3
"""compare.py <monitor.f32> <reference.wav> [--exact]: the null sink's monitor (float32le stereo 48 kHz) against a
reference WAV, aligned on the first sound. Within one LSB of an integer reference (exact for a float one); --exact
requires every sample to be the reference's value exactly (an integer reference read as v / 2^(bits-1))."""
import struct, sys
mon_path, wav_path = sys.argv[1], sys.argv[2]
exact_only = "--exact" in sys.argv[3:]
mb = open(mon_path, "rb").read()
mon = struct.unpack("<%df" % (len(mb) // 4), mb[: len(mb) // 4 * 4])
b = open(wav_path, "rb").read()
assert b[:4] == b"RIFF" and b[8:12] == b"WAVE"
i, fmt, data = 12, None, None
while i + 8 <= len(b):
    cid, size = b[i:i + 4], struct.unpack("<I", b[i + 4:i + 8])[0]
    body = b[i + 8:i + 8 + size]
    if cid == b"fmt ":
        tag, ch, rate, _, _, bits = struct.unpack("<HHIIHH", body[:16])
        if tag == 0xFFFE: tag = struct.unpack("<H", body[24:26])[0]
        fmt = (tag, ch, rate, bits)
    elif cid == b"data": data = body
    i += 8 + size + (size & 1)
tag, ch, rate, bits = fmt
n = len(data) // (bits // 8)
if tag == 3:
    ref = struct.unpack("<%d%s" % (n, "f" if bits == 32 else "d"), data[: n * bits // 8]); tol = 0.0
elif bits == 16:
    ref = [v / 32768 for v in struct.unpack("<%dh" % n, data[: n * 2])]; tol = 1 / 32768
elif bits == 24:
    ref = [int.from_bytes(data[k:k + 3], "little", signed=True) / 8388608 for k in range(0, n * 3, 3)]; tol = 1 / 8388608
else:
    ref = [v / 2147483648 for v in struct.unpack("<%di" % n, data[: n * 4])]; tol = 1 / 2147483648
print(f"FORMAT render tag={tag} ch={ch} rate={rate} bits={bits}; monitor {len(mon) // 2} frames")
assert ch == 2 and rate == 48000, "the render must be stereo 48 kHz"
first = lambda s: next((k for k, v in enumerate(s) if v != 0.0), None)
g0, r0 = first(mon), first(ref)
if g0 is None: print("MONITOR silent: the device path delivered nothing"); sys.exit(1)
g0 -= g0 % 2; r0 -= r0 % 2
if g0 < r0: print(f"ALIGN the capture starts after the first sound ({g0} < {r0})"); sys.exit(1)
start = g0 - r0
N = min(2 * 2 * rate, len(ref), len(mon) - start)
diffs = [abs(mon[start + k] - ref[k]) for k in range(N)]
worst = max(diffs)
exact = sum(1 for d in diffs if d == 0.0)
peak = max(abs(v) for v in ref[:N])
print(f"COMPARE {N // 2} frames from capture frame {start // 2}: exact {exact}/{N}, max |diff| {worst:.3g} (tolerance {tol:.3g}), render peak {peak:.3f}")
ok = (worst == 0.0 if exact_only else worst <= tol) and peak > 0.1
print("VERDICT " + ("monitor == render" if ok else "MISMATCH"))
sys.exit(0 if ok else 1)
