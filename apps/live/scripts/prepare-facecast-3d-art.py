"""Package the illustrated Stylized 3D and Nori Facecast V2 rigs."""

from argparse import ArgumentParser
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageOps

from facecast_raster_art import RIG_SIZE, clean_neutral_alpha, prepare_portrait_rig


LIVE = Path(__file__).resolve().parents[1]
SOURCE = LIVE / 'facecast-v2' / 'art-source' / 'avatars'
OUTPUT = LIVE / 'public' / 'facecast-v2' / 'art' / 'avatars'


def paired_visor_mask(left):
    return [left, [(1252-x, y) for x, y in left]]


NORI = {
    'source': 'nori-3d', 'source_eyes': (626, 517), 'rig_eyes': (512, 428), 'scale': .79,
    'brows': paired_visor_mask([(396, 445), (415, 428), (453, 421), (492, 424), (525, 435),
                                (539, 452), (535, 469), (513, 478), (464, 472), (419, 483), (397, 475)]),
    'eyes': paired_visor_mask([(387, 506), (408, 483), (432, 476), (469, 472), (506, 479),
                               (530, 496), (536, 524), (518, 555), (490, 569), (442, 571),
                               (408, 558), (391, 535)]),
    'blink': paired_visor_mask([(390, 501), (418, 485), (467, 478), (515, 486), (539, 504),
                                (540, 538), (513, 560), (447, 564), (408, 553), (391, 533)]),
    'closed_lips': [[(548, 626), (568, 613), (600, 616), (626, 620), (655, 615), (687, 612),
                     (707, 629), (708, 650), (691, 669), (662, 679), (627, 683), (594, 679), (561, 668), (548, 653)]],
    'open_lips': [[(565, 625), (583, 608), (613, 600), (646, 601), (673, 608), (690, 622),
                   (697, 644), (688, 670), (665, 688), (635, 698), (601, 694), (573, 680), (560, 653)]],
    'neck': [(0, 749), (369, 766), (435, 803), (520, 830), (636, 836), (756, 830), (821, 802), (895, 759), (1254, 749)],
    'lip_center': (627, 645), 'lip_width': 57, 'frown_curve': 21, 'tongue_start': 654,
}


STYLIZED_3D = {
    'source': 'stylized-3d', 'source_eyes': (636, 506), 'rig_eyes': (512, 436), 'scale': .76,
    'brows': [
        [(413, 454), (431, 432), (466, 420), (503, 418), (538, 424), (566, 436), (577, 457),
         (575, 470), (557, 475), (531, 462), (505, 455), (470, 453), (437, 458), (415, 468)],
        [(689, 456), (701, 436), (732, 424), (766, 419), (798, 419), (828, 432), (849, 453),
         (855, 466), (842, 469), (815, 457), (786, 454), (756, 458), (725, 467), (701, 475), (689, 470)],
    ],
    'eyes': [
        [(433, 502), (442, 480), (464, 469), (492, 466), (524, 468), (553, 478), (570, 496),
         (578, 522), (567, 542), (529, 554), (487, 555), (450, 544), (432, 526)],
        [(691, 515), (701, 486), (725, 474), (754, 469), (788, 469), (814, 477), (831, 494),
         (836, 519), (824, 541), (790, 551), (751, 554), (718, 549), (695, 538)],
    ],
    'blink': [
        [(430, 501), (448, 480), (477, 474), (514, 474), (544, 482), (566, 493), (578, 514),
         (577, 537), (556, 552), (514, 557), (479, 557), (449, 547), (433, 532)],
        [(687, 514), (703, 488), (731, 478), (766, 473), (799, 474), (826, 483), (837, 504),
         (839, 528), (823, 546), (796, 556), (756, 557), (718, 550), (694, 535)],
    ],
    'closed_lips': [[(539, 676), (574, 667), (619, 668), (661, 668), (707, 665), (742, 673),
                     (744, 689), (725, 705), (693, 717), (647, 729), (612, 727), (571, 715), (546, 700)]],
    'open_lips': [[(535, 678), (564, 657), (600, 652), (637, 653), (675, 652), (715, 654),
                   (742, 671), (749, 695), (736, 733), (706, 765), (672, 782), (635, 788),
                   (598, 783), (564, 766), (542, 738), (534, 708)]],
    'neck': [(0, 790), (318, 801), (447, 829), (521, 855), (637, 874), (753, 854),
             (831, 828), (956, 799), (1254, 788)],
    'lip_center': (638, 691), 'lip_width': 85, 'frown_curve': 26, 'tongue_sample': (638, 740), 'tongue_start': 724,
}
RIGS = {'STYLIZED_3D': STYLIZED_3D, 'NORI': NORI}


def visor_tongue(open_lips, speaking, profile):
    """Use an emissive cyan glyph for Nori's visor expression."""
    pixels=np.asarray(open_lips)
    light=pixels[..., 1]
    lit=(pixels[..., 3]>160)&(light>145)
    color=tuple(np.median(pixels[..., :3][lit],axis=0).astype(int)) if np.any(lit) else (91,245,236)
    cx,_=profile['lip_center']
    start=profile['tongue_start']
    width=profile['lip_width']*.55
    glyph=Image.new('RGBA',speaking.size)
    draw=ImageDraw.Draw(glyph)
    draw.rounded_rectangle((cx-width/2,start,cx+width/2,start+width*1.21),radius=width/2,fill=(*color,232))
    core=tuple(min(255,value+27) for value in color)
    draw.arc((cx-width*.33,start+width*.18,cx+width*.33,start+width*.92),18,162,fill=(*core,248),width=2)
    glow=glyph.filter(ImageFilter.GaussianBlur(5.5))
    return Image.alpha_composite(Image.alpha_composite(open_lips,glow),glyph)


def sculpted_tongue(open_lips, speaking, profile):
    """Extend the portrait's own speaking texture into a softly lit tongue pose."""
    x, y = profile['tongue_sample']
    width = round(.60 * profile['lip_width'])
    height = round(.83 * profile['lip_width'])
    texture = speaking.crop((x-29, y-13, x+29, y+11)).resize((width, height), Image.Resampling.LANCZOS)
    pixels = np.array(texture, dtype=np.float32)
    yy, xx = np.ogrid[:height, :width]
    # A rounded surface rolls into shade at both sides and near the tip.
    exposure = 1-.28*((xx-(width-1)/2)/(width/2))**2 - .10*(yy/height)**2
    pixels[..., :3] *= exposure[..., None]
    pigment = Image.fromarray(np.uint8(np.clip(pixels, 0, 255)))
    mask = Image.new('L', pigment.size)
    ImageDraw.Draw(mask).rounded_rectangle((1, 0, width-2, height-2), radius=width*.44, fill=255)
    pigment.putalpha(mask.filter(ImageFilter.GaussianBlur(1.25)))
    result = open_lips.copy()
    result.alpha_composite(pigment, (x-width//2, profile['tongue_start']))
    return result


def fitted_accessory(source_path, max_edge):
    """Fit a hand or companion to the shared layer canvas at its own aspect ratio."""
    with Image.open(source_path) as source:
        cleaned = clean_neutral_alpha(source.convert('RGBA'))
    subject = cleaned.crop(cleaned.getchannel('A').getbbox())
    subject.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
    result = Image.new('RGBA', RIG_SIZE)
    result.alpha_composite(subject, ((result.width-subject.width)//2, (result.height-subject.height)//2))
    return result


def prepare(rig):
    profile = RIGS[rig]
    hand = fitted_accessory(SOURCE / f"{profile['source']}-hand.png", 480)
    pet = fitted_accessory(SOURCE / f"{profile['source']}-pet.png", 600)
    tongue_artist = visor_tongue if rig == 'NORI' else sculpted_tongue
    prepare_portrait_rig(rig, profile, SOURCE, OUTPUT, tongue_artist=tongue_artist)
    output = OUTPUT / rig
    hand.save(output / 'handLeft.png', optimize=True)
    ImageOps.mirror(hand).save(output / 'handRight.png', optimize=True)
    pet.save(output / 'pet.png', optimize=True)


if __name__ == '__main__':
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('rigs', nargs='*', metavar='RIG', help='STYLIZED_3D, NORI, or omit to prepare both.')
    rigs = parser.parse_args().rigs
    unknown = set(rigs).difference(RIGS)
    if unknown:
        parser.error(f"Unknown rig: {', '.join(sorted(unknown))}")
    for rig in rigs or RIGS:
        prepare(rig)
