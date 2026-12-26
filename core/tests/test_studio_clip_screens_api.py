"""Exercise Clip Farm's intro/outro artwork, approvals, and subtitle clock."""
from io import BytesIO
import json
import re

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from mymio_heart.app import create_app
from mymio_heart import studio_clip_farm as farm


SOURCE, BATCH, KEY = "a" * 32, "b" * 32, "c" * 32
URL = f"/api/studio/video/sources/{SOURCE}/clip-farm"
SPEC = dict(start=12, end=15, panels=[dict(source="screen", x=0, y=0, w=1, h=1)],
            scenes=[dict(start=12, end=15)])


@pytest.fixture
def studio(tmp_path):
    root = tmp_path / "data"
    folder = root / "studio-video" / "sources" / SOURCE
    review = folder / "clip-farm" / BATCH
    review.mkdir(parents=True)
    (folder / "source.json").write_text(json.dumps(dict(id=SOURCE, duration=60, video_codec="h264")))
    (folder / "source.media").touch()
    (review / "review.json").write_text(json.dumps(dict(
        settings=dict(min_seconds=3, max_seconds=3, audio_track=0), cue_count=0,
        clips=[dict(id=KEY, spec=None, revision=0, status="pending", files=None)],
    )))
    with TestClient(create_app(root)) as client:
        yield client


def test_screen_image_preview_and_saved_approval_use_the_same_recording(studio):
    png = BytesIO()
    Image.new("RGB", (40, 30), "#14DCC2").save(png, "PNG")
    response = studio.post(URL + "/screen-image", content=png.getvalue(), headers={"Content-Type": "image/png"})
    assert response.status_code == 200, response.text
    asset = response.json()["image"]
    assert re.fullmatch("[0-9a-f]{64}", asset)
    intro = dict(image=asset, shade=0, duration=1.2)
    preview = studio.post(URL + "/screen-preview", json=dict(screen=intro, format="landscape"))
    assert preview.status_code == 200 and preview.headers["content-type"] == "image/png"
    with Image.open(BytesIO(preview.content)) as frame:
        assert frame.size == (1280, 720)
        assert frame.convert("RGB").getpixel((640, 360)) == (20, 220, 194)
    spec = dict(**SPEC, intro=intro, outro=dict(title="Dzięki!", duration=4))
    result = studio.post(f"{URL}/{BATCH}/clips/{KEY}", json=dict(spec=spec, revision=0, status="accepted"))
    assert result.status_code == 200, result.text
    saved = studio.get(URL, params={"batch": BATCH}).json()["batch"]["clips"][0]
    assert saved["spec"]["intro"]["image"] == asset
    assert saved["spec"]["outro"]["title"] == "Dzięki!"
    assert saved["spec"]["end"] == 15


def test_reject_oversized_or_unreadable_images_before_preview(studio):
    route = URL + "/screen-image"
    assert studio.post(route, content=b"invalid").status_code == 400
    oversized = 8 * 1024**2 + 1
    assert studio.post(route, content=b"x", headers={"Content-Length": str(oversized)}).status_code == 413
    assert studio.post(route, content=iter([b"x" * (oversized - 1), b"x"])).status_code == 413
    assert studio.post(URL + "/screen-preview", json=dict(screen={}, format="giant")).status_code == 422


def test_missing_image_blocks_review_and_export_only_when_enabled(studio, tmp_path):
    missing = dict(image="a" * 64)
    route = f"{URL}/{BATCH}/clips/{KEY}"
    assert studio.post(route, json=dict(spec=dict(**SPEC, outro=missing), revision=0, status="accepted")).status_code == 409
    result = studio.post(route, json=dict(spec=dict(**SPEC, outro=dict(**missing, enabled=False)),
                                         revision=0, status="accepted"))
    assert result.status_code == 200, result.text
    # Simulate a previously approved card losing its local artwork.
    path = tmp_path / "data" / "studio-video" / "sources" / SOURCE / "clip-farm" / BATCH / "review.json"
    review = json.loads(path.read_text())
    review["clips"][0]["spec"]["outro"]["enabled"] = True
    path.write_text(json.dumps(review))
    rejected = studio.post(f"{URL}/{BATCH}/export", json={"revisions": {KEY: 1}})
    assert rejected.status_code == 409, rejected.text


@pytest.mark.parametrize("intro, expected", [
    ({"duration": 1.2}, "00:00:01,200 --> 00:00:02,200"),
    ({"duration": 1.2, "enabled": False}, "00:00:00,000 --> 00:00:01,000"),
    (None, "00:00:00,000 --> 00:00:01,000"),
])
def test_intro_offsets_only_the_export_clock_for_automatic_and_edited_captions(intro, expected):
    spec = farm.ClipRender(**SPEC, intro=intro, outro=dict(duration=6))
    cue = dict(start=11.5, end=13, text="Hej")
    assert farm.subtitles(spec, [cue]).splitlines() == ["1", expected, "Hej"]
    track = dict(enabled=True, lines=[dict(words=[dict(start=12, end=13, text="Cześć")])])
    edit = farm.ClipRender(**SPEC, intro=intro, outro=dict(duration=6), subtitles=track)
    assert farm.subtitles(edit, [cue]).splitlines() == ["1", expected, "Cześć"]
