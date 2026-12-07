"""Prepare the illustrated Semi-realistic portrait layers for release."""

from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy.ndimage import gaussian_filter
from scipy.sparse import coo_matrix
from scipy.sparse.linalg import spsolve

from facecast_raster_art import bend_lip_corners, ink_from_plate


LIVE = Path(__file__).resolve().parents[1]
SOURCE = LIVE / 'facecast-v2' / 'art-source' / 'avatars'
DEST = LIVE / 'public' / 'facecast-v2' / 'art' / 'avatars' / 'SEMI_REALISTIC'
ART_SIZE = 1024
SOURCE_EYES = (641, 408)
RIG_EYES = (512, 382)
SOURCE_SCALE = 0.73
EXPRESSIONS_BOX = (409, 326, 869, 704)


def matte(size, polygon, softness=4):
    result = Image.new('L', size)
    ImageDraw.Draw(result).polygon(polygon, fill=255)
    return result.filter(ImageFilter.GaussianBlur(softness))


def with_matte(image, mask):
    result = image.copy()
    alpha = np.asarray(result.getchannel('A'), dtype=np.float32)
    result.putalpha(Image.fromarray(np.uint8(alpha * np.asarray(mask) / 255)))
    return result


def repair_features(image, masks):
    original = np.array(image, dtype=np.float32)
    combined = np.maximum.reduce([np.asarray(mask) for mask in masks]) / 255
    missing = combined >= 0.05
    ys, xs = np.where(missing)
    ids = np.full(missing.shape, -1, np.int32)
    ids[ys, xs] = np.arange(len(ys))
    indexes = np.arange(len(ys))
    rows, columns, weights = [indexes], [indexes], [np.full(len(ys), 4.0)]
    known = np.zeros((len(ys), 3), np.float32)
    for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
        neighbours = ids[ys + dy, xs + dx]
        unknown = neighbours >= 0
        rows.append(indexes[unknown])
        columns.append(neighbours[unknown])
        weights.append(np.full(unknown.sum(), -1.0))
        boundary = ~unknown
        known[boundary] += original[ys[boundary] + dy, xs[boundary] + dx, :3]
    diffusion = coo_matrix(
        (np.concatenate(weights), (np.concatenate(rows), np.concatenate(columns))),
        shape=(len(ys), len(ys)),
    ).tocsc()
    patch = spsolve(diffusion, known)
    # Reapply fine grain sampled from nearby unretouched cheek skin.
    cheek = original[470:543, 475:543, :3]
    grain = (cheek - gaussian_filter(cheek, sigma=(2, 2, 0))).mean(axis=2)
    patch += grain[ys % grain.shape[0], xs % grain.shape[1], None] * combined[ys, xs, None] * .7
    clean = original.copy()
    clean[ys, xs, :3] = patch
    mix = combined[:, :, None]
    return Image.fromarray(np.uint8(np.clip(mix * clean + (1 - mix) * original, 0, 255)))


def on_rig(image):
    # Apply one common affine transform to every state so neck, eyes and mouth
    # remain registered under camera tracking and OBS publication.
    x = SOURCE_EYES[0] - RIG_EYES[0] / SOURCE_SCALE
    y = SOURCE_EYES[1] - RIG_EYES[1] / SOURCE_SCALE
    return image.transform(
        (ART_SIZE, ART_SIZE), Image.Transform.AFFINE,
        (1 / SOURCE_SCALE, 0, x, 0, 1 / SOURCE_SCALE, y),
        resample=Image.Resampling.BICUBIC,
    )


def read_expression(name, size):
    target = Image.new('RGBA', size)
    with Image.open(SOURCE / f'portrait-{name}.webp') as patch:
        target.paste(patch.convert('RGBA'), EXPRESSIONS_BOX[:2])
    return target


def mouth_pose(image, size, scale_x, scale_y, tongue=False):
    cx, cy = 643, 629
    box = (552, 584, 733, 682)
    cutout = matte(size, [(553, 624), (580, 598), (617, 585), (660, 586), (713, 604),
                         (732, 629), (702, 664), (663, 677), (619, 676), (579, 657)], 7)
    art = with_matte(image, cutout).crop(box)
    if tongue:
        paint = Image.new('RGBA', art.size)
        draw = ImageDraw.Draw(paint)
        draw.ellipse((66, 52, 121, 78), fill=(171, 86, 86, 183))
        draw.ellipse((80, 54, 107, 67), fill=(227, 128, 128, 152))
        paint = paint.filter(ImageFilter.GaussianBlur(2.4))
        art = Image.alpha_composite(art, paint)
    width, height = round(art.width * scale_x), round(art.height * scale_y)
    transformed = art.resize((width, height), Image.Resampling.LANCZOS)
    result = Image.new('RGBA', size)
    result.paste(transformed, (cx - width // 2, cy - height // 2))
    return result


def main():
    with Image.open(SOURCE / 'portrait-neutral.webp') as source:
        neutral = source.convert('RGBA')
    size = neutral.size
    blink = read_expression('blink-speaking', size)
    smile = read_expression('smile', size)
    eye_left = matte(size, [(458, 390), (468, 357), (497, 342), (547, 337), (587, 345), (609, 365),
                            (627, 404), (612, 430), (590, 448), (550, 452), (505, 448), (474, 431)], 5)
    eye_right = matte(size, [(654, 404), (668, 360), (702, 341), (751, 337), (793, 345), (817, 367),
                             (826, 398), (813, 429), (788, 446), (744, 452), (696, 450), (671, 434)], 5)
    brow_left = matte(size, [(450, 369), (467, 355), (490, 345), (517, 346), (554, 349), (585, 355),
                            (612, 360), (626, 371), (619, 381), (591, 374), (550, 368), (520, 365),
                            (485, 368), (461, 379)], 4)
    brow_right = matte(size, [(644, 372), (669, 361), (700, 352), (729, 347), (767, 345), (798, 346),
                             (824, 352), (841, 365), (836, 379), (814, 373), (783, 367), (749, 365),
                             (713, 370), (678, 373), (658, 381)], 4)
    brows = np.maximum(np.asarray(brow_left), np.asarray(brow_right))
    eyes = Image.fromarray(np.minimum(np.maximum(np.asarray(eye_left), np.asarray(eye_right)), 255 - brows))
    lips = matte(size, [(540, 611), (550, 584), (592, 568), (646, 562), (695, 567), (737, 588),
                        (750, 614), (742, 649), (721, 671), (674, 684), (613, 684), (567, 671), (546, 648)], 8)
    eyebrows = Image.fromarray(brows)
    face = repair_features(neutral, (eyes, eyebrows, lips))
    lip_pigment = ink_from_plate(neutral, face, lips)
    yy, xx = np.ogrid[:size[1], :size[0]]
    seam = 778 - 56 * np.minimum(1, np.abs(xx - SOURCE_EYES[0]) / 205) ** 1.6
    body_region = Image.fromarray(np.uint8(255 * np.clip((yy - seam + 19) / 15, 0, 1)))
    head_region = Image.fromarray(np.uint8(255 * np.clip((seam + 17 - yy) / 19, 0, 1)))
    layers = {
        'base': with_matte(neutral, body_region),
        'head': with_matte(face, head_region),
        'brows': with_matte(neutral, eyebrows),
        'eyesOpen': with_matte(neutral, eyes),
        'eyesClosed': with_matte(blink, eyes),
        'mouthClosed': with_matte(neutral, lips),
        'mouthOpen': with_matte(blink, lips),
        'mouthSmile': with_matte(smile, lips),
        'mouthFrown': bend_lip_corners(lip_pigment, (643, 626), 68, 13),
        'mouthRound': mouth_pose(blink, size, .57, .99),
        'mouthTongue': mouth_pose(blink, size, .91, .98, tongue=True),
    }
    DEST.mkdir(parents=True, exist_ok=True)
    for name, image in layers.items():
        on_rig(image).save(DEST / f'{name}.png', optimize=True)
    on_rig(neutral).resize((256, 256), Image.Resampling.LANCZOS).save(
        DEST / 'preview.webp', quality=94, alpha_quality=100, method=6,
    )


if __name__ == '__main__':
    main()
