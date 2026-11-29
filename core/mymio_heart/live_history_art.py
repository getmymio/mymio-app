"""Store a repeated Live overlay image once in the same atomic metadata file."""
import json

_TABLE = "_live_history_images_v1"
_HISTORY = ("donations", "live_alerts")


def _map_row(row, transform):
    appearance = row.get("appearance")
    if not isinstance(appearance, dict):
        return row
    changes = {}
    for key in ("background_asset", "sticker_asset"):
        if appearance.get(key) is not None:
            changes[key] = transform(appearance[key])
    if isinstance(appearance.get("custom_assets"), list) and appearance["custom_assets"]:
        assets = (transform(asset) for asset in appearance["custom_assets"])
        changes["custom_assets"] = [asset for asset in assets if asset is not None]
    return {**row, "appearance": {**appearance, **changes}} if changes else row


def _map_images(data, transform):
    return {**data, **{name: [_map_row(row, transform) for row in data[name]] for name in _HISTORY if name in data}}


def _shared(image):
    return isinstance(image, str) and len(image) >= 4096 and image.startswith("data:image/")


def history_sizes(rows):
    """Charge each snapshot and each distinct inline image against its collection's budget."""
    images = {}
    def encode(image):
        nonlocal new_bytes
        if not _shared(image):
            return image
        if image not in images:
            images[image] = len(images)
            new_bytes += len(image) + 4 if image.isascii() else len(json.dumps(image, ensure_ascii=False).encode()) + 2
        return images[image]
    for row in rows:
        new_bytes = 0
        packed = _map_row(row, encode)
        yield row, new_bytes + len(json.dumps(packed, ensure_ascii=False).encode("utf-8"))


def pack_history_images(data):
    images = {}

    def encode(image):
        if _shared(image):
            return images.setdefault(image, len(images))
        return image

    result = _map_images(data, encode)
    if images:
        result[_TABLE] = list(images)
    return result


def restore_history_images(data):
    images = data.pop(_TABLE, None)
    if not isinstance(images, list):
        return data

    def decode(image):
        if type(image) is int:
            if 0 <= image < len(images) and isinstance(images[image], str) and images[image].startswith("data:image/"):
                return images[image]
            return None
        return image

    return _map_images(data, decode)
