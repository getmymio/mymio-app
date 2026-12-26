"""Follow a selected camera without moving another camera or undoing manual cuts."""
import json

from fastapi.testclient import TestClient
import pytest
from pydantic import ValidationError

from mymio_heart import studio_clip_farm as farm
from mymio_heart.app import create_app
from test_studio_clip_eyes import SUBJECT, movie
from test_studio_clip_farm import finish


SOURCE = "7" * 32
ROOT = "/api/studio/video/sources/" + SOURCE
FARM = ROOT + "/clip-farm"
FULL = dict(source="screen", x=0, y=0, w=1, h=1, fit="contain")
INSET = dict(source="camera2", x=.6, y=.2, w=.3, h=.25, fit="cover")
BOX = dict(x=.1, y=.2, w=.2, h=.3)


def path(a, b):
    return [dict(BOX, time=a), dict(BOX, x=.5, time=b)]


def test_object_tracking_preserves_both_camera_paths_through_new_cuts():
    saved = [dict(start=3, end=7, regions={"camera": BOX, "camera2": BOX},
                  camera_tracks={"camera": path(3, 7), "camera2": [dict(BOX, time=3, x=.5), dict(BOX, time=7)]})]
    detected = [dict(start=a, end=b, regions={"object": BOX}, track=path(a, b))
                for a, b in [(3, 4), (4, 5), (5, 7)]]
    first, middle, last = farm.apply_object_track(saved, detected)
    for channel, x in [("camera", .2), ("camera2", .4)]:
        existing = first["camera_tracks"][channel]
        samples = middle["camera_tracks"][channel]
        assert existing[-1] == samples[0]
        assert samples[0]["time"] == 4 and samples[0]["x"] == pytest.approx(x)
        assert samples[-1]["time"] == 5 and samples[-1]["x"] == pytest.approx(.3)
        assert samples[-1] == last["camera_tracks"][channel][0]


@pytest.mark.parametrize("panels", [[], [FULL]*7, [dict(FULL, x=.1)], [dict(INSET, source="unknown")]])
def test_invalid_custom_layout_rejected_before_scanning(panels):
    with pytest.raises(ValidationError):
        farm.Discover(categories=["joke"], custom_panels=panels)


@pytest.mark.parametrize("layout", ["host", "caster", "interview"])
def test_camera_layout_presets_accepted_before_scanning(layout):
    settings = farm.Discover(categories=["joke"], layout=layout)
    assert settings.layout == layout and settings.custom_panels is None


@pytest.fixture
def studio(tmp_path):
    root = tmp_path / "data"
    folder = root / "studio-video" / "sources" / SOURCE
    folder.mkdir(parents=True)
    (folder / "source.json").write_text(json.dumps(dict(id=SOURCE, duration=90, has_audio=False)))
    (folder / "source.media").touch()
    with TestClient(create_app(root)) as client:
        yield client


def create_review(client, **settings):
    content = "[00:00:19] Ola: KEKW\n[00:00:20] Kasia: KEKW"
    version = client.post(ROOT + "/clip-chat", json=dict(kind="file", content=content)).json()["version"]
    scan = dict(chat_scan=dict(version=version), min_seconds=1, max_seconds=20, layout="center",
                detect_regions=False)
    result = finish(client, client.post(FARM, json={**scan, **settings}))
    return client.get(FARM, params={"batch": result["batch_id"]}).json()["batch"]


def test_custom_layout_and_auto_camera_paths_reopen_from_scan_history(studio, monkeypatch):
    def detect(store, folder, meta, start, end, stop, report):
        return dict(scenes=[dict(start=start, end=end, regions={"camera2": BOX},
                                 camera_tracks={"camera2": path(start, end)})])

    monkeypatch.setattr(farm.eyes, "detect", detect)
    inset = dict(INSET, follow=True, focus_x=.3, focus_y=.9, zoom=1.8)
    batch = create_review(studio, detect_regions=True, custom_panels=[FULL, inset])
    assert batch["settings"]["custom_panels"] == [FULL, inset]
    clip, = batch["clips"]
    scene, = clip["scenes"]
    assert scene["camera_tracks"]["camera2"] == path(clip["start"], clip["end"])


def test_retrack_one_camera_within_one_scene_keeps_existing_layout_and_motion(studio, monkeypatch):
    batch = create_review(studio)
    clip, = batch["clips"]
    url = FARM + "/" + batch["id"] + "/clips/" + clip["id"]
    scenes = [dict(start=a, end=b, regions={"camera": BOX, "camera2": BOX, "object": BOX, "chat": BOX},
                   camera_tracks={"camera": path(a, b), "camera2": path(a, b)}, track=path(a, b))
              for a, b in [(10, 12), (12, 16), (16, 16.25)]]
    spec = dict(start=10, end=16.25, scenes=scenes, panels=[FULL, INSET])
    saved = studio.post(url, json=dict(revision=0, status="accepted", spec=spec))
    assert saved.status_code == 200, saved.text
    target = dict(BOX, x=.3)

    def detect(store, folder, meta, start, end, stop, report, *, target):
        return dict(scenes=[
            dict(start=start, end=13, regions={"object": target},
                 track=[dict(target, time=start), dict(target, time=12.5, x=.4), dict(target, time=13)]),
            dict(start=13, end=end, regions={}),
        ], warnings=["Lost subject at 13 seconds."])

    monkeypatch.setattr(farm.eyes, "detect", detect)
    track = dict(revision=1, target=target, channel="camera2", scene_index=1, smoothing=1.)
    for invalid in [dict(scene_index=3), dict(scene_index=2)]:
        assert studio.post(url + "/frame", json={**track, **invalid}).status_code == 400
    finish(studio, studio.post(url + "/frame", json=track))
    result, = studio.get(FARM).json()["batch"]["clips"]
    assert result["revision"] == 2 and result["status"] == "pending"
    assert result["warnings"] and result["spec"]["panels"] == [FULL, INSET]
    untouched, follow, lost, tail = result["spec"]["scenes"]
    assert untouched == scenes[0] and tail == scenes[2]
    assert follow["start"] == 12 and follow["end"] == 13
    assert follow["regions"] == {**scenes[1]["regions"], "camera2": target}
    assert follow["track"][-1] == lost["track"][0]
    assert follow["track"][-1]["x"] == pytest.approx(.2)
    assert follow["camera_tracks"]["camera"] == follow["track"]
    picked = follow["camera_tracks"]["camera2"]
    assert picked[0] == dict(target, time=12) and picked[-1] == dict(target, time=13)
    assert .3 < picked[1]["x"] < .4
    assert lost["camera_tracks"]["camera2"] == lost["track"]
    assert studio.post(url + "/frame", json=track).status_code == 409


def test_whole_clip_camera_tracking_keeps_raw_positions_and_holds_last_good_box(studio, monkeypatch):
    batch = create_review(studio)
    clip, = batch["clips"]
    url = FARM + "/" + batch["id"] + "/clips/" + clip["id"]
    scenes = [dict(start=10, end=13, regions={}), dict(start=13, end=16, regions={})]
    spec = dict(start=10, end=16, scenes=scenes, panels=[INSET])
    assert studio.post(url, json=dict(revision=0, status="pending", spec=spec)).status_code == 200

    def detect(store, folder, meta, start, end, stop, report, *, target):
        return dict(scenes=[dict(start=start, end=14, regions={"object":target}, track=path(start, 14)),
                            dict(start=14, end=end, regions={})])

    monkeypatch.setattr(farm.eyes, "detect", detect)
    finish(studio, studio.post(url + "/frame", json=dict(revision=1, target=BOX, channel="camera2", smoothing=0)))
    result, = studio.get(FARM).json()["batch"]["clips"]
    a, b, c = result["spec"]["scenes"]
    assert a["camera_tracks"]["camera2"][-1] == b["camera_tracks"]["camera2"][0]
    assert a["camera_tracks"]["camera2"][-1]["x"] == pytest.approx(.4)
    assert all("object" not in scene["regions"] and not scene["track"] for scene in (a, b, c))
    assert c["regions"]["camera2"] == dict(BOX, x=.5)
    assert result["warnings"]


def test_follow_a_moving_camera_without_face_models_then_accept_and_export(tmp_path):
    movie(tmp_path)
    with TestClient(create_app(tmp_path / "data")) as client:
        uploaded = client.post("/api/studio/video/clip-recordings", params={"name": "camera.mp4"},
                               content=(tmp_path / "source.media").read_bytes())
        assert uploaded.status_code == 201, uploaded.text
        root = "/api/studio/video/sources/" + uploaded.json()["id"]
        chat = client.post(root + "/clip-chat", json=dict(kind="file", content="[00:00:04] Ola: !clip"))
        url = root + "/clip-farm"
        panels = [FULL, dict(INSET, follow=True, zoom=1.1)]
        settings = dict(chat_scan=dict(version=chat.json()["version"], min_viewers=1), detect_regions=False,
                        min_seconds=2, max_seconds=6, custom_panels=panels)
        finish(client, client.post(url, json=settings))
        batch = client.get(url).json()["batch"]
        clip, = batch["clips"]
        target = url + "/" + batch["id"] + "/clips/" + clip["id"]
        spec = dict(start=0, end=6, scenes=[dict(start=0, end=6)], panels=batch["settings"]["custom_panels"])
        assert client.post(target, json=dict(revision=0, status="pending", spec=spec)).status_code == 200
        finish(client, client.post(target + "/frame", json=dict(revision=1, channel="camera2", target=SUBJECT)))
        tracked, = client.get(url).json()["batch"]["clips"]
        keys = [point for scene in tracked["spec"]["scenes"] for point in scene["camera_tracks"]["camera2"]]
        assert keys[0]["x"] == pytest.approx(125 / 640)
        assert keys[-1]["x"] > .5
        assert not tracked["warnings"]
        accepted = client.post(target, json=dict(revision=2, status="accepted", spec=tracked["spec"]))
        assert accepted.status_code == 200, accepted.text
        finish(client, client.post(url + "/" + batch["id"] + "/export", json={"revisions": {clip["id"]: 3}}))
        result = client.get(url + "/" + batch["id"] + "/files/" + clip["id"] + "/mp4")
        assert result.status_code == 200 and b"ftyp" in result.content[:16]


@pytest.mark.parametrize("values", [dict(channel="chat"), dict(channel="camera", target=None),
                                     dict(smoothing=-.01), dict(smoothing=1.1), dict(scene_index=-1),
                                     dict(scene_index=True), dict(scene_index=0, target=None, channel="object"),
                                     dict(target=dict(BOX, w=.0001))])
def test_rejects_invalid_tracking_requests_before_launch(values):
    with pytest.raises(ValidationError):
        farm.Reframe(**{**dict(revision=1, target=BOX, channel="camera"), **values})
