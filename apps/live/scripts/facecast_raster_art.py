"""Geometry and cutouts for release-time Facecast portrait rigs."""

import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy.ndimage import binary_dilation, distance_transform_edt, gaussian_filter, label
from scipy.sparse import coo_matrix
from scipy.sparse.linalg import spsolve


RIG_SIZE = (1024, 1024)


def feature_mask(size, paths, feather=2.5):
    mask = Image.new('L', size)
    draw = ImageDraw.Draw(mask)
    for points in paths:
        draw.polygon(points, fill=255)
    return mask.filter(ImageFilter.GaussianBlur(feather))


def recover_skin(image, masks, *, boundary_colors=None):
    """Leave a continuous colour field underneath the independent feature art."""
    values = np.asarray(image, dtype=np.float32)
    mix = np.maximum.reduce([np.asarray(mask) for mask in masks]) / 255
    selected = mix > .045
    y, x = np.where(selected)
    indexes = np.arange(x.size)
    grid = np.full(selected.shape, -1, dtype=np.int32)
    grid[selected] = indexes
    rows, columns, coefficients = [indexes], [indexes], [np.full(x.size, 4.)]
    boundary = np.zeros((x.size, 3), dtype=np.float32)
    skin_edge = gaussian_filter(
        values[..., :3] if boundary_colors is None else boundary_colors,
        sigma=(1.5, 1.5, 0),
    )
    for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0)):
        adjacent = grid[y + dy, x + dx]
        interior = adjacent >= 0
        rows.append(indexes[interior])
        columns.append(adjacent[interior])
        coefficients.append(np.full(interior.sum(), -1.))
        edge = ~interior
        boundary[edge] += skin_edge[y[edge] + dy, x[edge] + dx]
    equations = coo_matrix((np.concatenate(coefficients), (np.concatenate(rows), np.concatenate(columns))),
                           shape=(x.size, x.size)).tocsc()
    plate = values.copy()
    plate[y, x, :3] = spsolve(equations, boundary)
    return Image.fromarray(np.uint8(np.clip(plate * mix[..., None] + values * (1 - mix[..., None]), 0, 255)))


def recover_cel_skin(image, masks, *, samples):
    """Estimate the feature underpaint from nearby skin in a cel-shaded portrait."""
    values = np.asarray(image, dtype=np.float32)
    rgb = values[..., :3]
    excluded = np.maximum.reduce([np.asarray(mask) for mask in masks]) > 12
    near_skin = np.logical_or.reduce([
        np.max(np.abs(rgb - rgb[y, x]), axis=2) <= 29 for x, y in samples
    ])
    valid = near_skin & ~excluded & (values[..., 3] > 225)
    nearest = distance_transform_edt(~valid, return_distances=False, return_indices=True)
    return recover_skin(image, masks, boundary_colors=rgb[tuple(nearest)])


def ink_from_plate(image, plate, mask):
    """Extract opaque coloured ink and soft lights instead of moving skin patches."""
    original = np.asarray(image, dtype=np.float32) / 255
    skin = np.asarray(plate, dtype=np.float32)[..., :3] / 255
    difference = original[..., :3] - skin
    lightening = difference / np.maximum(.001, 1 - skin)
    darkening = -difference / np.maximum(.001, skin)
    alpha = np.max(np.maximum(lightening, darkening), axis=2).clip(0, 1)
    drawing = np.clip(skin + difference / np.maximum(alpha[..., None], .001), 0, 1)
    coverage = original[..., 3] * np.asarray(mask) * alpha
    return Image.fromarray(np.uint8(np.dstack((drawing * 255, coverage))))


def split_portrait(neutral, face, neck_seam):
    """Separate the head and leave the overlapping collar ready for neck motion."""
    width, height = neutral.size
    y = np.arange(height)[:, None]
    seam = np.interp(np.arange(width), [point[0] for point in neck_seam], [point[1] for point in neck_seam])
    weight = np.clip(.5 + (seam[None, :] - y) / 14, 0, 1)
    original = np.asarray(neutral.getchannel('A'), dtype=np.float32) / 255
    head_alpha = original * weight
    body_alpha = (original - head_alpha) / np.maximum(1 - head_alpha, .001)
    head, body = face.copy(), neutral.copy()
    head.putalpha(Image.fromarray(np.uint8(head_alpha * 255)))
    body.putalpha(Image.fromarray(np.uint8(body_alpha * 255)))
    return body, head


def relocate(layer, source, target, scale_x=1., scale_y=1.):
    """Place an independently posed feature on the neutral portrait's anchors."""
    return layer.transform(layer.size, Image.Transform.AFFINE,
                           (1/scale_x, 0, source[0]-target[0]/scale_x, 0, 1/scale_y, source[1]-target[1]/scale_y),
                           Image.Resampling.BICUBIC)


def on_rig(layer, source_eye_midpoint, rig_eye_midpoint, scale):
    return layer.transform(RIG_SIZE, Image.Transform.AFFINE,
                           (1/scale, 0, source_eye_midpoint[0]-rig_eye_midpoint[0]/scale,
                            0, 1/scale, source_eye_midpoint[1]-rig_eye_midpoint[1]/scale),
                           Image.Resampling.BICUBIC)


def clean_neutral_alpha(image):
    """Discard detached antialias flecks and retain the original portrait edge."""
    alpha = np.asarray(image.getchannel('A'))
    islands, _ = label(alpha >= 27, structure=np.ones((3, 3), dtype=bool))
    counts = np.bincount(islands.ravel())
    counts[0] = 0
    if not np.any(counts):
        raise ValueError('The illustration has no visible subject.')
    support = binary_dilation(counts[islands] >= 24, iterations=3)
    result = image.copy()
    result.putalpha(Image.fromarray(np.where(support, alpha, 0).astype(np.uint8)))
    return result


def bend_lip_corners(layer, center, half_width, amount):
    """Bend the painted lip line while preserving its original ink and highlights."""
    bounds = layer.getbbox()
    if not bounds:
        return layer
    left, top, right, bottom = bounds
    height = bottom - top
    plate = layer.crop((left, top, right, bottom))
    output = Image.new('RGBA', layer.size)
    pad = int(abs(amount)) + 4
    edges = np.linspace(0, plate.width, 10, dtype=int)
    strips = []
    for x0, x1 in zip(edges[:-1], edges[1:]):
        if x0 == x1:
            continue
        def lift(x):
            return amount * min(1., abs((left+x-center[0])/half_width))**1.7
        y0, y1 = pad+lift(x0), pad+lift(x1)
        strips.append(((x0, 0, x1, height+2*pad), (x0, -y0, x0, height+2*pad-y0,
                                                     x1, height+2*pad-y1, x1, -y1)))
    curved = plate.transform((plate.width, height+2*pad), Image.Transform.MESH, strips, Image.Resampling.BICUBIC)
    output.alpha_composite(curved, (left, top-pad))
    return output


def tongue_variant(open_lips, speaking, profile):
    center, _ = profile['lip_center']
    start = profile['tongue_start']
    width = profile['lip_width'] * .68
    height = profile['lip_width'] * .73
    left, right, base = center-width/2, center+width/2, start+height
    sample = speaking.getpixel(profile['tongue_sample'])[:3]
    color = tuple(min(255, int(value*1.07+4)) for value in sample)
    outline = tuple(max(0, int(value*.53)) for value in sample)
    light = tuple(min(255, int(value*1.18+15)) for value in color)
    pigment = Image.new('RGBA', speaking.size)
    tip = ImageDraw.Draw(pigment)
    tip.rounded_rectangle((left, start, right, base), radius=width*.48, fill=color, outline=outline, width=2)
    tip.ellipse((center-width*.21,start+height*.51,center+width*.17,start+height*.66),fill=(*light,125))
    tip.line((center+1,start+7,center+1,start+height*.47), fill=(*outline,160), width=2)
    return Image.alpha_composite(open_lips, pigment.filter(ImageFilter.GaussianBlur(.85)))


def prepare_portrait_rig(key, profile, source_dir, output_dir, *,
                         tongue_artist=tongue_variant, skin_artist=recover_skin):
    """Fit independent portrait expressions and package the registered 1024px layers."""
    prefix = profile['source']
    with Image.open(source_dir / f'{prefix}-neutral.png') as source:
        neutral = clean_neutral_alpha(source.convert('RGBA'))
    with Image.open(source_dir / f'{prefix}-blink-speaking.png') as source:
        speaking = source.convert('RGBA')
    if speaking.size != neutral.size or neutral.size != (1254, 1254):
        raise ValueError(f'{key} needs matching 1254px neutral and expression illustrations.')
    brows, eyes, closed = [feature_mask(neutral.size, profile[name]) for name in ('brows', 'eyes', 'closed_lips')]
    blink, opened = [feature_mask(speaking.size, profile[name]) for name in ('blink', 'open_lips')]
    skin = skin_artist(neutral, (brows, eyes, closed))
    expression_skin = skin_artist(speaking, (blink, opened))
    if profile.get('registered_eye_reference'):
        skin = Image.composite(expression_skin, skin, eyes)
    body, head = split_portrait(neutral, skin, profile['neck'])
    rest = ink_from_plate(neutral, skin, closed)
    open_lips = ink_from_plate(speaking, expression_skin, opened)
    center, width = profile['lip_center'], profile['lip_width']
    smile = relocate(open_lips, center, center, scale_x=1.13, scale_y=.54)
    art = {
        'base': body,
        'head': head,
        'brows': ink_from_plate(neutral, skin, brows),
        'eyesOpen': ink_from_plate(neutral, skin, eyes),
        'eyesClosed': ink_from_plate(speaking, expression_skin, blink),
        'mouthClosed': rest,
        'mouthSmile': bend_lip_corners(smile, center, width, -7),
        'mouthFrown': bend_lip_corners(rest, center, width, profile.get('frown_curve', 10)),
        'mouthOpen': open_lips,
        'mouthRound': relocate(open_lips, center, center, scale_x=.61, scale_y=1.04),
        'mouthTongue': tongue_artist(open_lips, speaking, profile),
    }
    destination = output_dir / key
    destination.mkdir(parents=True, exist_ok=True)
    fitted = {name: on_rig(layer, profile['source_eyes'], profile['rig_eyes'], profile['scale']) for name, layer in art.items()}
    for name, layer in fitted.items():
        layer.save(destination / f'{name}.png', optimize=True)
    portrait = fitted['base'].copy()
    for name in ('head', 'brows', 'eyesOpen', 'mouthClosed'):
        portrait.alpha_composite(fitted[name])
    portrait.resize((256, 256), Image.Resampling.LANCZOS).save(destination / 'preview.webp', quality=95, method=6)
    print(f'Prepared {key} with {len(fitted)} independent portrait layers.')
