"""Package the illustrated Manga Ink portrait as a Facecast V2 PNG rig."""

from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy.interpolate import PchipInterpolator
from scipy.ndimage import gaussian_filter
from scipy.sparse import coo_matrix
from scipy.sparse.linalg import spsolve

from facecast_raster_art import bend_lip_corners


LIVE = Path(__file__).resolve().parents[1]
SOURCE = LIVE / 'facecast-v2' / 'art-source' / 'avatars' / 'manga-portrait.png'
OUTPUT = LIVE / 'public' / 'facecast-v2' / 'art' / 'avatars' / 'MANGA_INK'
SOURCE_SIZE = (1254, 1254)
CANVAS_SIZE = (1024, 1024)
SCALE = .74
ORIGINAL_EYE_MIDPOINT = (636, 464)
RIG_EYE_MIDPOINT = (512, 440)
INK = (22, 20, 22, 255)

# Cut at the lashes and isolate the visible brow ink from the overlapping hair.
EYE_SHAPES = (
    [(452, 448), (471, 440), (491, 437), (516, 439), (543, 442), (568, 451),
     (588, 462), (603, 479), (590, 495), (561, 504), (528, 505), (490, 501), (464, 483), (455, 470)],
    [(665, 478), (684, 454), (709, 446), (739, 439), (772, 433), (801, 436),
     (819, 444), (824, 457), (808, 477), (788, 493), (761, 503), (727, 503), (693, 494), (676, 486)],
)
BROW_SHAPES = (
    [(460, 411), (474, 411), (491, 416), (516, 418), (539, 424), (565, 428),
     (584, 436), (600, 447), (604, 457), (594, 455), (570, 447), (549, 444),
     (522, 437), (495, 434), (476, 431), (461, 423)],
    [(654, 457), (662, 445), (678, 434), (698, 427), (729, 421), (763, 414),
     (794, 407), (815, 404), (817, 414), (798, 420), (771, 427), (743, 433),
     (708, 439), (680, 447), (668, 455)],
)
MOUTH_SHAPE = [(553, 679), (602, 667), (640, 664), (675, 668), (722, 681),
               (725, 695), (697, 708), (679, 730), (640, 740), (603, 733), (579, 709), (553, 696)]


def shape_mask(polygons, blur=0):
    mask = Image.new('L', SOURCE_SIZE)
    draw = ImageDraw.Draw(mask)
    for polygon in polygons:
        draw.polygon(polygon, fill=255)
    return mask.filter(ImageFilter.GaussianBlur(blur)) if blur else mask


def repair_plate(gray, area):
    """Interpolate continuous paper and skin tone between the surviving ink marks."""
    mask = np.asarray(area) > 12
    row, column = np.where(mask)
    index = np.full(gray.shape, -1, dtype=np.int32)
    index[mask] = np.arange(row.size)
    rows = [index[mask]]
    columns = [index[mask]]
    weights = [np.full(row.size, 4.075)]
    edge = np.maximum(gaussian_filter(gray, 2), 174)
    paper = np.full(row.size, 246 * .075)
    for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0)):
        neighbor = index[row + dy, column + dx]
        inside = neighbor >= 0
        rows.append(index[mask][inside])
        columns.append(neighbor[inside])
        weights.append(np.full(np.sum(inside), -1.))
        paper[~inside] += edge[row[~inside] + dy, column[~inside] + dx]
    laplacian = coo_matrix((np.concatenate(weights), (np.concatenate(rows), np.concatenate(columns))),
                           shape=(row.size, row.size)).tocsr()
    plate = gray.copy()
    plate[mask] = spsolve(laplacian, paper)
    return plate


def ink_details(original, plate, area):
    """Recover the original eyes as ink and white marks with transparent paper."""
    difference = original - plate
    highlight = difference >= 0
    levels = np.where(highlight, 255, 0).astype(np.uint8)
    range_to_paper = np.maximum(np.where(highlight, 255 - plate, plate), 1)
    coverage = np.clip(np.abs(difference) / range_to_paper, 0, 1) * np.asarray(area)
    return Image.fromarray(np.dstack((levels, levels, levels, np.uint8(coverage))))


def cubic_points(start, curves):
    points = [start]
    for x1, y1, x2, y2, x3, y3 in curves:
        x, y = points[-1]
        for t in np.linspace(0, 1, 25)[1:]:
            u = 1 - t
            points.append((u**3 * x + 3 * u*u*t * x1 + 3 * u*t*t * x2 + t**3 * x3,
                           u**3 * y + 3 * u*u*t * y1 + 3 * u*t*t * y2 + t**3 * y3))
    return points


def brush(draw, start, curves, width, shade=INK):
    points = cubic_points(start, curves)
    count = len(points) - 1
    for index, (x, y) in enumerate(points):
        radius = width * (.16 + .34 * np.sin(np.pi * index / count))
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=shade)


def closed_eyes():
    layer = Image.new('RGBA', SOURCE_SIZE)
    draw = ImageDraw.Draw(layer)
    brush(draw, (456, 461), [(488, 475, 535, 494, 587, 479)], 7)
    brush(draw, (471, 481), [(507, 495, 542, 499, 572, 489)], 2.75, (88, 84, 88, 185))
    brush(draw, (679, 479), [(723, 491, 768, 480, 813, 458)], 7)
    brush(draw, (699, 490), [(744, 503, 779, 482, 795, 476)], 2.75, (88, 84, 88, 185))
    return layer


def styled_mouth(kind):
    layer = Image.new('RGBA', SOURCE_SIZE)
    draw = ImageDraw.Draw(layer)
    if kind == 'mouthRound':
        oval = cubic_points((638, 669), [(674, 669, 687, 701, 670, 722),
                            (652, 745, 611, 738, 600, 714), (593, 693, 602, 674, 638, 669)])
        draw.polygon(oval, fill=INK)
        brush(draw, (613, 717), [(628, 723, 650, 727, 666, 717)], 4, (156, 147, 150, 240))
    else:
        smile = kind == 'mouthSmile'
        corners = 680 if smile else 687
        bottom = 716 if smile else 741
        outline = cubic_points((567, corners), [(597, 689, 622, 683, 641, 685),
                               (670, 686, 694, 684, 712, corners - 2),
                               (698, bottom - 15, 668, bottom, 639, bottom),
                               (613, bottom - 1, 584, bottom - 11, 567, corners)])
        draw.polygon(outline, fill=INK)
        teeth = cubic_points((583, corners + 6), [(624, 696, 663, 693, 698, corners + 4),
                              (682, 703, 656, 710, 635, 707), (612, 708, 599, 702, 583, corners + 6)])
        draw.polygon(teeth, fill=(251, 248, 247, 255))
        if kind == 'mouthTongue':
            tongue = cubic_points((612, 717), [(628, 706, 661, 706, 675, 716),
                                  (682, 747, 673, 773, 647, 779), (619, 782, 609, 754, 612, 717)])
            draw.polygon(tongue, fill=INK)
            inside = cubic_points((618, 723), [(633, 714, 657, 714, 668, 721),
                                 (673, 748, 666, 767, 646, 772), (624, 772, 617, 750, 618, 723)])
            draw.polygon(inside, fill=(179, 168, 175, 255))
            brush(draw, (644, 720), [(642, 735, 642, 748, 646, 756)], 3, (97, 86, 90, 255))
        elif not smile:
            brush(draw, (614, 728), [(629, 721, 658, 721, 672, 727)], 6, (142, 129, 135, 255))
    if kind != 'mouthTongue':
        lower_y = {'mouthSmile': 727, 'mouthRound': 747, 'mouthOpen': 753}[kind]
        brush(draw, (618, lower_y), [(632, lower_y + 4, 653, lower_y + 4, 665, lower_y)],
              3, (91, 86, 88, 172))
    return layer


def separate_head(source, cleaned):
    # Follow the illustrated jaw beneath the face, then extend a matching neck
    # print behind the seam to support tilt and turns without a transparent slit.
    cut_x = [0, 350, 399, 431, 451, 474, 520, 573, 631, 685, 737, 779, 808, 831, 875, 1253]
    cut_y = [707, 742, 769, 758, 688, 729, 778, 830, 847, 843, 810, 769, 723, 749, 763, 707]
    y, x = np.indices((SOURCE_SIZE[1], SOURCE_SIZE[0]))
    seam = PchipInterpolator(cut_x, cut_y)(x[0])[None, :] - y
    original_alpha = np.asarray(source.getchannel('A'), dtype=np.float32)
    cleaned.putalpha(Image.fromarray(np.uint8(original_alpha * np.clip(.5 + seam / 12, 0, 1))))
    body = source.copy()
    body.putalpha(Image.fromarray(np.uint8(original_alpha * np.clip(.8 - seam / 12, 0, 1))))

    neck = shape_mask([[(456, 783), (466, 712), (520, 759), (582, 790), (651, 800),
                        (714, 773), (809, 704), (817, 831), (783, 891), (493, 892)]], 6)
    neck_value = np.asarray(source)[np.minimum(y + 100, SOURCE_SIZE[1] - 1), x].copy()
    neck_value[..., 3] = np.uint8(np.minimum(original_alpha, np.asarray(neck)))
    return Image.alpha_composite(Image.fromarray(neck_value), body), cleaned


def fit(layer):
    fitted = layer.resize(tuple(round(n * SCALE) for n in SOURCE_SIZE), Image.Resampling.LANCZOS)
    offset = tuple(round(dst - src * SCALE) for src, dst in zip(ORIGINAL_EYE_MIDPOINT, RIG_EYE_MIDPOINT))
    canvas = Image.new('RGBA', CANVAS_SIZE)
    canvas.alpha_composite(fitted, offset)
    return canvas


def main():
    with Image.open(SOURCE) as image:
        original = image.convert('RGBA')
    if original.size != SOURCE_SIZE:
        raise ValueError(f'Expected the {SOURCE_SIZE[0]} px artwork used to mark the rig anchors.')
    brow_area = shape_mask(BROW_SHAPES, 1.3)
    eye_area = Image.fromarray(np.minimum(np.asarray(shape_mask(EYE_SHAPES, 1.7)), 255 - np.asarray(brow_area)))
    mouth_area = shape_mask([MOUTH_SHAPE], 1.7)
    repair_area = shape_mask([*EYE_SHAPES, *BROW_SHAPES, MOUTH_SHAPE], 2.5)
    source_ink = np.asarray(original.convert('L'), dtype=np.float32)
    paper = repair_plate(source_ink, repair_area)
    replacement = np.asarray(repair_area, dtype=np.float32) / 255
    clean = Image.fromarray(np.uint8(source_ink * (1 - replacement) + paper * replacement)).convert('RGBA')
    base, head = separate_head(original, clean)
    resting_mouth = ink_details(source_ink, paper, mouth_area)
    rig = {
        'base': base,
        'head': head,
        'brows': ink_details(source_ink, paper, brow_area),
        'eyesOpen': ink_details(source_ink, paper, eye_area),
        'eyesClosed': closed_eyes(),
        'mouthClosed': resting_mouth,
        'mouthFrown': bend_lip_corners(resting_mouth, (642, 695), 68, 15),
        **{kind: styled_mouth(kind) for kind in ('mouthOpen', 'mouthSmile', 'mouthRound', 'mouthTongue')},
    }
    OUTPUT.mkdir(parents=True, exist_ok=True)
    layers = {name: fit(image) for name, image in rig.items()}
    for name, layer in layers.items():
        layer.save(OUTPUT / f'{name}.png', optimize=True)
    preview = layers['base'].copy()
    for name in ('head', 'eyesOpen', 'brows', 'mouthClosed'):
        preview.alpha_composite(layers[name])
    preview.resize((256, 256), Image.Resampling.LANCZOS).save(OUTPUT / 'preview.webp', quality=95, method=6)
    print('Prepared the Manga Ink portrait with independent eyes and eyebrows.')


if __name__ == '__main__':
    main()
