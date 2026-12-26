"""Chat reactions stay searchable after overlay artwork is frozen for export."""
import base64
from http.client import IncompleteRead
import io
import json
import subprocess
import threading

from PIL import Image
import pytest

from mymio_heart import studio_clip_chat as chat, studio_clip_render as render
from mymio_heart.studio_clip_overlay import draw_replay
from mymio_heart.voice_import_source import ImportCancelled, ffmpeg_tool
from test_studio_clip_render import plan


CODE = "01FHPDFPMG000DWASEV07BSCYM"
ALT = "01FNEXWQJG000FZADBM40VPG4E"
ROW = {"time": 1.2, "platform": "twitch", "author": "Ola", "text": "Brawo! KEKW KEKW"}


def png(size=(64, 64)):
    data = io.BytesIO()
    Image.new("RGBA", size, "#ff0000").save(data, "PNG")
    return data.getvalue()


def emote(name, identifier=CODE):
    return {"name": name, "id": identifier,
            "data": {"id": identifier, "name": "DifferentOriginalName",
                     "host": {"url": "//cdn.7tv.app/emote/" + identifier,
                              "files": [{"name": "2x.webp", "static_name": "2x_static.webp"}]}}}


def post(folder, body, **fields):
    (folder / "source.media").touch()
    data = {"kind": "file", "content": json.dumps(body), **fields}
    return chat._import(None, folder, 120, json.dumps(data).encode(), [])


def test_embedded_chat_uses_only_relevant_images_without_remote_loading(tmp_path, monkeypatch):
    import urllib.request
    monkeypatch.setattr(urllib.request.OpenerDirector, "open", lambda *_a, **_kw: pytest.fail("Local file used the network"))
    blobs = [{"name": name, "id": CODE, "data": base64.b64encode(png((96, 24))).decode()}
             for name in ("KEKW", "notUsed")]
    saved = post(tmp_path, {"comments": [ROW], "streamer": {"id": 123},
                            "embeddedData": {"thirdParty": blobs}})
    assert saved["entries"] == [ROW]
    assert list(saved["emotes"]) == ["KEKW"]
    data = saved["emotes"]["KEKW"]
    assert data.startswith("data:image/png;base64,")
    with Image.open(io.BytesIO(base64.b64decode(data.split(",")[1]))) as image:
        assert image.size == (72, 18)
    replaced = post(tmp_path, {"comments": [ROW]})
    assert replaced["version"] != saved["version"]
    assert chat.read_chat(tmp_path, saved["version"]) == saved


@pytest.mark.parametrize("metadata", [{"streamer": {"id": 456}}, {"twitchChannelId": "456"}])
def test_only_matched_exact_twitch_tokens_download_and_channel_alias_wins(tmp_path, monkeypatch, metadata):
    from mymio_heart import studio_clip_emotes as fx
    requested = []
    def fetch(url, *_):
        requested.append(url)
        if url.endswith("/users/twitch/456"):
            return json.dumps({"id": "456", "emote_set": {"emotes": [emote("KEKW", ALT)]}}).encode()
        if url.endswith("/emote-sets/global"):
            return json.dumps({"emotes": [emote("KEKW"), emote("GG"), emote("Clap")]}).encode()
        return png()
    monkeypatch.setattr(fx, "_fetch", fetch)
    rows = [ROW, {**ROW, "text": "GG! gg bigGG"}, {**ROW, "text": "Clap", "platform": "kick"}]
    saved = post(tmp_path, {"comments": rows, **metadata}, seven_tv=True)
    assert saved["entries"] == rows
    assert list(saved["emotes"]) == ["KEKW"]
    assert sorted(requested) == ["https://api.7tv.app/v3/emote-sets/global",
                                 "https://api.7tv.app/v3/users/twitch/456",
                                 f"https://cdn.7tv.app/emote/{ALT}/2x_static.webp"]


@pytest.mark.parametrize("failure", [TimeoutError(), IncompleteRead(b"")])
def test_unavailable_channel_unsafe_url_and_damaged_art_leave_chat_usable(tmp_path, monkeypatch, failure):
    from mymio_heart import studio_clip_emotes as fx
    requested = []
    bad = emote("Bad")
    bad["data"]["host"]["url"] = "//example.com/emote/" + CODE
    def fetch(url, *_):
        requested.append(url)
        if url.endswith("/emote-sets/global"):
            return json.dumps({"emotes": [emote("KEKW"), bad]}).encode()
        raise failure
    monkeypatch.setattr(fx, "_fetch", fetch)
    payload = {"comments": [{**ROW, "text": "KEKW Bad"}], "twitchChannelId": "https://example.com",
               "embeddedData": {"thirdParty": [{"name": "KEKW", "data": "broken!"}]}}
    saved = post(tmp_path, payload, seven_tv=True)
    assert saved["entries"][0]["text"] == "KEKW Bad"
    assert not saved.get("emotes")
    assert "7TV" in saved["notice"]
    assert set(requested) == {"https://api.7tv.app/v3/emote-sets/global",
                              f"https://cdn.7tv.app/emote/{CODE}/2x_static.webp"}


def test_cancelled_import_does_not_continue_fetching_emotes(monkeypatch):
    from mymio_heart import studio_clip_emotes as fx
    stop = threading.Event()
    stop.set()
    monkeypatch.setattr(fx, "_fetch", lambda *_: pytest.fail("already cancelled"))
    with pytest.raises(ImportCancelled):
        fx.enrich({"entries": [ROW]}, "456", stop)


def test_inline_emotes_match_tokens_only_and_stay_in_the_row():
    opts = plan(chat={"version": "c"*32, "style": "kick"}).chat
    art = {"KEKW": Image.new("RGBA", (24, 24), "#ff0000")}
    frame = draw_replay(opts, [ROW], art)
    assert (2*24*24, (255,0,0,255)) in frame.getcolors(frame.width * frame.height)
    for row in [{**ROW, "text": "KEKW! KEKWmore kekw"}, {**ROW, "platform": "kick"}]:
        assert draw_replay(opts, [row], art).tobytes() == draw_replay(opts, [row]).tobytes()
    frame = draw_replay(opts, [{**ROW, "text": "text "*90 + "KEKW"}], art)
    assert not any(p == (255,0,0,255) for _, p in frame.getcolors(frame.width * frame.height))


def test_real_export_burns_frozen_art_without_refetching(tmp_path):
    ffmpeg = ffmpeg_tool("ffmpeg", required=False)
    if not ffmpeg:
        pytest.skip("FFmpeg unavailable")
    embedded = {"thirdParty": [{"name": "KEKW", "data": base64.b64encode(png()).decode()}]}
    snapshot = post(tmp_path, {"comments": [ROW], "embeddedData": embedded})
    src, dest = tmp_path/"src.mp4", tmp_path/"clip.mp4"
    subprocess.run([ffmpeg,"-v","error","-f","lavfi","-i","color=black:s=320x180:r=30:d=4",
                    "-c:v","libx264","-threads:v","1",src], check=True)
    spec = plan(format="landscape", chat={"version": snapshot["version"]})
    render.render_clip(src, {"duration":4,"has_audio":False}, dest, spec, 1, threading.Event(), lambda *_:None)
    frame = subprocess.check_output([ffmpeg,"-v","error","-ss","1.2","-i",dest,"-frames:v","1",
                                     "-vf","crop=440:340:0:380","-pix_fmt","rgb24","-f","rawvideo","-"])
    assert sum(r > 195 and g < 55 and b < 55 for r,g,b in zip(frame[::3],frame[1::3],frame[2::3])) > 800
