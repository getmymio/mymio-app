import base64

from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.live_history_art import pack_history_images, restore_history_images
from mymio_heart.overlay_artwork import OverlayArtwork


def sticker():
    pixel = base64.b64decode("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")
    comment = b"!\xfe" + (b"\xff" + b"x" * 255) * 16 + b"\x00"
    return "data:image/gif;base64," + base64.b64encode(pixel[:-1] + comment + pixel[-1:]).decode()


def test_preset_blocks_and_sticker_survive_queue_and_restart(tmp_path):
    gif = sticker()
    design = {"block_layout": "media-right", "block_order": ["sticker", "headline", "message", "channel", "amount",
              "event", "timestamp", "progress", "initials"], "channel_text": "@Sowa", "amount_style": "ticket",
              "event_donation_text": "Wsparcie", "event_reply_text": "Odpowiedź", "initials_shape": "square",
              "timestamp_format": "12h", "progress_style": "segments",
              "sticker_asset": gif, "headline_text": "Hello {{name}}", "panel_padding": 18,
              "block_gap": 7, "caption_color": "#eeeeee"}
    with TestClient(create_app(tmp_path)) as client:
        client.put("/api/live/queue/settings", json={"paused": True}).raise_for_status()
        base = client.put("/api/live/appearance", json={"avatar": "owl"}).json()
        assert base["block_order"] == ["visual", "supporter", "message"]
        settings = {"appearances": [{"id": "tier", "name": "Tier", "appearance": design}],
                    "rules": [{"min_amount": 10, "appearance_id": "tier"}]}
        client.put("/api/live/settings", json=settings).raise_for_status()
        result = client.post("/api/donations", json={"user": "Ada", "text": "Hello!", "amount": 12})
        result.raise_for_status()
        design["headline_text"] = "Revised"
        client.put("/api/live/settings", json=settings).raise_for_status()
    with TestClient(create_app(tmp_path)) as client:
        saved = client.get("/api/live/settings").json()["appearances"][0]["appearance"]
        assert all(saved[k] == v for k, v in design.items())
        delivery = client.get("/api/donations").json()[0]["appearance"]
        assert delivery["headline_text"] == "Hello {{name}}"
        assert delivery["sticker_asset"] == gif
        assert delivery["event_donation_text"] == "Wsparcie" and delivery["progress_style"] == "segments"
        assert delivery["block_order"] == design["block_order"]


def test_invalid_block_options_are_rejected(tmp_path):
    invalid = [
        {"block_order": []}, {"block_order": ["message", "message"]}, {"block_order": ["other"]},
        {"panel_padding": -2}, {"sticker_size": 161}, {"block_layout": "upside-down"},
        {"sticker_asset": "https://example.invalid/image.gif"}, {"caption_color": "red"},
        {"amount_style": "coin"}, {"event_donation_text": "x"*37}, {"event_reply_text": "x"*37},
        {"channel_text": "x"*49}, {"initials_shape": "ring"}, {"timestamp_format": "local"},
        {"progress_style": "unknown"},
    ]
    with TestClient(create_app(tmp_path)) as client:
        for bad in invalid:
            assert client.put("/api/live/appearance", json=bad).status_code == 422, bad


def test_a_sticker_shares_the_artwork_dictionary_with_heads_and_backgrounds():
    gif = sticker()
    design = {"sticker_asset": gif, "background_asset": gif, "custom_assets": [gif]}
    snap = {"appearance": design}
    data = {"donations": [snap, snap], "live_alerts": [snap]}
    packed = pack_history_images(data)
    assert packed["donations"][0]["appearance"] == {"sticker_asset": 0, "background_asset": 0, "custom_assets": [0]}
    assert restore_history_images(packed) == data
    codec = OverlayArtwork()
    frame = {"type": "live_delivery", "donation": snap}
    first = codec.encode(frame)
    assert first["artwork"] == [gif]
    assert first["donation"]["appearance"]["sticker_asset"] == "mymio-art:0"
    assert "artwork" not in codec.encode(frame)


def test_large_distinct_stickers_share_available_budget_without_blocking_other_images():
    background = "data:image/png;base64," + "a" * 5_000
    sticker_image = "data:image/gif;base64," + "b" * 5_000
    codec = OverlayArtwork(budget=8_000)
    frame = {"type": "appearance", "appearance": {"background_asset": background, "sticker_asset": sticker_image}}
    assert codec.encode(frame)["artwork"] == [background]
    repeat = codec.encode(frame)
    assert "artwork" not in repeat and codec.size <= codec.budget
    assert repeat["appearance"] == {"background_asset": "mymio-art:0", "sticker_asset": sticker_image}
