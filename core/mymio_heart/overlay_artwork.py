"""Connection-local references for large background and avatar images on OBS frames."""
from __future__ import annotations


class OverlayArtwork:
    def __init__(self, budget=8*1024*1024):
        self.budget = budget
        self.size = 0
        self.indices = {}

    def encode(self, frame):
        kind = frame.get('type')
        if kind == 'connected' and frame.get('active_delivery'):
            return {**frame, 'active_delivery': self.encode(frame['active_delivery'])}
        if kind == 'live_delivery':
            appearance = (frame.get('donation') or {}).get('appearance')
        elif kind == 'appearance':
            appearance = frame.get('appearance')
        else:
            return frame
        if not isinstance(appearance, dict):
            return frame
        assets = appearance.get('custom_assets') or []
        images = dict.fromkeys(image for image in [appearance.get('background_asset'), appearance.get('sticker_asset'), *assets]
                               if isinstance(image, str) and len(image)>=4096 and image.startswith('data:image/'))
        # A full background, sticker and four different avatar images can
        # exceed one connection's dictionary. Still reuse the images that
        # fit, sending the remainder inline as ordinary image URLs.
        if sum(map(len, images)) > self.budget:
            selected = {}
            remaining = self.budget
            for image in sorted(images, key=lambda value: value not in self.indices):
                if len(image) <= remaining:
                    selected[image] = None
                    remaining -= len(image)
            images = selected
        if not images:
            return frame
        added = sum(len(image) for image in images if image not in self.indices)
        reset = self.size + added > self.budget
        if reset:
            self.indices.clear()
            self.size = 0
        definitions = []
        for image in images:
            if image not in self.indices:
                self.indices[image] = len(self.indices)
                self.size += len(image)
                definitions.append(image)
        def reference(image):
            return f'mymio-art:{self.indices[image]}' if image in images else image
        design = {**appearance}
        for key in ('background_asset', 'sticker_asset'):
            if appearance.get(key):
                design[key] = reference(appearance[key])
        if assets:
            design['custom_assets'] = [reference(i) for i in assets]
        result = {**frame}
        if kind == 'live_delivery':
            result['donation'] = {**frame['donation'], 'appearance': design}
        else:
            result['appearance'] = design
        if definitions:
            result['artwork'] = definitions
        if reset:
            result['artwork_reset'] = True
        return result
