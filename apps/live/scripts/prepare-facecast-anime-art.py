"""Package the illustrated Japanese anime rigs for Facecast V2."""

from argparse import ArgumentParser
from functools import partial
from pathlib import Path

from facecast_hana_art import HANA
from facecast_raster_art import prepare_portrait_rig, recover_cel_skin


LIVE = Path(__file__).resolve().parents[1]
SOURCE = LIVE / 'facecast-v2' / 'art-source' / 'avatars'
OUTPUT = LIVE / 'public' / 'facecast-v2' / 'art' / 'avatars'


PORTRAITS = {
    'REN': {
        'source': 'ren-anime',
        'source_eyes': (626, 482),
        'rig_eyes': (512, 418),
        'scale': .80,
        'skin_samples': [(510, 532), (759, 540), (707, 415), (691, 592)],
        'brows': [
            [(455, 429), (477, 430), (499, 435), (525, 442), (552, 455), (556, 466),
             (532, 460), (504, 451), (480, 445), (457, 444)],
            [(659, 468), (679, 454), (704, 443), (732, 434), (758, 429), (779, 427),
             (783, 437), (763, 442), (741, 447), (714, 456), (684, 467), (665, 479)],
        ],
        'eyes': [
            [(452, 464), (477, 457), (501, 460), (523, 464), (550, 473), (575, 484),
             (591, 497), (594, 507), (576, 512), (554, 514), (527, 520), (501, 519),
             (480, 511), (466, 493)],
            [(651, 500), (667, 483), (690, 471), (715, 464), (744, 457), (775, 455),
             (800, 459), (808, 472), (792, 489), (785, 504), (766, 516), (734, 519),
             (705, 516), (677, 514), (656, 509)],
        ],
        'blink': [
            [(449, 486), (467, 483), (489, 483), (517, 486), (546, 484), (570, 490),
             (590, 502), (597, 518), (576, 518), (548, 525), (522, 527), (495, 525),
             (473, 522), (455, 514)],
            [(651, 506), (673, 490), (703, 483), (731, 485), (761, 482), (794, 481),
             (807, 488), (802, 511), (778, 520), (750, 525), (717, 527),
             (686, 523), (656, 519)],
        ],
        'closed_lips': [
            [(573, 658), (599, 655), (627, 656), (664, 654), (692, 656), (694, 666),
             (675, 676), (654, 682), (641, 695), (615, 696), (601, 682), (577, 672)],
        ],
        'open_lips': [
            [(570, 653), (594, 644), (624, 643), (655, 646), (685, 649), (693, 661),
             (688, 681), (674, 701), (650, 717), (621, 718), (598, 709), (579, 686)],
        ],
        'neck': [(0, 762), (400, 762), (467, 777), (516, 818), (573, 839), (627, 847),
                 (690, 838), (748, 820), (803, 778), (864, 762), (1254, 762)],
        'lip_center': (626, 662),
        'lip_width': 56,
        'frown_curve': 13,
        'tongue_sample': (625, 698),
        'tongue_start': 690,
    },
    'HANA': HANA,
}


if __name__ == '__main__':
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('rigs', nargs='*', metavar='RIG', help='Rig IDs, or omit to prepare every anime portrait.')
    rigs = parser.parse_args().rigs
    unknown = set(rigs).difference(PORTRAITS)
    if unknown:
        parser.error(f"Unknown rig: {', '.join(sorted(unknown))}")
    for rig in rigs or PORTRAITS:
        profile = PORTRAITS[rig]
        skin_artist = partial(recover_cel_skin, samples=profile['skin_samples'])
        prepare_portrait_rig(rig, profile, SOURCE, OUTPUT, skin_artist=skin_artist)
