from contextlib import contextmanager
from pathlib import Path
import struct
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import UUID
import wave

from recording_editor import (
    OwnedSession, SmokeFailure, capture_wasapi, owned_editor_window, run, verify_pcm,
)


SHA = "a" * 64
PROJECT = str(UUID(int=10))
TRACK = str(UUID(int=11))
DEVICE = "lab-capture-endpoint"
FIXTURE = "VST3-Summoner Lab Editor-fixture"
TAKE = "b" * 32
CLIP = str(UUID(int=12))
SCENE = str(UUID(int=13))
OUTPUT = "lab-render-endpoint"
PCM = [((n * 101) % 499 - 249) / 1000 for n in range(4_800)]


class FakeWindows:
    def __init__(self, owner_pid):
        self.owner_pid = owner_pid
        self.hwnd = 47
        self.closed = []

    def find(self):
        return self.hwnd

    def pid(self, hwnd):
        return self.owner_pid

    def visible(self, hwnd):
        return hwnd == self.hwnd

    def exists(self, hwnd):
        return hwnd == self.hwnd

    def close(self, hwnd):
        self.closed.append(hwnd)
        self.hwnd = None
        return True


class EditorOwnershipTest(unittest.TestCase):
    def child(self, action, params):
        self.assertEqual((action, params), ("plugin_host_status", {}))
        return {"available": True, "state": "up", "pid": 20}

    def test_closes_only_the_verified_child_window(self):
        windows = FakeWindows(20)
        with owned_editor_window(self.child, windows) as pid:
            self.assertEqual(pid, 20)
            self.assertEqual(windows.closed, [])
        self.assertEqual(windows.closed, [47])

    def test_foreign_pid_never_enters_or_closes(self):
        windows = FakeWindows(21)
        with self.assertRaisesRegex(SmokeFailure, "different PID"):
            with owned_editor_window(self.child, windows):
                self.fail("entered a foreign editor")
        self.assertEqual(windows.closed, [])

    def test_window_owner_change_never_posts_close(self):
        windows = FakeWindows(20)
        with self.assertRaisesRegex(SmokeFailure, "different PID"):
            with owned_editor_window(self.child, windows):
                windows.owner_pid = 21
        self.assertEqual(windows.closed, [])

    def test_host_restart_never_posts_close(self):
        windows = FakeWindows(20)
        child = iter((20, 20, 21))

        def host(action, params):
            return {**self.child(action, params), "pid": next(child)}

        with self.assertRaisesRegex(SmokeFailure, "host changed before editor close"):
            with owned_editor_window(host, windows):
                pass
        self.assertEqual(windows.closed, [])


class SmokeTest(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.project = self.root / "test.sasproject"
        self.project.mkdir()
        self.user_data = self.root / "data"
        self.take = self.user_data / "recordings" / "audio" / TAKE
        self.take.mkdir(parents=True)
        self.wav = self.take / "take-20261206T205500-001.wav"
        self.write_take(PCM)
        self.events = []
        self.overrides = {}
        self.old_bound = True
        self.new_bound = False
        self.clip_count = 0
        self.gain = 0.5
        self.saved_gain = 0.5
        self.same_pid = False
        self.scene = None

    def write_take(self, marker):
        pcm = [0] * 997 + [round(sample * 32_768) for sample in marker]
        pcm.extend([0] * (96_000 - len(pcm)))
        with wave.open(str(self.wav), "wb") as wav:
            wav.setparams((1, 2, 48_000, 0, "NONE", "not compressed"))
            wav.writeframes(struct.pack(f"<{len(pcm)}h", *pcm))

    def inspected_track(self, clip_id=CLIP, source="audio/take.wav"):
        return {"track": {"id": TRACK, "sceneId": SCENE, "muted": False},
                "clips": [{"id": clip_id, "kind": "audio", "source": source,
                           "startFrames": 0, "lengthFrames": 96_000}]}

    def call(self, pid, action, params):
        self.events.append((pid, action, params))
        if (pid, action) in self.overrides:
            change = self.overrides[(pid, action)]
            if isinstance(change, Exception):
                raise change
            return change
        if action == "project_get_status":
            bound = self.old_bound if pid == 100 else self.new_bound
            if bound:
                return {"bound": True, "projectId": PROJECT, "path": str(self.project),
                        "activeSceneId": self.scene}
            return {"bound": False}
        if action == "recording_tracks":
            return {"tracks": [{"trackId": TRACK, "recordedClips": self.clip_count}]}
        if action == "list_effects":
            return {"effects": [{"name": "Summoner Lab Editor", "pluginId": FIXTURE}]}
        if action == "audio_list_input_devices":
            return {"devices": {"devices": [{"deviceId": DEVICE}]}}
        if action == "recording_store_status":
            return {"state": "ready"}
        if action == "recording_start":
            self.assertEqual(params, {"deviceId": DEVICE})
            return {"deviceId": DEVICE, "sessionId": TAKE, "sampleRate": 48_000}
        if action == "recording_stop":
            self.assertEqual(params, {})
            return {"sessionId": TAKE, "chunks": 1, "durationMs": 2_000}
        if action == "recording_attach":
            self.assertEqual(params, {"sessionId": TAKE, "trackId": TRACK, "chunkIndex": 1})
            self.clip_count = 1
            return {**params, "clipId": CLIP}
        if action == "sas_inspect_track":
            self.assertEqual(params, {"trackId": TRACK})
            return self.inspected_track()
        if action == "sas_inspect_scene":
            self.assertEqual(params, {"sceneId": SCENE})
            return {"scene": {"id": SCENE, "deck": "loop-a", "muted": False},
                    "tracks": [{"id": TRACK}]}
        if action == "scene_activate":
            self.assertEqual(params, {"sceneId": SCENE})
            self.scene = SCENE
            return {"activatedId": SCENE}
        if action in ("deck_play", "deck_stop"):
            self.assertEqual((pid, params), (200, {"deckId": "loop-a"}))
            return {"deckId": "loop-a", "playing": action == "deck_play"}
        if action == "deck_get_state":
            self.assertEqual((pid, params), (200, {"deckId": "loop-a"}))
            return {"playingSceneId": SCENE, "queuedSceneId": None}
        if action == "fx_add_plugin":
            self.assertEqual(params, {"track": TRACK, "pluginId": FIXTURE})
            return {"trackId": TRACK, "pluginIndex": 0, "pluginId": FIXTURE}
        if action == "fx_open_editor":
            self.assertEqual(params, {"track": TRACK, "fx": "Summoner Lab Editor"})
            return {"fxName": "Summoner Lab Editor", "fxIndex": 0}
        if action == "fx_list_params":
            self.assertEqual(params, {"track": TRACK, "pluginIndex": 0})
            value = self.gain if pid == 100 else self.saved_gain
            return {"trackId": TRACK, "pluginIndex": 0,
                    "parameters": [{"name": "Gain", "index": 2, "currentValue": value}]}
        if action == "fx_set_param":
            self.assertEqual(params, {"track": TRACK, "pluginIndex": 0, "paramIndex": 2, "value": 0.25})
            self.gain = params["value"]
            return {"value": self.gain}
        if action == "project_save":
            self.saved_gain = self.gain
            return {"warnings": [], "filePath": str(self.project)}
        if action == "project_close":
            self.old_bound = False
            return {"closed": True, "unsaved": False}
        if action == "project_open":
            self.assertEqual(params, {"path": str(self.project.resolve())})
            self.new_bound = True
            return {"projectId": PROJECT, "outcome": "switched"}
        self.fail(f"unexpected action {action}")

    def session(self, pid):
        return OwnedSession(pid, SHA, lambda action, params: self.call(pid, action, params))

    def restart(self, old):
        self.assertEqual(old.pid, 100)
        self.assertFalse(self.old_bound)
        self.events.append((100, "restart", {}))
        return self.session(100 if self.same_pid else 200)

    @contextmanager
    def window(self, session):
        self.events.append((session.pid, "window_present", {}))
        try:
            yield
        finally:
            self.events.append((session.pid, "window_closed", {}))

    def playback(self, output, start):
        self.assertEqual(output, OUTPUT)
        start()
        return [0.0] * 311 + [0.5 * sample for sample in PCM] + [0.0] * 77

    def exercise(self, **overrides):
        def feed(device):
            self.assertEqual(device, DEVICE)
            self.events.append((100, "feed", {}))

        params = dict(sha256=SHA, lab_root=self.root, project=self.project,
                      project_id=PROJECT, track_id=TRACK, device_id=DEVICE, fixture_id=FIXTURE,
                      reference_pcm=PCM, feed_input=feed, user_data=self.user_data, output_id=OUTPUT,
                      restart=self.restart, capture_output=self.playback, editor_window=self.window)
        return run(self.session(100), **(params | overrides))

    def actions(self):
        return [action for _, action, _ in self.events]

    def test_records_attaches_saves_and_reopens_with_the_editor_setting(self):
        result = self.exercise()
        self.assertEqual((result["clipId"], result["durationMs"], result["gain"]), (CLIP, 2000, 0.25))
        self.assertAlmostEqual(result["captureCorrelation"], 1, places=6)
        self.assertAlmostEqual(result["playbackCorrelation"], 1, places=6)
        self.assertEqual(self.actions(), [
            "project_get_status", "recording_tracks", "list_effects", "audio_list_input_devices",
            "recording_store_status", "recording_start", "feed", "recording_stop",
            "recording_attach", "recording_tracks", "sas_inspect_track", "fx_add_plugin", "fx_open_editor", "window_present",
            "fx_list_params", "fx_set_param", "fx_list_params", "window_closed", "project_save",
            "project_close", "project_get_status", "restart", "project_get_status", "project_open",
            "project_get_status", "recording_tracks", "sas_inspect_track", "sas_inspect_scene",
            "deck_stop", "scene_activate", "project_get_status", "deck_play", "deck_get_state", "deck_stop",
            "fx_open_editor", "window_present",
            "fx_list_params", "window_closed",
        ])

    def test_refuses_wrong_installer_and_project_before_start(self):
        with self.assertRaisesRegex(SmokeFailure, "does not match installer"):
            self.exercise(sha256="d" * 64)
        with self.assertRaisesRegex(SmokeFailure, "outside the lab"):
            self.exercise(lab_root=self.project)
        with self.assertRaisesRegex(SmokeFailure, "unexpected bound project"):
            self.exercise(project_id=str(UUID(int=9)))
        self.assertNotIn("recording_start", self.actions())

    def test_does_not_fall_back_to_any_other_capture_endpoint(self):
        with self.assertRaisesRegex(SmokeFailure, "pinned synthetic input absent"):
            self.exercise(device_id="absent")
        self.assertNotIn("recording_start", self.actions())

    def test_synthetic_receipt_requires_capture_evidence_even_with_playback_and_editor_passes(self):
        base_checks = {"playbackLoopback": "passed", "editorOpenClose": "passed"}

        def fixture_receipt(devices):
            # The base smoke's render loopback and editor checks are independent
            # of the opt-in recording scenario. This receipt stays in the test.
            self.events.clear()
            self.overrides[100, "audio_list_input_devices"] = {"devices": {"devices": devices}}
            try:
                evidence = self.exercise()
            except SmokeFailure as error:
                unavailable = not devices and str(error) == "pinned synthetic input absent or ambiguous"
                recording = {"status": "unavailable" if unavailable else "unverified", "reason": str(error)}
            else:
                recording = {"status": "passed", "evidence": evidence}
            return {**base_checks, "recording": recording}

        # The shipped Windows Core without a capture backend answers devices: [].
        unsupported = fixture_receipt([])
        self.assertEqual(unsupported, {**base_checks, "recording": {
            "status": "unavailable", "reason": "pinned synthetic input absent or ambiguous",
        }})
        self.assertIn("audio_list_input_devices", self.actions())
        self.assertNotIn("recording_start", self.actions())

        devices = [{"deviceId": DEVICE}]
        self.wav.unlink()
        no_capture = fixture_receipt(devices)
        self.assertEqual(no_capture, {**base_checks, "recording": {
            "status": "unverified", "reason": "finalized take chunk absent or ambiguous",
        }})
        self.assertIn("recording_start", self.actions())
        self.assertNotIn("recording_attach", self.actions())

        self.write_take(PCM)
        verified = fixture_receipt(devices)
        self.assertEqual(verified["recording"]["status"], "passed")
        self.assertEqual(verified["recording"]["evidence"]["clipId"], CLIP)
        self.assertAlmostEqual(verified["recording"]["evidence"]["captureCorrelation"], 1, places=6)

    def test_refuses_missing_synthetic_feeder_before_using_the_app(self):
        with self.assertRaisesRegex(SmokeFailure, "synthetic capture feeder required"):
            self.exercise(feed_input=None)
        self.assertEqual(self.actions(), [])

    def test_refuses_falsely_named_fixture_before_recording(self):
        with self.assertRaisesRegex(SmokeFailure, "pinned editor fixture"):
            self.exercise(fixture_id="other")
        self.assertNotIn("recording_start", self.actions())

    def test_does_not_stop_or_attach_an_unstarted_take(self):
        self.overrides[100, "recording_start"] = SmokeFailure("NO_INPUT_DEVICE")
        with self.assertRaisesRegex(SmokeFailure, "NO_INPUT_DEVICE"):
            self.exercise()
        self.assertNotIn("recording_stop", self.actions())
        self.assertNotIn("recording_attach", self.actions())

    def test_stops_once_when_the_feed_is_refused(self):
        def denied(_):
            raise SmokeFailure("feed failure")

        with self.assertRaisesRegex(SmokeFailure, "feed failure"):
            self.exercise(feed_input=denied)
        self.assertEqual(self.actions().count("recording_stop"), 1)
        self.assertNotIn("recording_attach", self.actions())

    def test_refuses_swapped_take(self):
        self.overrides[100, "recording_stop"] = {"sessionId": "c" * 32, "chunks": 1, "durationMs": 2000}
        with self.assertRaisesRegex(SmokeFailure, "different take"):
            self.exercise()
        self.assertNotIn("recording_attach", self.actions())

    def test_refuses_silence_and_wrong_audio(self):
        self.write_take([0.0] * len(PCM))
        with self.assertRaisesRegex(SmokeFailure, "silent PCM"):
            self.exercise()
        with self.assertRaisesRegex(SmokeFailure, "wrong signal"):
            verify_pcm(PCM, [-x for x in PCM], "control")
        self.assertNotIn("recording_attach", self.actions())

    def test_refuses_unfinalized_or_absent_take(self):
        self.wav.rename(self.wav.with_suffix(".wav.tmp"))
        with self.assertRaisesRegex(SmokeFailure, "finalized take chunk absent"):
            self.exercise()
        self.assertNotIn("recording_attach", self.actions())

    def test_refuses_truncated_take(self):
        self.wav.write_bytes(self.wav.read_bytes()[:-2])
        with self.assertRaisesRegex(SmokeFailure, "truncated finalized take WAV"):
            self.exercise()
        self.assertNotIn("recording_attach", self.actions())

    def test_refuses_other_bound_path_even_with_same_project_id(self):
        self.overrides[100, "project_get_status"] = {
            "bound": True, "projectId": PROJECT, "path": str(self.root / "other.sasproject"),
        }
        with self.assertRaisesRegex(SmokeFailure, "unexpected bound project path"):
            self.exercise()
        self.assertNotIn("recording_start", self.actions())

    def test_refuses_wrong_reopened_clip_even_with_same_clip_count(self):
        self.overrides[200, "sas_inspect_track"] = self.inspected_track(str(UUID(int=14)))
        with self.assertRaisesRegex(SmokeFailure, "expected the attached clip"):
            self.exercise()
        self.assertNotIn("deck_play", self.actions())

    def test_refuses_same_clip_with_different_source(self):
        self.overrides[200, "sas_inspect_track"] = self.inspected_track(source="audio/other.wav")
        with self.assertRaisesRegex(SmokeFailure, "clip source or placement changed"):
            self.exercise()
        self.assertNotIn("deck_play", self.actions())

    def test_refuses_a_second_track_in_the_replay_scene(self):
        self.overrides[200, "sas_inspect_scene"] = {
            "scene": {"id": SCENE, "deck": "loop-a", "muted": False},
            "tracks": [{"id": TRACK}, {"id": "other"}],
        }
        with self.assertRaisesRegex(SmokeFailure, "single-track lab scene"):
            self.exercise()
        self.assertNotIn("deck_play", self.actions())

    def test_refuses_wrong_editor_slot_before_setting_gain(self):
        self.overrides[100, "fx_open_editor"] = {"fxName": "Summoner Lab Editor", "fxIndex": 1}
        with self.assertRaisesRegex(SmokeFailure, "wrong editor slot"):
            self.exercise()
        self.assertNotIn("fx_set_param", self.actions())

    def test_refuses_uncommitted_changes_and_a_reused_process(self):
        self.overrides[100, "project_save"] = {"warnings": ["SAVE_EDITS_PENDING"]}
        with self.assertRaisesRegex(SmokeFailure, "save did not confirm"):
            self.exercise()
        self.assertNotIn("restart", self.actions())
        self.overrides.clear()
        self.gain = 0.5
        self.clip_count = 0
        self.same_pid = True
        with self.assertRaisesRegex(SmokeFailure, "new owned app process"):
            self.exercise()
        self.assertNotIn("project_open", self.actions())

    def test_refuses_silent_playback_after_reopen(self):
        def silence(_endpoint, start):
            start()
            return [0.0] * len(PCM)

        with self.assertRaisesRegex(SmokeFailure, "reopened playback: silent PCM"):
            self.exercise(capture_output=silence)
        self.assertEqual(self.actions()[-1], "deck_stop")

    def test_refuses_marker_without_actual_replay(self):
        with self.assertRaisesRegex(SmokeFailure, "loopback capture did not start replay"):
            self.exercise(capture_output=lambda *_: PCM)
        self.assertNotIn("deck_play", self.actions())

    def test_refuses_replay_if_the_selected_scene_never_became_active(self):
        self.overrides[200, "scene_activate"] = {"activatedId": SCENE}
        with self.assertRaisesRegex(SmokeFailure, "different replay scene is active"):
            self.exercise()
        self.assertNotIn("deck_play", self.actions())

    def test_refuses_matching_pcm_from_a_different_playing_scene(self):
        self.overrides[200, "deck_get_state"] = {"playingSceneId": "other", "queuedSceneId": None}
        with self.assertRaisesRegex(SmokeFailure, "live deck played or queued a different scene"):
            self.exercise()
        self.assertEqual(self.actions()[-1], "deck_stop")

    def test_refuses_stale_live_gain_after_reopen(self):
        self.overrides[200, "fx_list_params"] = {
            "trackId": TRACK, "pluginIndex": 0,
            "parameters": [{"name": "Gain", "index": 2, "currentValue": 0.5}],
        }
        with self.assertRaisesRegex(SmokeFailure, "Gain did not persist"):
            self.exercise()
        self.assertEqual(self.actions()[-1], "window_closed")


class WasapiTest(unittest.TestCase):
    def test_loopback_is_open_while_playback_starts_and_samples_are_read(self):
        import numpy as np

        events = []
        data = np.array([[0.1, 0.2], [0.3, 0.4]])

        def record(numframes):
            self.assertEqual(numframes, 48_000 * 8)
            events.append("record")
            return data

        @contextmanager
        def recorder(*, samplerate, channels):
            self.assertEqual((samplerate, channels), (48_000, 2))
            events.append("open")
            try:
                yield SimpleNamespace(record=record)
            finally:
                events.append("close")

        def get_microphone(endpoint, *, include_loopback):
            self.assertEqual((endpoint, include_loopback), (OUTPUT, True))
            return SimpleNamespace(id=endpoint, isloopback=True, recorder=recorder)

        with patch.dict(sys.modules, soundcard=SimpleNamespace(get_microphone=get_microphone)):
            pcm = capture_wasapi(OUTPUT, lambda: events.append("play"))
        self.assertEqual(events, ["open", "play", "record", "close"])
        self.assertEqual(pcm.tolist(), [0.1, 0.3])

    def test_refuses_fuzzy_or_non_loopback_match_before_opening(self):
        for endpoint, loopback in (("different", True), (OUTPUT, False)):
            with self.subTest(endpoint=endpoint, loopback=loopback):
                mic = SimpleNamespace(id=endpoint, isloopback=loopback)
                backend = SimpleNamespace(get_microphone=lambda _id, include_loopback: mic)
                with patch.dict(sys.modules, soundcard=backend):
                    with self.assertRaisesRegex(SmokeFailure, "pinned WASAPI loopback"):
                        capture_wasapi(OUTPUT, lambda: self.fail("unexpected playback"))


if __name__ == "__main__":
    unittest.main()
