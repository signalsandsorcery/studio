"""Scenario for an already-owned Windows packaged-smoke session.

The runner supplies authenticated tool calls, the synthetic audio endpoint,
owned-window observation, and a fresh owned app session. Importing this module
does not discover processes, open a device, install anything or start Studio.
"""

from contextlib import contextmanager
from dataclasses import dataclass
from math import isfinite, sqrt
from pathlib import Path
import re
import struct
import time
from typing import Callable, Sequence
from uuid import UUID
import wave


class SmokeFailure(RuntimeError):
    pass


@dataclass(frozen=True)
class OwnedSession:
    pid: int
    installer_sha256: str
    call: Callable[[str, dict], dict]


def require(condition, reason):
    if not condition:
        raise SmokeFailure(reason)


def same_id(actual, expected, reason):
    require(actual == expected, reason)


def tool(session, action, **params):
    # The existing packaged smoke's strict call(action, params) raises on a
    # refused action and returns the successful response's changes.
    changes = session.call(action, params)
    require(isinstance(changes, dict), f"{action} returned no changes object")
    return changes


class Win32EditorWindows:
    def __init__(self):
        import ctypes
        from ctypes import wintypes

        self.user32 = u = ctypes.WinDLL("user32", use_last_error=True)
        self.byref = ctypes.byref
        self.dword = wintypes.DWORD
        u.FindWindowW.restype = wintypes.HWND
        u.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        u.IsWindow.argtypes = u.IsWindowVisible.argtypes = [wintypes.HWND]
        u.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        u.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]

    def find(self):
        return self.user32.FindWindowW("SummonerEditor", None)

    def pid(self, hwnd):
        pid = self.dword()
        self.user32.GetWindowThreadProcessId(hwnd, self.byref(pid))
        return pid.value

    def visible(self, hwnd):
        return self.user32.IsWindowVisible(hwnd)

    def exists(self, hwnd):
        return self.user32.IsWindow(hwnd)

    def close(self, hwnd):
        return self.user32.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE


def ready_child_pid(call):
    host = call("plugin_host_status", {})
    require(isinstance(host, dict), "plugin host status unavailable")
    pid = host.get("pid")
    require(host.get("available") is True and host.get("state") == "up"
            and type(pid) is int and pid > 0, "no ready child PID")
    return pid


@contextmanager
def owned_editor_window(call, windows=None, *, clock=time.monotonic, sleep=time.sleep):
    """Own only the visible editor of the child reported by this app's API."""
    child = ready_child_pid(call)
    if windows is None:
        windows = Win32EditorWindows()

    def verify_window(hwnd):
        same_id(windows.pid(hwnd), child, "editor belongs to a different PID")

    deadline = clock() + 20
    while True:
        hwnd = windows.find()
        if hwnd:
            verify_window(hwnd)
            if windows.visible(hwnd):
                break
        require(clock() < deadline, "no visible owned editor window")
        sleep(0.25)

    same_id(ready_child_pid(call), child, "plugin host changed before editor use")
    verify_window(hwnd)
    try:
        yield child
    finally:
        if windows.exists(hwnd):
            same_id(ready_child_pid(call), child, "plugin host changed before editor close")
            verify_window(hwnd)
            require(windows.close(hwnd), "could not send owned editor close")
            deadline = clock() + 15
            while windows.exists(hwnd):
                verify_window(hwnd)
                require(clock() < deadline, "owned editor window did not close")
                sleep(0.25)


def verify_owner(session, sha256, previous_pid=None):
    require(
        type(session.pid) is int and session.pid > 0 and session.pid != previous_pid,
        "expected a new owned app process",
    )
    same_id(session.installer_sha256, sha256, "owned app does not match installer")


def verify_project(session, project_id, project):
    status = tool(session, "project_get_status")
    require(status.get("bound") is True and status.get("readOnly") is not True, "project not writable")
    same_id(status.get("projectId"), project_id, "unexpected bound project")
    path = status.get("path")
    require(isinstance(path, str) and Path(path).is_absolute() and Path(path).resolve() == project,
            "unexpected bound project path")
    return status


def recorded_count(session, track_id):
    rows = tool(session, "recording_tracks").get("tracks")
    require(isinstance(rows, list), "recording track list unavailable")
    matches = [row for row in rows if row.get("trackId") == track_id]
    require(len(matches) == 1, "recording track identity absent or ambiguous")
    count = matches[0].get("recordedClips")
    require(type(count) is int and count >= 0, "invalid recorded clip count")
    return count


def verify_pcm(expected: Sequence[float], actual: Sequence[float], what: str) -> float:
    # Runner supplies aligned mono, normalized PCM for the same marked segment.
    require(len(expected) == len(actual) and len(actual) >= 4_800, f"{what}: incomplete PCM")
    require(all(isfinite(x) and abs(x) <= 1 for x in expected), f"{what}: invalid reference PCM")
    require(all(isfinite(x) and abs(x) <= 1 for x in actual), f"{what}: invalid PCM")
    mean_ref = sum(expected) / len(expected)
    mean_pcm = sum(actual) / len(actual)
    ref_energy = pcm_energy = dot = 0.0
    for x, y in zip(expected, actual):
        x -= mean_ref
        y -= mean_pcm
        ref_energy += x * x
        pcm_energy += y * y
        dot += x * y
    require(ref_energy > 0 and pcm_energy / len(actual) >= 1e-6, f"{what}: silent PCM")
    correlation = dot / sqrt(ref_energy * pcm_energy)
    require(correlation >= 0.95, f"{what}: wrong signal (correlation {correlation:.3f})")
    return correlation


def finalized_pcm(store, sid):
    """Read the only finalized chunk for a stopped, single-chunk lab take."""
    take = store / "audio" / sid
    require(take.is_dir(), "finalized take directory absent")
    require(take.resolve() == take, "finalized take escaped its store path")
    files = list(take.glob("*.wav"))
    require(len(files) == 1 and re.fullmatch(r"take-\d{8}T\d{6}-001\.wav", files[0].name),
            "finalized take chunk absent or ambiguous")
    wav = files[0]
    require(wav.is_file() and wav.resolve() == wav, "finalized take WAV escaped its store path")
    try:
        with wave.open(str(wav), "rb") as reader:
            require((reader.getnchannels(), reader.getsampwidth(), reader.getframerate())
                    == (1, 2, 48_000), "unexpected finalized take WAV format")
            frames = reader.getnframes()
            require(4_800 <= frames <= 6 * 48_000, "unexpected finalized take WAV length")
            pcm = reader.readframes(frames)
            require(len(pcm) == frames * 2, "truncated finalized take WAV")
    except (OSError, EOFError, wave.Error) as error:
        raise SmokeFailure("cannot read finalized take WAV") from error
    return [sample / 32_768 for (sample,) in struct.iter_unpack("<h", pcm)]


def align_marker(reference, pcm, what):
    # Delay varies between capture and playback. Locate the reference in the
    # actual stream, then apply the same signed correlation and level checks.
    import numpy as np

    ref = np.asarray(reference, dtype=np.float64)
    data = np.asarray(pcm, dtype=np.float64)
    require(ref.ndim == data.ndim == 1 and 4_800 <= ref.size <= data.size,
            f"{what}: incomplete PCM")
    require(np.isfinite(ref).all() and np.abs(ref).max() <= 1, f"{what}: invalid reference PCM")
    require(np.isfinite(data).all() and np.abs(data).max() <= 1, f"{what}: invalid PCM")
    size = 1 << (data.size + ref.size - 2).bit_length()
    corr = np.fft.irfft(np.fft.rfft(data, size) *
                        np.fft.rfft((ref - ref.mean())[::-1], size), size)
    offset = int(corr[ref.size - 1:data.size].argmax())
    return verify_pcm(reference, data[offset:offset + ref.size], what)


def inspect_clip(session, track_id, clip_id):
    inspected = tool(session, "sas_inspect_track", trackId=track_id)
    track = inspected.get("track")
    require(isinstance(track, dict) and track.get("id") == track_id and track.get("muted") is False,
            "expected the unmuted lab track")
    clips = inspected.get("clips")
    require(isinstance(clips, list), "clip list unavailable")
    audio = [clip for clip in clips if clip.get("kind") == "audio"]
    require(len(audio) == 1 and audio[0].get("id") == clip_id,
            "expected the attached clip as the only audio on the lab track")
    clip = audio[0]
    require(isinstance(clip.get("source"), str) and bool(clip["source"])
            and clip.get("startFrames") == 0 and type(clip.get("lengthFrames")) is int,
            "attached clip source or frame span unavailable")
    scene = track.get("sceneId")
    require(isinstance(scene, str) and bool(scene), "lab track has no owning scene")
    return scene, clip


def capture_wasapi(endpoint_id, start):
    # Same SoundCard WASAPI render-loopback route as the base packaged smoke.
    import soundcard

    mic = soundcard.get_microphone(endpoint_id, include_loopback=True)
    require(mic.id == endpoint_id and mic.isloopback, "expected the pinned WASAPI loopback")
    with mic.recorder(samplerate=48_000, channels=2) as rec:
        start()
        return rec.record(numframes=48_000 * 8)[:, 0]


def replay_clip(session, project_id, project, track_id, clip_id, attached, output_id, capture):
    scene, clip = inspect_clip(session, track_id, clip_id)
    same_id((scene, clip), attached, "reopened clip source or placement changed")
    inspected = tool(session, "sas_inspect_scene", sceneId=scene)
    row, tracks = inspected.get("scene"), inspected.get("tracks")
    require(isinstance(row, dict) and row.get("id") == scene and row.get("deck") == "loop-a"
            and row.get("muted") is False and isinstance(tracks, list)
            and [track.get("id") for track in tracks] == [track_id],
            "expected a single-track lab scene")
    deck = {"deckId": "loop-a"}
    require(tool(session, "deck_stop", **deck).get("playing") is False, "deck was not stopped")
    same_id(tool(session, "scene_activate", sceneId=scene).get("activatedId"), scene,
            "selected a different replay scene")

    started = False

    def play():
        nonlocal started
        require(not started, "replay already started")
        same_id(verify_project(session, project_id, project).get("activeSceneId"), scene,
                "a different replay scene is active")
        require(tool(session, "deck_play", **deck).get("playing") is True, "replay did not start")
        started = True

    try:
        pcm = capture(output_id, play)
        require(started, "loopback capture did not start replay")
        state = tool(session, "deck_get_state", **deck)
        require(state.get("playingSceneId") == scene and state.get("queuedSceneId") is None,
                "live deck played or queued a different scene")
        return pcm
    finally:
        require(tool(session, "deck_stop", **deck).get("playing") is False, "replay did not stop")


def read_gain(session, track_id, slot):
    reply = tool(session, "fx_list_params", track=track_id, pluginIndex=slot)
    same_id(reply.get("trackId"), track_id, "wrong parameter track")
    same_id(reply.get("pluginIndex"), slot, "wrong parameter slot")
    params = reply.get("parameters")
    require(isinstance(params, list), "no live parameter list")
    gain = [param for param in params if param.get("name") == "Gain"]
    require(len(gain) == 1, "fixture Gain parameter absent or ambiguous")
    index, value = gain[0].get("index"), gain[0].get("currentValue")
    require(type(index) is int and index >= 2, "not a plug-in Gain parameter")
    require(type(value) in (float, int) and 0 <= value <= 1, "invalid live Gain")
    return index, value


def open_editor(session, track_id, slot, owner):
    name = "Summoner Lab Editor"
    opened = tool(session, "fx_open_editor", track=track_id, fx=name)
    same_id(opened.get("fxIndex"), slot, "wrong editor slot")
    same_id(opened.get("fxName"), name, "wrong editor fixture")
    # The adapter waits for a visible window of this session's owned child and
    # closes that same handle on exit. A global FindWindow result is insufficient.
    return owned_editor_window(session.call) if owner is None else owner(session)


def run(session, *, sha256, lab_root, project, project_id, track_id, device_id, fixture_id,
        reference_pcm, feed_input, user_data, output_id, restart,
        capture_output=capture_wasapi, editor_window=None):
    """Run one short take and one FX setting round trip on a test-owned project.

    The caller binds the existing lab endpoint and editor fixture before entry.
    The marker is matched against the finalized WAV and the pinned render endpoint.
    The lab editor has no parameter widgets. The setting goes through Studio's
    FX tool while its HWND is open, and the reopened Gain is read from Core.
    """
    require(re.fullmatch(r"[0-9a-f]{64}", sha256) is not None, "expected a pinned installer digest")
    verify_owner(session, sha256)
    project = Path(project)
    lab_root = Path(lab_root)
    require(lab_root.is_absolute() and project.is_absolute(), "expected absolute lab paths")
    root = lab_root.resolve(strict=True)
    project = project.resolve(strict=True)
    require(
        root in project.parents and project.is_dir() and project.suffix == ".sasproject",
        "refused project outside the lab package root",
    )
    user_data = Path(user_data)
    require(user_data.is_absolute() and root in user_data.parents and user_data.is_dir()
            and user_data.resolve() == user_data, "refused userData outside the disposable lab")
    store = user_data / "recordings"
    require(store.resolve() == store, "recording store escaped its disposable path")
    require(callable(feed_input), "approved synthetic capture feeder required")
    require(isinstance(output_id, str) and bool(output_id.strip()), "explicit WASAPI output required")
    for identity in (project_id, track_id):
        require(isinstance(identity, str), "expected an owned project and track UUID")
        try:
            UUID(identity)
        except ValueError as error:
            raise SmokeFailure("expected an owned project and track UUID") from error
    require(isinstance(device_id, str) and bool(device_id.strip()), "explicit synthetic input required")
    require(isinstance(fixture_id, str) and bool(fixture_id.strip()), "pinned editor fixture required")
    verify_project(session, project_id, project)
    same_id(recorded_count(session, track_id), 0, "track already has recorded clips")

    listed = tool(session, "list_effects", query="Summoner Lab Editor").get("effects")
    require(isinstance(listed, list), "fixture catalogue unavailable")
    matches = [row for row in listed if row.get("name") == "Summoner Lab Editor"]
    require(len(matches) == 1 and matches[0].get("pluginId") == fixture_id,
            "pinned editor fixture absent or ambiguous")
    devices = tool(session, "audio_list_input_devices").get("devices")
    require(isinstance(devices, dict) and isinstance(devices.get("devices"), list), "input list unavailable")
    require(sum(row.get("deviceId") == device_id for row in devices["devices"]) == 1,
            "pinned synthetic input absent or ambiguous")
    same_id(tool(session, "recording_store_status").get("state"), "ready", "recording store not ready")
    started = tool(session, "recording_start", deviceId=device_id)
    try:
        same_id(started.get("deviceId"), device_id, "capture selected a different endpoint")
        sid = started.get("sessionId")
        require(isinstance(sid, str) and re.fullmatch(r"[0-9a-f]{32}", sid) is not None,
                "recording start returned no store session")
        same_id(started.get("sampleRate"), 48_000, "capture rate is not 48 kHz")
        feed_input(device_id)
    finally:
        stopped = tool(session, "recording_stop")
    same_id(stopped.get("sessionId"), sid, "stopped a different take")
    same_id(stopped.get("chunks"), 1, "expected one short take chunk")
    duration = stopped.get("durationMs")
    require(type(duration) in (int, float) and 1_000 <= duration <= 5_000, "wrong take duration")
    captured = align_marker(reference_pcm, finalized_pcm(store, sid), "captured take")
    attached = tool(session, "recording_attach", sessionId=sid, chunkIndex=1, trackId=track_id)
    same_id(attached.get("sessionId"), sid, "attached a different take")
    same_id(attached.get("chunkIndex"), 1, "attached a different chunk")
    same_id(attached.get("trackId"), track_id, "attached to a different track")
    clip = attached.get("clipId")
    require(isinstance(clip, str) and bool(clip), "attach returned no clip identity")
    same_id(recorded_count(session, track_id), 1, "recorded clip not observed after attach")
    attachment = inspect_clip(session, track_id, clip)

    plugged = tool(session, "fx_add_plugin", track=track_id, pluginId=fixture_id)
    same_id(plugged.get("trackId"), track_id, "fixture bound to a different track")
    same_id(plugged.get("pluginId"), fixture_id, "added a different fixture")
    slot = plugged.get("pluginIndex")
    require(type(slot) is int and slot >= 0, "fixture slot unavailable")
    with open_editor(session, track_id, slot, editor_window):
        index, original = read_gain(session, track_id, slot)
        expected = 0.25 if original >= 0.5 else 0.75
        tool(session, "fx_set_param", track=track_id, pluginIndex=slot, paramIndex=index, value=expected)
        same_id(read_gain(session, track_id, slot), (index, expected), "Gain write did not land")

    saved = tool(session, "project_save")
    require(saved.get("warnings") == [], "save did not confirm an unqualified commit")
    saved_path = saved.get("filePath")
    require(isinstance(saved_path, str) and Path(saved_path).resolve() == project,
            "save returned a different package path")
    closed = tool(session, "project_close")
    require(closed.get("closed") is True and closed.get("unsaved") is False, "project did not close saved")
    require(tool(session, "project_get_status").get("bound") is False, "old session stayed bound")
    reopened = restart(session)
    verify_owner(reopened, sha256, session.pid)
    require(tool(reopened, "project_get_status").get("bound") is False, "new session already has a project")
    opened = tool(reopened, "project_open", path=str(project))
    same_id(opened.get("projectId"), project_id, "reopened a different project")
    same_id(opened.get("outcome"), "switched", "project did not switch")
    verify_project(reopened, project_id, project)
    same_id(recorded_count(reopened, track_id), 1, "recorded clip missing after reopen")
    pcm = replay_clip(reopened, project_id, project, track_id, clip, attachment, output_id, capture_output)
    played = align_marker(reference_pcm, pcm, "reopened playback")
    with open_editor(reopened, track_id, slot, editor_window):
        same_id(read_gain(reopened, track_id, slot), (index, expected), "Gain did not persist after reopen")
    return {"clipId": clip, "durationMs": duration, "captureCorrelation": captured,
            "playbackCorrelation": played, "gain": expected}
