#!/usr/bin/env python3
# The native-tools smoke (D-868, T4) in the container: install the .deb, start the app as the fixture user (dummy
# device, under Xvfb), then through its API:
#   1. process_audio compress (the bundled ffmpeg's acompressor) on a deterministic tone: the output is a WAV of the
#      same length whose peak is lower (a 4:1 compressor at -20 dBFS on a -3 dBFS tone);
#   2. process_audio gain -6 dB (the bundled Rust sas-audio-tool): the output peak is the input's halved (within 1%).
# It also checks the installed binaries are the payload's (sas-audio-tool answers ping; ffmpeg is n9.1).
# argv[1] = the .deb (mounted). Prints one JSON line; exit 0 on PASS.
import json, math, os, struct, subprocess, sys, time, urllib.request, wave

deb = sys.argv[1]
subprocess.run(["dpkg", "-i", deb], check=True, stdout=subprocess.DEVNULL)
res = "/opt/signals-and-sorcery/resources"
out = {}
ping = subprocess.run([f"{res}/audio-tool/x86_64/sas-audio-tool", "ping"], capture_output=True, text=True)
out["tool_ping"] = json.loads(ping.stdout or "{}").get("status") == "ok"
ver = subprocess.run([f"{res}/ffmpeg/x86_64/ffmpeg", "-hide_banner", "-version"], capture_output=True, text=True)
out["ffmpeg"] = (ver.stdout.split("\n")[0].split(" ")[2] if ver.returncode == 0 else None)

# A 2 s stereo 48 kHz 16-bit tone at -3 dBFS (peak 0.708), readable by the fixture user.
src, rate, n = "/tmp/smoke-in.wav", 48000, 96000
amp = 10 ** (-3 / 20)
with wave.open(src, "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(rate)
    frames = b"".join(struct.pack("<hh", v, v) for v in
                      (int(round(amp * 32767 * math.sin(2 * math.pi * 440 * i / rate))) for i in range(n)))
    w.writeframes(frames)
os.chmod(src, 0o644)

def peak_and_frames(path):
    """A WAV's peak (|x| as a fraction of full scale) and frame count: PCM 16/24/32-bit or IEEE float 32/64."""
    data = open(path, "rb").read()
    if data[:4] not in (b"RIFF", b"RF64") or data[8:12] != b"WAVE":
        raise ValueError(f"{path}: not a WAV")
    pos, fmt, pcm = 12, None, None
    while pos + 8 <= len(data):
        cid, size = data[pos:pos+4], struct.unpack("<I", data[pos+4:pos+8])[0]
        body = data[pos+8:pos+8+size]
        if cid == b"fmt ":
            tag, ch, _, _, _, bits = struct.unpack("<HHIIHH", body[:16])
            if tag == 0xFFFE:
                tag = struct.unpack("<H", body[24:26])[0]
            fmt = (tag, ch, bits)
        elif cid == b"data":
            pcm = body
        pos += 8 + size + (size & 1)
    tag, ch, bits = fmt
    width = bits // 8
    if tag == 3:
        vals = struct.unpack("<%d%s" % (len(pcm) // width, "f" if width == 4 else "d"), pcm); scale = 1.0
    elif width == 3:
        vals = [int.from_bytes(pcm[i:i+3], "little", signed=True) for i in range(0, len(pcm) - 2, 3)]; scale = 8388608.0
    else:
        vals = struct.unpack("<%d%s" % (len(pcm) // width, {2: "h", 4: "i"}[width]), pcm); scale = float(1 << (bits - 1))
    return max(abs(v) for v in vals) / scale, len(pcm) // (width * ch)

in_peak, _ = peak_and_frames(src)
RUN = "/tmp/run-fixture"; os.makedirs(RUN, mode=0o700, exist_ok=True); os.chown(RUN, 1000, 1000)
subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1280x800x24", "-nolisten", "tcp"], stderr=subprocess.DEVNULL); time.sleep(1)
env = {"HOME": "/home/fixture", "XDG_RUNTIME_DIR": RUN, "DISPLAY": ":99", "PATH": "/usr/bin:/bin",
       "SAS_ENGINE_DUMMY_DEVICE": "1", "SAS_API_AUTH": "strict"}
log = open("/out/compress-app.log", "w")
p = subprocess.Popen(["runuser", "-u", "fixture", "--", "env", *[f"{k}={v}" for k, v in env.items()],
                      "/opt/signals-and-sorcery/signals-and-sorcery"],
                     stdout=log, stderr=subprocess.STDOUT, start_new_session=True, cwd="/home/fixture")
door = f"{RUN}/signals-and-sorcery/api.json"
for _ in range(150):
    if os.path.exists(door) or p.poll() is not None: break
    time.sleep(1)
out["door"] = os.path.exists(door)

def call(action, params):
    d = json.load(open(door))
    req = urllib.request.Request(f"http://127.0.0.1:{d['port']}/api/v1/execute", method="POST",
        data=json.dumps({"action": action, "params": params}).encode(),
        headers={"Authorization": f"Bearer {d['token']}", "Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(req, timeout=120).read())

if out["door"]:
    time.sleep(3)
    for name, ops in [("compress", [{"tool": "compress", "params": {"threshold": -20, "ratio": 4}}]),
                      ("gain", [{"tool": "gain", "params": {"db": -6}}])]:
        r = call("process_audio", {"inputPath": src, "operations": ops})
        data = r.get("data") or {}
        dst = (data.get("changes") or {}).get("outputPath") or ""
        ok = r.get("success") is True and data.get("success") is True and os.path.isfile(dst)
        entry = {"ok": ok}
        if ok:
            pk, nf = peak_and_frames(dst)
            entry.update({"peak": round(pk, 4), "frames": nf})
        else:
            entry["answer"] = json.dumps(r)[:400]
        out[name] = entry
try: os.killpg(p.pid, 15)
except OSError: pass
c, g = out.get("compress", {}), out.get("gain", {})
out["in_peak"] = round(in_peak, 4)
passed = (out["tool_ping"] and out["ffmpeg"] == "n9.1-7-gb19b76de55-20261203" and out["door"]
          and c.get("ok") and c.get("frames") == n and c.get("peak", 1) < in_peak - 0.05
          and g.get("ok") and g.get("frames") == n and abs(g.get("peak", 0) - in_peak * 10 ** (-6 / 20)) < 0.01 * in_peak)
out["verdict"] = "PASS" if passed else "FAIL"
print(json.dumps(out)); sys.exit(0 if passed else 1)
