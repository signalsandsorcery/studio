"""Render acceptance instrumentation: the WAV fmt probe (catches non-PCM
stems before a python-side reader dies mid-seam) and the render_done
acceptance counts (a draft that quietly lost its beds/treatments shows in
one log line)."""
import struct
import wave

from app.worker.render import acceptance_counts, probe_blob_formats, wav_fmt


def _pcm16(path, seconds=0.1, sr=8000):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(b"\x00\x00" * int(seconds * sr))


def _float32(path, sr=8000):
    """Minimal fmt-3 WAV — python's wave module refuses to write these."""
    n = 16
    data = struct.pack("<%df" % n, *([0.0] * n))
    fmt = struct.pack("<HHIIHH", 3, 1, sr, sr * 4, 4, 32)
    body = b"fmt " + struct.pack("<I", len(fmt)) + fmt
    body += b"data" + struct.pack("<I", len(data)) + data
    path.write_bytes(b"RIFF" + struct.pack("<I", 4 + len(body)) + b"WAVE" + body)


def test_wav_fmt_identifies_pcm_float_and_junk(tmp_path):
    _pcm16(tmp_path / "a.wav")
    _float32(tmp_path / "b.wav")
    (tmp_path / "c.wav").write_bytes(b"OggS not a wav at all")
    assert wav_fmt(str(tmp_path / "a.wav")) == "pcm16"
    assert wav_fmt(str(tmp_path / "b.wav")) == "float32"
    assert wav_fmt(str(tmp_path / "c.wav")) == "not-wav"
    assert wav_fmt(str(tmp_path / "missing.wav")) == "not-wav"


def test_probe_counts_and_warns_on_non_pcm(tmp_path, caplog):
    _pcm16(tmp_path / "a.wav")
    _pcm16(tmp_path / "b.wav")
    _float32(tmp_path / "f.wav")
    counts = probe_blob_formats({
        "aa" * 32: str(tmp_path / "a.wav"),
        "bb" * 32: str(tmp_path / "b.wav"),
        "ff" * 32: str(tmp_path / "f.wav"),
    })
    assert counts == {"pcm16": 2, "float32": 1}
    assert any("arranger.blob_fmt ffffffffffff: float32" in r.message
               for r in caplog.records)


def test_acceptance_counts_tally_the_contract():
    contract = {
        "mix": {"stem_pan": {"a": 0.4, "b": 0.0, "c": -0.25}},
        "blocks": [
            {"kind": "section", "lanes": [{}, {}],
             "treatments": [{"type": "lowpass_sweep"}]},
            {"kind": "blend", "lanes": [{}],
             "bed_request": {"seed": 1}, "bed": {"ref": "bed:x"},
             "treatments": [{"type": "crash_wash"}, {"type": "impact_hit"}]},
            {"kind": "section", "lanes": [{}, {}, {}]},
            {"kind": "blend", "lanes": [], "bed_request": {"seed": 2}},
            {"kind": "section", "lanes": []},
        ],
    }
    assert acceptance_counts(contract) == {
        "sections": 3,
        "blends": 2,
        "beds_requested": 2,
        "beds_fulfilled": 1,
        "lanes": 6,
        "treatments": 3,
        "panned_stems": 2,  # zero pans don't count
    }
