"""Rebuild release-time Facecast V2 atlases from the four illustrated source sheets.

This is an artwork maintenance script. Live and OBS read the checked-in atlases.
"""

import json
import math
from argparse import ArgumentParser
from pathlib import Path

import numpy as np
from PIL import Image, ImageColor, ImageDraw, ImageFilter
from scipy.ndimage import binary_dilation, distance_transform_edt, gaussian_filter, label, median_filter


LIVE = Path(__file__).resolve().parents[1]
SOURCES = LIVE / 'facecast-v2' / 'art-source' / 'effects'
DESTINATION = LIVE / 'public' / 'facecast-v2' / 'art' / 'effects'
CELL = 160
SHEETS = {
    'throws': (
        'tomato', 'tomato_splat', 'bottle', 'chair',
        'wheelchair', 'landed_wheelchair', 'banana', 'beachball',
        'splashgun', 'water_droplets', 'foamdart', 'paintsplat',
        'slimeball', 'paperplane', 'sockball', 'snowball',
    ),
    'seasonal': (
        'candy-cane', 'eggnog', 'eggnog_splat', 'snowball-barrage',
        'coal', 'soot_puff', 'gift', 'belsnickel-verdict',
        'glasses', 'headphones', 'crown', 'partyhat',
        'mustache', 'trucker', 'horn_cord', 'maid',
    ),
    'wardrobe': (
        'duster', 'rockstar', 'guitar', 'business',
        'nerd', 'nerd_scanner', 'dinosaur', 'water',
        'water_bottle', 'towel', 'pettreat', 'heart',
        'shield', 'note', 'applause', 'boop',
    ),
    'reactions': (
        'confetti', 'bubble', 'spotlight', 'rainbow',
        'fireworks', 'pet_possum', 'pet_rat', 'pet_cat',
        'pet_dog', 'pet_shelf-elf', 'pet_reindeer', 'pet_snowman',
        'pet_coal-sprite',
    ),
}
STYLES = (
    'ANIME_LIVE2D', 'MANGA_INK', 'MANHWA_WEBTOON', 'CARTOON_EMOTE',
    'SEMI_REALISTIC', 'MASCOT_BADGE', 'STYLIZED_3D', 'CHIBI_PIXEL', 'KAWAII_JAPANESE', 'KAWAII_KOREAN',
)
LOOSE_EFFECTS = frozenset({
    'tomato_splat', 'water_droplets', 'paintsplat', 'eggnog_splat', 'soot_puff',
    'nerd_scanner', 'water', 'confetti', 'bubble', 'spotlight', 'fireworks',
})
FINE_EDGES = LOOSE_EFFECTS | {'glasses', 'shield', 'note'}
PRINTED_DECALS = LOOSE_EFFECTS - {'water', 'bubble', 'spotlight'}
TEXTILES = frozenset({'sockball', 'trucker', 'maid', 'duster', 'rockstar', 'business', 'nerd', 'dinosaur', 'towel'})
LUMA = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


def isolate(cell: Image.Image, sprite: str) -> Image.Image:
    array = np.array(cell)
    alpha = array[:, :, 3]
    components, _ = label(alpha >= 35)
    counts = np.bincount(components.ravel())
    counts[0] = 0
    threshold = max(14, round(counts.max() * (0.009 if sprite in LOOSE_EFFECTS else 0.07)))
    keep = counts[components] >= threshold
    if not np.any(keep):
        raise ValueError(f'Missing artwork for {sprite}')
    clean_alpha = np.where(binary_dilation(keep, iterations=2), alpha, 0)
    array[:, :, 3] = clean_alpha
    isolated = Image.fromarray(array).crop(Image.fromarray(clean_alpha).getbbox())
    isolated.thumbnail((CELL - 14, CELL - 14), Image.Resampling.LANCZOS)
    return isolated


def rgba(colors: np.ndarray, alpha: np.ndarray) -> Image.Image:
    return Image.fromarray(np.dstack((np.uint8(np.clip(colors, 0, 1) * 255), alpha)))


def rim(artwork: Image.Image, *strokes: tuple[int, str]) -> Image.Image:
    padding = strokes[0][0]
    layer = Image.new('RGBA', tuple(dim + padding * 2 for dim in artwork.size))
    layer.paste(artwork, (padding, padding))
    alpha = layer.getchannel('A')
    result = Image.new('RGBA', layer.size)
    for radius, color in strokes:
        outline = Image.new('RGBA', layer.size, ImageColor.getrgb(color) + (0,))
        outline.putalpha(alpha.filter(ImageFilter.MaxFilter(radius * 2 + 1)))
        result.alpha_composite(outline)
    result.alpha_composite(layer)
    return result


def manga_ink(light: np.ndarray, fine: bool) -> np.ndarray:
    # Interior pen strokes follow real folds and facial features. The rotated dot
    # screen and crosshatching carry tone in the open paper areas between strokes.
    y, x = np.indices(light.shape)
    plane = gaussian_filter(light, .75)
    brush = np.maximum(0, gaussian_filter(plane, 1.3) - plane)
    tone = np.interp(plane, [0, .14, .30, .50, .68, .87, 1], [.025, .09, .33, .68, .88, .98, 1])
    dot_x = (x + y + 3) % 7 - 3
    dot_y = (x - y + 3) % 7 - 3
    dots = (dot_x**2 + dot_y**2 < 1 + 8 * (1 - plane)) & (plane > .28) & (plane < .77)
    hatch = (((x + 2 * y) % 8 == 0) | (((x - y) % 7 == 0) & (plane < .29))) & (plane < .43)
    if fine:
        return np.clip(tone - .12 * dots - .18 * brush, 0, 1)[..., None] * [1, .987, .95]
    drawn = tone - .35 * dots - .25 * hatch - np.clip(brush * 4, 0, .57)
    return np.clip(drawn, 0, 1)[..., None] * [1, .99, .96]


def plastic_relief(light: np.ndarray, chroma: np.ndarray, alpha: np.ndarray, fine: bool) -> np.ndarray:
    y, x = np.indices(light.shape, dtype=np.float32)
    x /= max(1, light.shape[1] - 1)
    y /= max(1, light.shape[0] - 1)
    key = np.exp(-((x - .30) / .38)**2 - ((y - .21) / .31)**2)
    polished = np.clip(gaussian_filter(light, 1.2), 0, 1) ** .92
    if fine:
        return polished[..., None] + chroma * .91 + key[..., None] * [.11, .13, .17]
    # An alpha-derived bevel catches a directional light around the entire form.
    # The opposite edge falls into ambient occlusion, while the broad front is lit.
    depth = gaussian_filter(distance_transform_edt(alpha > 128), 1.2)
    down, right = np.gradient(depth)
    bevel = np.tanh(right * .76 + down * .94) * np.exp(-depth / 9)
    face = polished * (.88 + .25 * key) + .20 * bevel
    specular = np.exp(-((x - .31) / .24)**2 - ((y - .25) / .12)**2) * (.26 + .32 * polished)
    shade = np.maximum(0, -bevel)[..., None] * [-.08, -.022, .046]
    return face[..., None] + .96 * chroma + specular[..., None] * [.24, .30, .37] + shade


def extrude(artwork: Image.Image) -> Image.Image:
    # Offset a short, cool sidewall behind the lit face. This gives the bevel a
    # tangible edge without flattening the silhouette into a thick ink outline.
    width, height = artwork.size
    result = Image.new('RGBA', (width + 4, height + 4))
    alpha = artwork.getchannel('A')
    for depth, color in ((4, '#42384f'), (3, '#555067'), (2, '#66576b')):
        wall = Image.new('RGBA', artwork.size, ImageColor.getrgb(color))
        wall.putalpha(alpha)
        result.alpha_composite(wall, (depth, depth))
    result.alpha_composite(artwork, (0, 0))
    return result


def pixel_art(image: Image.Image, fine: bool) -> Image.Image:
    # Palette and transparency are resolved on the original pixel grid, so the
    # enlarged hard edges, interior glints and 1-pixel outline share a lattice.
    size = tuple(max(1, round(dim / 4)) for dim in image.size)
    base = np.asarray(image.resize(size, Image.Resampling.BOX), dtype=np.float32) / 255
    y, x = np.indices(base.shape[:2])
    light = base[:, :, :3] @ LUMA
    chroma = base[:, :, :3] - light[..., None]
    dither = ((x % 2) * 2 + (y % 2) * 3) % 4 / 32
    step = np.floor(np.clip(light + dither, 0, 1) * 7) / 7
    tones = .92 * step[..., None] + 1.30 * chroma + [.028, .022, .045]
    palette = Image.fromarray(np.uint8(np.clip(tones, 0, 1) * 255)).quantize(
        colors=14, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE,
    ).convert('RGBA')
    alpha = np.uint8(np.round(base[:, :, 3] * 4) * 255 / 4) if fine else np.uint8(base[:, :, 3] >= .47) * 255
    palette.putalpha(Image.fromarray(alpha))
    if not fine:
        palette = rim(palette, (1, '#2a223c'))
    return palette.resize(tuple(dim * 4 for dim in palette.size), Image.Resampling.NEAREST)


def kawaii_reaction(sprite: str, size: int) -> Image.Image:
    """Draw the two featured reaction stickers on a supersampled coordinate grid."""
    large = size * 2
    sticker = Image.new('RGBA', (large, large))
    draw = ImageDraw.Draw(sticker)

    def point(x: float, y: float) -> tuple[float, float]:
        return (x * large, y * large)

    if sprite == 'heart':
        outline = []
        for step in range(96):
            angle = step * math.tau / 96
            x = 16 * math.sin(angle)**3
            y = 13 * math.cos(angle) - 5 * math.cos(2 * angle) - 2 * math.cos(3 * angle) - math.cos(4 * angle)
            outline.append(point(.5 + x * .028, .45 - y * .028))
        draw.polygon(outline, fill='#e681a6')
        draw.polygon([point(.5 + (x / large - .5) * .91, .41 + (y / large - .45) * .91)
                      for x, y in outline], fill='#ffb3ca')
        draw.ellipse((*point(.20, .28), *point(.34, .36)), fill='#fff8ed')
        draw.ellipse((*point(.359, .36), *point(.398, .40)), fill='#fff8ed')
    else:
        for step in range(5):
            angle = step * math.tau / 5 - math.pi / 2
            x, y = .5 + .244 * math.cos(angle), .5 + .244 * math.sin(angle)
            draw.ellipse((*point(x - .20, y - .20), *point(x + .20, y + .20)), fill='#f093b6')
            draw.ellipse((*point(x - .169, y - .18), *point(x + .155, y + .145)), fill='#ffc5d7')
        draw.ellipse((*point(.368, .368), *point(.632, .632)), fill='#f6c578')
        draw.ellipse((*point(.397, .388), *point(.596, .583)), fill='#ffe5a6')
        for x, y in ((.46, .48), (.51, .456), (.555, .49)):
            draw.ellipse((*point(x - .014, y - .014), *point(x + .014, y + .014)), fill='#b87d75')
    return rim(sticker.resize((size, size), Image.Resampling.LANCZOS), (5, '#fff5e8'), (2, '#684562'))


def diary_sticker(sprite: str, size: int) -> Image.Image:
    """Draw Korean diary-paper accents and the two rounded reaction mascots."""
    height = 49 if sprite == 'note' else 100
    image = Image.new('RGBA', (200, 2 * height))
    draw = ImageDraw.Draw(image)
    ink = '#765a7a'

    def bounds(x0, y0, x1, y1):
        return (2 * x0, 2 * y0, 2 * x1, 2 * y1)

    def ink_face(y):
        for x in (41, 59):
            draw.ellipse(bounds(x - 2, y - 3, x + 2, y + 3), fill=ink)
        draw.arc(bounds(45, y, 55, y + 8), 13, 167, fill=ink, width=3)
        for x in (33, 67):
            draw.ellipse(bounds(x - 4, y + 4, x + 4, y + 8), fill='#edaaac')

    if sprite == 'note':
        draw.rounded_rectangle(bounds(3, 7, 98, 47), radius=10, fill='#c6b0df')
        draw.rounded_rectangle(bounds(2, 4, 96, 45), radius=10, fill='#fff7df', outline='#bc9eba', width=2)
        draw.rounded_rectangle(bounds(7, 0, 23, 11), radius=3, fill='#f4cb80')
        draw.line(bounds(10, 5, 20, 5), fill='#a97f59', width=2)
        draw.ellipse(bounds(85, 34, 90, 39), fill='#e3b1b1')
        draw.ellipse(bounds(78, 34, 83, 39), fill='#d7caeb')
    elif sprite == 'heart':
        points = []
        for step in range(120):
            angle = step * math.tau / 120
            x = 16 * math.sin(angle)**3
            y = 13 * math.cos(angle) - 5 * math.cos(2 * angle) - 2 * math.cos(3 * angle) - math.cos(4 * angle)
            points.append((100 + x * 5.25, 93 - y * 4.7))
        draw.polygon(points, fill='#ffd4bd')
        draw.line(points + points[:1], fill=ink, width=4, joint='curve')
        draw.arc(bounds(16, 25, 32, 43), 200, 304, fill='#fff7e7', width=5)
        ink_face(48)
    else:
        for oval in ((6, 40, 46, 80), (54, 33, 94, 78), (24, 20, 74, 75), (16, 46, 87, 85)):
            draw.ellipse(bounds(*oval), fill='#b9a2d1')
        for oval in ((8, 41, 45, 76), (55, 34, 92, 75), (25, 22, 73, 72), (18, 45, 86, 81)):
            draw.ellipse(bounds(*oval), fill='#ddd0ed')
        draw.ellipse(bounds(26, 31, 37, 36), fill='#f7eef9')
        ink_face(51)
    image = image.crop(image.getchannel('A').getbbox())
    image.thumbnail((size, size), Image.Resampling.LANCZOS)
    return rim(image, (4, '#fff7e8'), (1, ink))


def grade(sprite: str, image: Image.Image, style: str) -> Image.Image:
    fine = sprite in FINE_EDGES
    if style == 'CHIBI_PIXEL':
        return pixel_art(image, fine)
    if style == 'KAWAII_JAPANESE' and sprite in {'heart', 'boop'}:
        return kawaii_reaction(sprite, min(CELL - 14, max(image.size)))
    if style == 'KAWAII_KOREAN' and sprite in {'heart', 'boop', 'note'}:
        return diary_sticker(sprite, min(CELL - 14, max(image.size)))

    alpha = np.asarray(image.getchannel('A'))
    rgb = np.asarray(image, dtype=np.float32)[:, :, :3] / 255
    luma = rgb @ LUMA
    light = luma[..., None]
    chroma = rgb - light
    strokes = ()

    if style == 'ANIME_LIVE2D':
        planes = median_filter(luma, size=3)
        planes = np.digitize(planes, [.12, .27, .43, .63, .81, .94]) / 6
        shadow = (planes < .5)[..., None]
        colors = .37 * light + .63 * planes[..., None] + 1.12 * chroma
        colors += shadow * [-.028, -.01, .055]
        strokes = ((1, '#30233f'),)
    elif style == 'MANGA_INK':
        colors = manga_ink(luma, fine)
        strokes = ((2, '#171522'),)
    elif style == 'MANHWA_WEBTOON':
        y, x = np.indices(luma.shape, dtype=np.float32)
        scan = x / max(1, image.width - 1) + .66 * y / max(1, image.height - 1)
        gleam = np.exp(-((scan - .68) / .053)**2) * np.clip((luma - .38) * 2.6, 0, 1)
        gloss = gaussian_filter(luma, 1) ** .81
        colors = gloss[..., None] + .87 * chroma + (1 - light) * [.007, .044, .079]
        colors += gleam[..., None] * [.19, .26, .29]
    elif style == 'CARTOON_EMOTE':
        planes = np.digitize(gaussian_filter(luma, 1.05), [.14, .36, .58, .80]) / 4
        colors = .27 * light + .73 * planes[..., None] + 1.40 * chroma
        colors += (1 - light) * [.065, .013, -.025]
        strokes = ((4, '#482434'),)
    elif style == 'SEMI_REALISTIC':
        y, x = np.indices(luma.shape)
        grain = np.sin(x * 2.18 + y * 1.61) * np.cos(x * 1.65 - y * 2.55)
        if sprite in TEXTILES:
            grain += .70 * np.sin(x * 2.91) * np.cos(y * 2.53)
        material = .026 if sprite in TEXTILES else .012
        microcontrast = luma - gaussian_filter(luma, 1.3)
        colors = light + .78 * chroma + (1 - light) * [.032, .02, .013]
        colors += (material * grain + .13 * microcontrast)[..., None]
    elif style == 'MASCOT_BADGE':
        panels = np.digitize(gaussian_filter(luma, .60), [.19, .37, .58, .77, .92]) / 5
        colors = .42 * light + .58 * panels[..., None] + 1.16 * chroma
        colors += .048 * (1 - light) * [1, .83, .16]
        strokes = ((6, '#fff9df'), (2, '#322b52'))
    elif style == 'STYLIZED_3D':
        colors = plastic_relief(luma, chroma, alpha, fine)
    elif style == 'KAWAII_JAPANESE':
        # Pastel cel fills keep recognisable prop hues and the dark interior ink.
        smooth = gaussian_filter(luma, .76)
        bands = np.select(
            [smooth < .15, smooth < .31, smooth < .51, smooth < .71, smooth < .88],
            [.17, .36, .55, .73, .89], default=.97,
        )
        colors = .29 * light + .71 * bands[..., None] + .75 * chroma
        colors += (1 - light) * [.056, .012, .077] + light * [.023, .01, 0]
        colors[alpha == 0] = 0
        strokes = ((4, '#fff5e8'), (1, '#684562'))
    elif style == 'KAWAII_KOREAN':
        # Softened die-cut paper blocks preserve the recognizable shape and hue of each prop.
        plane = gaussian_filter(luma, .82)
        paper = np.interp(plane, [0, .16, .37, .64, .83, 1], [.16, .28, .53, .77, .90, .99])
        colors = paper[..., None] + .62 * chroma
        colors += (1 - light) * [.093, .018, .124] + light * [.029, .012, -.017]
        colors[alpha == 0] = 0
        strokes = ((5, '#fff7e8'), (1, '#876c90'))
    else:
        raise ValueError(f'Unknown style {style}')

    artwork = rgba(colors, alpha)
    if style == 'STYLIZED_3D' and not fine:
        return extrude(artwork)
    if sprite in PRINTED_DECALS and style in {'MANGA_INK', 'CARTOON_EMOTE', 'MASCOT_BADGE', 'KAWAII_JAPANESE', 'KAWAII_KOREAN'}:
        return rim(artwork, (1, strokes[-1][1]))
    return rim(artwork, *strokes) if strokes and not fine else artwork


def load_sources():
    for name, ids in SHEETS.items():
        with Image.open(SOURCES / f'{name}.webp') as source:
            sheet = source.convert('RGBA')
        for index, sprite in enumerate(ids):
            row, column = divmod(index, 4)
            bounds = (sheet.width * column // 4, sheet.height * row // 4,
                      sheet.width * (column + 1) // 4, sheet.height * (row + 1) // 4)
            yield sprite, isolate(sheet.crop(bounds), sprite)


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--style', choices=STYLES, help='Rebuild one atlas instead of every style.')
    args = parser.parse_args()
    styles = (args.style,) if args.style else STYLES
    DESTINATION.mkdir(parents=True, exist_ok=True)
    sprites = list(load_sources())
    for style in styles:
        atlas = Image.new('RGBA', (CELL * 8, CELL * 8))
        frames = {}
        for index, (sprite, original) in enumerate(sprites):
            artwork = grade(sprite, original, style)
            row, column = divmod(index, 8)
            x = column * CELL + (CELL - artwork.width) // 2
            y = row * CELL + (CELL - artwork.height) // 2
            atlas.paste(artwork, (x, y))
            frames[sprite] = [x, y, artwork.width, artwork.height]
        atlas.save(DESTINATION / f'{style}.png', optimize=True)
        (DESTINATION / f'{style}.json').write_text(
            json.dumps({'sprites': frames}, indent=2) + '\n', encoding='utf-8',
        )
    print(f'Prepared {len(sprites)} sprites in each of the {len(styles)} style atlases.')


if __name__ == '__main__':
    main()
