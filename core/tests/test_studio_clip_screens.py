import hashlib
from io import BytesIO

import pytest
from PIL import Image, features
from pydantic import ValidationError

from mymio_heart import studio_clip_screens as screens


def test_flat_screen_keeps_selected_background_and_aspect_ratio(tmp_path):
    card = screens.ClipScreen(background="#123456")
    with Image.open(BytesIO(screens.screen_png(tmp_path, card, 720, 1280))) as result:
        assert result.format == "PNG" and result.size == (720, 1280)
        assert result.getcolors() == [(921600, (18, 52, 86))]


@pytest.mark.parametrize("change", [
    {"duration": .4}, {"duration": 10.1}, {"duration": 1.25}, {"duration": "2"},
    {"duration": float("nan")}, {"transition": "blend"}, {"shade": 91},
    {"shade": -1}, {"enabled": 1}, {"image": "../secret"}, {"image": "A" * 64},
    {"fit": "squash"}, {"title": "a" * 101}, {"subtitle": "b" * 181},
    {"background": "white"}, {"color": "#FFF"}, {"path": "arbitrary"},
])
def test_bad_screen_input_rejected(change):
    with pytest.raises(ValidationError):
        screens.ClipScreen(**change)


def encode(image, kind="PNG", **options):
    stream = BytesIO()
    image.save(stream, kind, **options)
    return stream.getvalue()


def frame(folder, card, shape=(160, 160)):
    return Image.open(BytesIO(screens.screen_png(folder, card, *shape)))


@pytest.mark.parametrize("kind", ["PNG", "JPEG", "WEBP"])
def test_still_images_deduplicate_per_recording(tmp_path, kind):
    if kind == "WEBP" and not features.check("webp"):
        pytest.skip("Pillow lacks WebP")
    data = encode(Image.new("RGB", (240, 120), "white"), kind)
    key = screens.save_image(tmp_path, data)
    assert key == hashlib.sha256(data).hexdigest()
    assert screens.save_image(tmp_path, data) == key
    card = screens.ClipScreen(image=key, background="#FF0000", fit="contain", shade=50)
    screens.check_image(tmp_path, card)
    contain = frame(tmp_path, card)
    assert contain.getpixel((5, 10)) == (255, 0, 0)
    assert contain.getpixel((5, 80)) in ((127, 127, 127), (128, 128, 128))
    cover = frame(tmp_path, card.model_copy(update={"fit": "cover", "shade": 0}))
    assert cover.getpixel((5, 10)) == (255, 255, 255)
    with pytest.raises(ValueError, match="image"):
        screens.check_image(tmp_path / "other", card)
    screens.check_image(tmp_path / "other", card.model_copy(update={"enabled": False}))


def test_orientation_is_applied_once_and_private_metadata_removed(tmp_path):
    exif = Image.Exif()
    exif[274] = 6
    exif[315] = "Private name"
    key = screens.save_image(tmp_path, encode(Image.new("RGB", (180, 90), "white"), "JPEG", exif=exif))
    card = screens.ClipScreen(image=key, fit="contain", shade=0, background="#000000")
    shown = frame(tmp_path, card)
    assert shown.getpixel((10, 80)) == (0, 0, 0)
    assert shown.getpixel((80, 10)) == (255, 255, 255)
    with Image.open(next(tmp_path.rglob("*.png"))) as stored:
        assert not stored.getexif()


def test_transparent_image_uses_background(tmp_path):
    key = screens.save_image(tmp_path, encode(Image.new("RGBA", (32, 32), (255, 255, 255, 0))))
    card = screens.ClipScreen(image=key, background="#123456")
    assert frame(tmp_path, card).getpixel((50, 50)) == (18, 52, 86)


@pytest.mark.parametrize("aspect", [(8192, 1), (1, 8192)])
def test_contain_keeps_at_least_one_pixel_for_thin_graphics(tmp_path, aspect):
    key = screens.save_image(tmp_path, encode(Image.new("RGB", aspect, "white")))
    card = screens.ClipScreen(image=key, fit="contain", background="#000000", shade=0)
    assert dict((color, count) for count, color in frame(tmp_path, card).getcolors())[(255, 255, 255)] == 160


def test_missing_or_damaged_image_has_actionable_error(tmp_path):
    with pytest.raises(ValueError, match="image"):
        frame(tmp_path, screens.ClipScreen(image="0" * 64))
    key = screens.save_image(tmp_path, encode(Image.new("RGB", (12, 12), "white")))
    next(tmp_path.rglob("*.png")).write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="image"):
        frame(tmp_path, screens.ClipScreen(image=key))


def test_rejects_unsupported_animated_corrupt_and_oversize_uploads(tmp_path):
    still = Image.new("RGB", (32, 32))
    animated = encode(still, save_all=True, append_images=[Image.new("RGB", still.size, "red")])
    for data in [b"", b"bad", encode(still, "GIF"), animated, b"x" * (8 * 1024 ** 2 + 1),
                 encode(Image.new("1", (4096, 4096)))]:
        with pytest.raises(ValueError, match="image|PNG"):
            screens.save_image(tmp_path, data)
    assert not list(tmp_path.rglob("*.png"))


@pytest.mark.parametrize("position,low,high", [("top", 0, 240), ("center", 240, 480), ("bottom", 480, 720)])
def test_position_moves_title_and_subtitle_together(tmp_path, position, low, high):
    card = screens.ClipScreen(background="#000000", color="#00FF00", title="Świetna akcja!",
                              subtitle="Wróć w środę", position=position)
    result = frame(tmp_path, card, (1280, 720))
    left, top, right, bottom = result.getbbox()
    assert low <= top < bottom <= high
    assert abs(640 - (left + right) / 2) < 5
    assert result.getextrema() == ((0, 0), (0, 255), (0, 0))
    assert frame(tmp_path, card.model_copy(update={"title": ""}), (1280, 720)).getbbox()
    assert frame(tmp_path, card.model_copy(update={"subtitle": ""}), (1280, 720)).getbbox()


@pytest.mark.parametrize("size", [(720, 1280), (720, 720), (1280, 720)])
def test_long_titles_and_urls_fit_within_safe_area(tmp_path, size):
    card = screens.ClipScreen(background="#000000", title="W" * 100, subtitle="Zażółć gęślą jaźń! " * 9)
    left, top, right, bottom = frame(tmp_path, card, size).getbbox()
    width, height = size
    assert .04 * width < left < right < .96 * width
    assert .04 * height < top < bottom < .96 * height


def test_manual_line_breaks_are_preserved(tmp_path):
    card = screens.ClipScreen(background="#000000", title="Ala\nOla")
    _, top, _, bottom = frame(tmp_path, card, (720, 720)).getbbox()
    single = card.model_copy(update={"title": "Ala Ola"})
    _, a, _, b = frame(tmp_path, single, (720, 720)).getbbox()
    assert bottom - top > 2 * (b - a)
