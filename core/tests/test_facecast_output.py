import base64
import json
import struct
import zlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart import facecast_output
from mymio_heart.facecast_v2_effect_assets import STYLES


URL = '/api/facecast/output'
V2_URL = '/api/facecast/v2/output'
AUTH = {'X-Mymio-Launchpad': '1'}
BUILT_IN = {'v': 1, 'avatar': 'mara', 'background': 'green', 'color': '#17232f', 'size': 100, 'mirror': True}
STUDIO_DESIGN = {
    'style': 'KAWAII_KOREAN',
    'name': 'My avatar',
    'parts': {'body': 'female', 'head': 'round', 'eyeY': -12, 'hair': 'braids'},
    'colors': {'primary': '#98613F', 'hair': '#1D1517', 'eyes': '#566D47'},
}
STUDIO_ART = {'finish': 'default', 'detail': 'default', 'outline': 0, 'intensity': 100}
FULL_STUDIO_PARTS = {
    'head': 'draconic', 'face': 'reptilian', 'brow': 'tufted', 'browY': -14, 'eye': 'slit', 'eyeY': 20,
    'nose': 'snout', 'noseY': -100, 'lip': 'fangs', 'mouthY': 100, 'cheek': 'scales', 'cheekShape': 'angular',
    'hair': 'coils', 'beard': 'chin-tuft', 'ear': 'bat', 'earY': 12, 'feature': 'bovine-wide-horns',
    'feature2': 'gill-slits', 'neckWidth': 35, 'neckLength': -10, 'clothes': 'fur-trimmed-coat',
    'classArmor': 'death-knight', 'weapon': 'bone-scythe', 'weaponSide': 'left', 'muzzle': 'elongated',
    'coat': 'short-fur', 'markings': 'countershade', 'tail': 'bovine', 'wings': 'bat', 'paws': 'claws',
    'pet': 'shelf-elf', 'petSide': 'left',
}
AVATAR_COLOUR = {
    'filter': 'soft-pastel', 'brightness': 14, 'hue': -35, 'contrast': -8,
    'gamma': 120, 'shadows': 22, 'saturation': -16,
}
FACECAST_V2_SOURCE = Path(__file__).resolve().parents[2] / 'apps/live/facecast-v2'
CHARACTER_MANIFEST = FACECAST_V2_SOURCE / 'bundledCharacters.json'
STUDIO_OPTIONS = json.loads((FACECAST_V2_SOURCE / 'appearanceStyleOptionsV2.json').read_text(encoding='utf-8'))


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as client:
        yield client


def png(width, height):
    def chunk(kind, value):
        return struct.pack('>I', len(value)) + kind + value + struct.pack('>I', zlib.crc32(kind + value))

    header = chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0))
    data = chunk(b'IDAT', zlib.compress(b'\0' * ((width * 4 + 1) * height)))
    end = chunk(b'IEND', b'')
    return facecast_output.PNG_DATA + base64.b64encode(b'\x89PNG\r\n\x1a\n' + header + data + end).decode()


def test_local_publish_survives_restart_and_preserves_previous_revision(tmp_path):
    design = {'name': 'Żółty smok', 'base': 'ashwing', 'colors': {'primary': '#aabbcc'},
              'features': {'eyes': 'wide'}, 'parts': {'head': 'draconic', 'browY': -19}}
    custom = {**BUILT_IN, 'avatar': design}
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as first:
        response = first.get(URL)
        assert response.json() == {'output': None}
        assert response.headers['cache-control'] == 'no-store'
        assert first.put(URL, json={'output': BUILT_IN}).status_code == 403

        initial = first.put(URL, headers=AUTH, json={'output': BUILT_IN})
        assert initial.status_code == 200 and initial.json()['output'] == BUILT_IN
        result = first.put(URL, headers=AUTH, json={'output': custom})
        assert result.status_code == 200
        assert result.headers['cache-control'] == 'no-store'
        assert result.json()['revision'] != initial.json()['revision']
        assert result.json()['output'] == custom

    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as restarted:
        assert restarted.get(URL).json() == result.json()
    assert json.loads((tmp_path / 'facecast' / 'output.json').read_bytes()) == result.json()
    assert 'Żółty smok' not in (tmp_path / 'metadata.json').read_text(encoding='utf-8')


def test_publish_is_desktop_only(tmp_path):
    with TestClient(create_app(tmp_path), client=('192.0.2.1', 50000)) as remote:
        assert remote.get(URL).status_code == 403
        assert remote.put(URL, headers=AUTH, json={'output': BUILT_IN}).status_code == 403


def test_png_layers_and_head_pivot_survive_publish(client):
    layer = png(4, 2)
    snapshot = {**BUILT_IN, 'avatar': 'custom', 'headX': 23, 'headY': 88,
                'layers': {'base': layer, 'head': layer, 'mouthOpen': layer},
                'interaction': {'waterHands': 'tracked', 'outfitTracking': True}}
    response = client.put(URL, headers=AUTH, json={'output': snapshot})
    assert response.status_code == 200
    assert response.json()['output'] == snapshot
    assert client.get(URL).json() == response.json()


def test_v2_publishes_extra_layers_without_replacing_v1(client, tmp_path):
    v2_url = '/api/facecast/v2/output'
    legacy = client.put(URL, headers=AUTH, json={'output': BUILT_IN}).json()
    assert client.get(v2_url).json() == {'output': None}

    layer = png(4, 4)
    rig = {
        **BUILT_IN, 'avatar': 'custom',
        'layers': dict.fromkeys(('base', 'head', 'eyesOpen', 'eyesClosed', 'mouthOpen', 'mouthClosed',
                                 'mouthSmile', 'mouthRound', 'mouthTongue', 'handLeft', 'handRight', 'pet', 'brows'), layer),
        'rigDesign': {'name': 'V2 fox', 'base': 'fox', 'colors': {}, 'features': {}, 'parts': {'pet': 'dog'}},
    }
    with client.websocket_connect('/ws/events?delivery=2') as updates:
        assert updates.receive_json()['type'] == 'connected'
        published = client.put(v2_url, headers=AUTH, json={'output': rig}).raise_for_status().json()
        assert updates.receive_json() == {'type': 'facecast_output_changed', 'facecast_version': 2}
    assert published['output'] == rig
    assert client.get(v2_url).json() == published
    assert json.loads((tmp_path / 'facecast' / 'output-v2.json').read_bytes()) == published
    assert client.put(URL, headers=AUTH, json={'output': rig}).status_code == 422
    assert client.get(URL).json() == legacy


def test_v2_restores_eye_position_for_a_bundled_avatar(client):
    v2_url = '/api/facecast/v2/output'
    variant = {**BUILT_IN, 'avatar': 'bundled-MANGA_INK', 'eyeFit': {'spread': -10, 'height': 3}}
    published = client.put(v2_url, headers=AUTH, json={'output': variant}).raise_for_status().json()
    assert published['output'] == variant
    assert client.get(v2_url).json() == published
    assert client.put(URL, headers=AUTH, json={'output': variant}).status_code == 422

    for invalid in (
        {**variant, 'avatar': 'mara'},
        {**variant, 'avatar': 'bundled-missing'},
        {**variant, 'eyeFit': {'spread': 11, 'height': 0}},
        {**variant, 'eyeFit': {'spread': 0, 'height': -4}},
        {**variant, 'eyeFit': {'spread': '-10', 'height': 3}},
    ):
        assert client.put(v2_url, headers=AUTH, json={'output': invalid}).status_code == 422
    assert client.get(v2_url).json() == published


def test_v2_preserves_bundled_character_look_across_restart(tmp_path):
    look = {'eyeSize': 115, 'mouthSize': 80, 'handSize': 125, 'glasses': 'round', 'cheeks': 'freckles'}
    snapshot = {**BUILT_IN, 'avatar': 'bundled-MANGA_INK', 'characterLook': look,
                'eyeFit': {'spread': -3, 'height': 1}, 'avatarColour': AVATAR_COLOUR}
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as client:
        published = client.put(V2_URL, headers=AUTH, json={'output': snapshot}).raise_for_status().json()
        assert published['output'] == snapshot
        assert client.put(URL, headers=AUTH, json={'output': {**BUILT_IN, 'characterLook': look}}).status_code == 422

    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as client:
        assert client.get(V2_URL).json() == published
        reset = {**BUILT_IN, 'avatar': snapshot['avatar'], 'eyeFit': snapshot['eyeFit']}
        assert client.put(V2_URL, headers=AUTH, json={'output': reset}).raise_for_status().json()['output'] == reset


def test_v2_rejects_invalid_character_looks_without_replacing_output(client):
    look = {'eyeSize': 90, 'mouthSize': 115, 'glasses': 'square', 'cheeks': 'blush'}
    previous = {**BUILT_IN, 'avatar': 'bundled-SEMI_REALISTIC'}
    published = client.put(V2_URL, headers=AUTH, json={'output': previous}).raise_for_status().json()
    bundle = {**previous, 'characterLook': look}
    for invalid in (
        {**bundle, 'avatar': 'studio', 'studioDesign': STUDIO_DESIGN},
        {**bundle, 'avatar': 'custom', 'layers': {'base': png(4, 2)}},
        {**bundle, 'avatar': 'bundled-missing'},
        {**bundle, 'characterLook': {**look, 'eyeSize': 116}},
        {**bundle, 'characterLook': {**look, 'mouthSize': 79}},
        {**bundle, 'characterLook': {**look, 'handSize': 64}},
        {**bundle, 'characterLook': {**look, 'handSize': 136}},
        {**bundle, 'characterLook': {**look, 'handSize': '110'}},
        {**bundle, 'characterLook': {**look, 'eyeSize': '90'}},
        {**bundle, 'characterLook': {**look, 'glasses': 'unknown'}},
        {**bundle, 'characterLook': {**look, 'cheeks': 'unknown'}},
        {**bundle, 'characterLook': {**look, 'extra': True}},
    ):
        assert client.put(V2_URL, headers=AUTH, json={'output': invalid}).status_code == 422
        assert client.get(V2_URL).json() == published


def test_v2_publishes_frame_rate_without_changing_legacy_snapshots(client):
    legacy = client.put(URL, headers=AUTH, json={'output': BUILT_IN}).raise_for_status().json()
    avatar = {**BUILT_IN, 'avatar': 'studio', 'studioDesign': STUDIO_DESIGN}
    for fps in (30, 60):
        snapshot = {**avatar, 'fps': fps}
        published = client.put(V2_URL, headers=AUTH, json={'output': snapshot}).raise_for_status().json()
        assert published['output'] == snapshot
        assert client.get(V2_URL).json() == published
        assert client.put(URL, headers=AUTH, json={'output': {**BUILT_IN, 'fps': fps}}).status_code == 422

    for fps in (24, 120, 60.0, '60', True):
        assert client.put(V2_URL, headers=AUTH, json={'output': {**avatar, 'fps': fps}}).status_code == 422
        assert client.get(V2_URL).json() == published

    default = client.put(V2_URL, headers=AUTH, json={'output': avatar}).raise_for_status().json()
    assert default['output'] == avatar
    assert client.get(URL).json() == legacy


def test_v2_publishes_and_restores_companion_arrangement(tmp_path):
    avatar = {**BUILT_IN, 'avatar': 'bundled-HANEUL'}
    companion = {'animal': 'avatar', 'position': 'left', 'hands': False,
                 'placement': {'species': 'rabbit', 'side': 'left', 'x': -.35, 'y': .24}}
    snapshot = {**avatar, 'companion': companion}
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as client:
        published = client.put(V2_URL, headers=AUTH, json={'output': snapshot}).raise_for_status().json()
        assert published['output'] == snapshot
        assert client.put(URL, headers=AUTH, json={'output': {**BUILT_IN, 'companion': companion}}).status_code == 422
        for invalid in (
            {**companion, 'animal': 'unknown'},
            {**companion, 'position': 'center'},
            {**companion, 'hands': 'false'},
            {**companion, 'placement': {**companion['placement'], 'x': 1.1}},
            {**companion, 'placement': {**companion['placement'], 'side': 'avatar'}},
            {**companion, 'placement': {**companion['placement'], 'species': 'unknown'}},
        ):
            assert client.put(V2_URL, headers=AUTH, json={'output': {**avatar, 'companion': invalid}}).status_code == 422
            assert client.get(V2_URL).json() == published

    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as client:
        assert client.get(V2_URL).json() == published
        disabled = {**avatar, 'companion': {'animal': 'none', 'position': 'avatar', 'hands': True}}
        assert client.put(V2_URL, headers=AUTH, json={'output': disabled}).raise_for_status().json()['output'] == disabled
        assert client.put(V2_URL, headers=AUTH, json={'output': avatar}).raise_for_status().json()['output'] == avatar


def test_v2_publishes_colour_for_bundled_studio_and_png_avatars(client, tmp_path):
    legacy = client.put(URL, headers=AUTH, json={'output': BUILT_IN}).raise_for_status().json()
    assert client.put(URL, headers=AUTH, json={'output': {**BUILT_IN, 'avatarColour': AVATAR_COLOUR}}).status_code == 422
    assert client.get(URL).json() == legacy

    for avatar in (
        {'avatar': 'bundled-HANA'},
        {'avatar': 'studio', 'studioDesign': STUDIO_DESIGN},
        {'avatar': 'custom', 'layers': {'base': png(4, 2)}},
    ):
        snapshot = {**BUILT_IN, **avatar, 'avatarColour': AVATAR_COLOUR}
        published = client.put(V2_URL, headers=AUTH, json={'output': snapshot}).raise_for_status().json()
        assert published['output'] == snapshot
        assert client.get(V2_URL).json() == published
        assert json.loads((tmp_path / 'facecast' / 'output-v2.json').read_bytes()) == published

    snapshot = {**BUILT_IN, 'avatar': 'bundled-HANA'}
    published = client.put(V2_URL, headers=AUTH, json={'output': snapshot}).raise_for_status().json()
    assert published['output'] == snapshot


def test_v2_rejects_invalid_colour_without_replacing_the_published_avatar(client):
    snapshot = {**BUILT_IN, 'avatar': 'bundled-HANA', 'avatarColour': AVATAR_COLOUR}
    published = client.put(V2_URL, headers=AUTH, json={'output': snapshot}).raise_for_status().json()

    invalid_changes = (
        {'filter': 'unknown'}, {'brightness': 101}, {'hue': -181}, {'contrast': -101},
        {'gamma': 24}, {'gamma': 251}, {'shadows': 101}, {'saturation': -101},
        {'shadows': True}, {'brightness': '14'}, {'gamma': 120.5}, {'unrecognized': 0},
    )
    invalid_colours = [{**AVATAR_COLOUR, **change} for change in invalid_changes]
    invalid_colours.append({key: value for key, value in AVATAR_COLOUR.items() if key != 'gamma'})
    for colour in invalid_colours:
        assert client.put(V2_URL, headers=AUTH, json={'output': {**snapshot, 'avatarColour': colour}}).status_code == 422
    assert client.get(V2_URL).json() == published


@pytest.mark.parametrize('style', sorted(STYLES))
def test_v2_publishes_every_body_build_and_modular_field_in_each_style(client, style):
    for body in ('female', 'male', 'androgynous', 'broad', 'petite', 'spectral'):
        design = {**STUDIO_DESIGN, 'style': style, 'parts': {**FULL_STUDIO_PARTS, 'body': body}}
        if body == 'male':
            options = STUDIO_OPTIONS[style]
            design['art'] = {
                **STUDIO_ART, 'finish': options['finishes'][-1]['id'], 'detail': options['details'][-1]['id'],
                'lighting': options['lighting'][-1]['id'], 'pattern': options['patterns'][-1]['id'],
            }
        snapshot = {**BUILT_IN, 'avatar': 'studio', 'studioDesign': design}
        published = client.put(V2_URL, headers=AUTH, json={'output': snapshot}).raise_for_status().json()
        assert published['output'] == snapshot
        assert client.get(V2_URL).json() == published


def test_studio_output_is_v2_only_and_keeps_its_design_after_restart(tmp_path):
    base = {**BUILT_IN, 'avatar': 'studio'}
    design = {**STUDIO_DESIGN, 'parts': {**FULL_STUDIO_PARTS, 'body': 'broad'}, 'art': {'intensity': 23}}
    snapshot = {**base, 'studioDesign': {**design, 'name': '  My avatar  '}}
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as client:
        legacy = client.put(URL, headers=AUTH, json={'output': BUILT_IN}).raise_for_status().json()
        assert client.put(URL, headers=AUTH, json={'output': base}).status_code == 422
        assert client.put(URL, headers=AUTH, json={'output': snapshot}).status_code == 422
        published = client.put(V2_URL, headers=AUTH, json={'output': snapshot}).raise_for_status().json()
        assert published['output']['studioDesign'] == design

    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as restarted:
        assert restarted.get(V2_URL).json() == published
        assert restarted.get(URL).json() == legacy


@pytest.mark.parametrize('changes', [
    {'studioDesign': None},
    {'studioDesign': {**STUDIO_DESIGN, 'style': 'unavailable'}},
    {'studioDesign': {**STUDIO_DESIGN, 'name': '  '}},
    {'studioDesign': {**STUDIO_DESIGN, 'parts': {'head': 'round'}}},
    {'studioDesign': {**STUDIO_DESIGN, 'parts': {'body': 'other'}}},
    {'studioDesign': {**STUDIO_DESIGN, 'parts': {'body': 'female', 'unknown': 'round'}}},
    {'studioDesign': {**STUDIO_DESIGN, 'parts': {'body': 'female', 'head': 12}}},
    {'studioDesign': {**STUDIO_DESIGN, 'parts': {'body': 'female', 'eyeY': '12'}}},
    {'studioDesign': {**STUDIO_DESIGN, 'colors': {'primary': 'blue'}}},
    {'studioDesign': {**STUDIO_DESIGN, 'colors': {'unknown': '#999999'}}},
    {'avatar': 'bundled-HANA'},
    {'avatar': 'custom', 'layers': {'base': png(4, 4)}},
    {'layers': {'base': png(4, 4)}},
    {'headX': 50},
    {'headY': 50},
    {'eyeFit': {'spread': 0, 'height': 0}},
    {'rigDesign': {'name': 'PNG avatar', 'base': 'fox', 'colors': {}, 'features': {}}},
])
def test_invalid_studio_snapshot_leaves_the_published_avatar_intact(client, changes):
    good = {**BUILT_IN, 'avatar': 'bundled-HANA'}
    published = client.put(V2_URL, headers=AUTH, json={'output': good}).raise_for_status().json()
    invalid = {**BUILT_IN, 'avatar': 'studio', 'studioDesign': STUDIO_DESIGN, **changes}
    assert client.put(V2_URL, headers=AUTH, json={'output': invalid}).status_code == 422
    assert client.get(V2_URL).json() == published


@pytest.mark.parametrize('art', [
    'default',
    {'finish': 'thick--ink'},
    {'detail': 'script()'},
    {'lighting': 'unknown'},
    {'pattern': 'invalid--pattern'},
    {'finish': 'a' * 49},
    {'outline': -1},
    {'intensity': 101},
    {'intensity': '50'},
    {'outline': 50.5},
    {'outline': True},
    {'extra': 'unknown'},
])
def test_invalid_studio_art_leaves_the_published_avatar_intact(client, art):
    design = {**STUDIO_DESIGN, 'art': STUDIO_ART}
    good = {**BUILT_IN, 'avatar': 'studio', 'studioDesign': design}
    published = client.put(V2_URL, headers=AUTH, json={'output': good}).raise_for_status().json()
    invalid = {**good, 'studioDesign': {**design, 'art': art}}
    assert client.put(V2_URL, headers=AUTH, json={'output': invalid}).status_code == 422
    assert client.get(V2_URL).json() == published


@pytest.mark.parametrize('name', [character['id'] for character in json.loads(CHARACTER_MANIFEST.read_text(encoding='utf-8'))])
def test_v2_publishes_a_character_with_its_eye_fit(client, name):
    output = {**BUILT_IN, 'avatar': f'bundled-{name}', 'eyeFit': {'spread': 2, 'height': -1}}
    published = client.put('/api/facecast/v2/output', headers=AUTH, json={'output': output}).raise_for_status().json()
    assert published['output'] == output
    assert client.get('/api/facecast/v2/output').json() == published


@pytest.mark.parametrize('selection', [
    {'avatar': 'bundled-HANA', 'eyeFit': {'spread': -2, 'height': 3}},
    {'avatar': 'bundled-REN--eye--2-3'},
    {'avatar': 'bundled-AMINA', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-TARIQ--eye-2--1'},
    {'avatar': 'bundled-REINA', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-JULIAN--eye--2-1'},
    {'avatar': 'bundled-KOHARU', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-DAICHI--eye-2--1'},
    {'avatar': 'bundled-MIKA', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-KENZO--eye--2-1'},
    {'avatar': 'bundled-ASHA', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-KWAME--eye-2--1'},
    {'avatar': 'bundled-LUCIA', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-EMIL--eye--2-1'},
    {'avatar': 'bundled-YEJIN', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-RAFAEL--eye-2--1'},
    {'avatar': 'bundled-NADIA', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-MATEO--eye--2-1'},
    {'avatar': 'bundled-MINNA', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-IDRIS--eye-2--1'},
    {'avatar': 'bundled-AMARA', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-NICO--eye--2-1'},
    {'avatar': 'bundled-IMANI', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-EWAN--eye-2--1'},
    {'avatar': 'bundled-LEILA', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-TOMAS--eye--2-1'},
    {'avatar': 'bundled-AYANA', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-SOREN--eye-2--1'},
    {'avatar': 'bundled-PALOMA', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-DEVON--eye--2-1'},
    {'avatar': 'bundled-SALMA', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-JALEN--eye-2--1'},
    {'avatar': 'bundled-MEI', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-LUKA--eye--2-1'},
    {'avatar': 'bundled-AIKO', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-KOFI--eye-2--1'},
    {'avatar': 'bundled-LINA', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-BRUNO--eye--2-1'},
    {'avatar': 'bundled-KANOKO', 'eyeFit': {'spread': 2, 'height': -1}},
    {'avatar': 'bundled-AOBA--eye-2--1'},
    {'avatar': 'bundled-HANEUL', 'eyeFit': {'spread': -2, 'height': 1}},
    {'avatar': 'bundled-MINJAE--eye--2-1'},
], ids=['hana', 'ren-compact', 'amina', 'tariq-compact', 'reina', 'julian-compact',
        'koharu', 'daichi-compact', 'mika', 'kenzo-compact',
        'asha', 'kwame-compact', 'lucia', 'emil-compact',
        'yejin', 'rafael-compact', 'nadia', 'mateo-compact',
        'minna', 'idris-compact', 'amara', 'nico-compact',
        'imani', 'ewan-compact', 'leila', 'tomas-compact',
        'ayana', 'soren-compact', 'paloma', 'devon-compact',
        'salma', 'jalen-compact', 'mei', 'luka-compact',
        'aiko', 'kofi-compact', 'lina', 'bruno-compact',
        'kanoko', 'aoba-compact', 'haneul', 'minjae-compact'])
def test_illustrated_character_keeps_its_obs_selection_across_heart_restart(tmp_path, selection):
    v2_url = '/api/facecast/v2/output'
    output = {**BUILT_IN, **selection}
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50000)) as first:
        published = first.put(v2_url, headers=AUTH, json={'output': output}).raise_for_status().json()
        assert published['output'] == output

    with TestClient(create_app(tmp_path), client=('127.0.0.1', 50001)) as restarted:
        assert restarted.get(v2_url).json() == published
        assert restarted.get(URL).json() == {'output': None}


def test_v2_rejects_v1_art_and_accepts_legacy_compact_eye_fit(client):
    v2_url = '/api/facecast/v2/output'
    assert client.put(URL, headers=AUTH, json={'output': BUILT_IN}).status_code == 200
    assert client.put(v2_url, headers=AUTH, json={'output': BUILT_IN}).status_code == 422
    v1_design = {'name': 'Mara', 'base': 'mara', 'colors': {}, 'features': {}}
    assert client.put(v2_url, headers=AUTH, json={'output': {**BUILT_IN, 'avatar': v1_design}}).status_code == 422
    compact = {**BUILT_IN, 'avatar': 'bundled-YUNA--eye--2-3'}
    published = client.put(v2_url, headers=AUTH, json={'output': compact}).raise_for_status().json()
    assert published['output'] == compact
    assert client.put(URL, headers=AUTH, json={'output': compact}).status_code == 422
    for invalid_id in ['bundled-YUNA--eye--2-4', 'bundled-mara--eye-0-0', 'bundled-YUNA--eye-40-0']:
        assert client.put(v2_url, headers=AUTH, json={'output': {**compact, 'avatar': invalid_id}}).status_code == 422
    assert client.get(v2_url).json() == published
    assert client.get(URL).json()['output'] == BUILT_IN


def test_v2_rejects_removed_rigs_and_keeps_their_effect_styles(client):
    v2_url = '/api/facecast/v2/output'
    for avatar in ('ANIME_LIVE2D', 'MASCOT_BADGE', 'KAI', 'SORREL', 'BRAM', 'RHEA'):
        for suffix in ('', '--eye--2-3'):
            candidate = {**BUILT_IN, 'avatar': f'bundled-{avatar}{suffix}'}
            response = client.put(v2_url, headers=AUTH, json={'output': candidate})
            assert response.status_code == 422
            assert 'Choose an available Facecast V2 avatar' in response.json()['detail']

    effects_url = '/api/facecast/v2/effects-style'
    for style in ('MASCOT_BADGE', 'ANIME_LIVE2D'):
        choice = {'style': style}
        assert client.put(effects_url, headers=AUTH, json=choice).raise_for_status().json() == choice


def test_publishing_snow_and_turning_it_off(client):
    winter = {**BUILT_IN, 'snow': {'density': 'snowfall', 'wind': 'calm'}}
    response = client.put(URL, headers=AUTH, json={'output': winter})
    assert response.status_code == 200
    assert client.get(URL).json()['output'] == winter

    response = client.put(URL, headers=AUTH, json={'output': BUILT_IN})
    assert response.status_code == 200
    assert client.get(URL).json()['output'] == BUILT_IN


@pytest.mark.parametrize('changes', [
    {'avatar': 'custom'},
    {'avatar': 'custom', 'layers': {'head': png(2, 2)}},
    {'avatar': 'custom', 'layers': {'base': png(4, 2), 'head': png(2, 4)}},
    {'avatar': 'custom', 'layers': {'base': png(1281, 2)}},
    {'avatar': 'custom', 'layers': {'base': png(2, 901)}},
    {'avatar': 'custom', 'layers': {'base': facecast_output.PNG_DATA + 'garbage!'}},
    {'avatar': 'custom', 'layers': {'base': 'data:image/svg+xml;base64,PHN2Zz4='}},
    {'avatar': 'custom', 'layers': {'base': png(2, 2), '../head': png(2, 2)}},
    {'layers': {'base': png(2, 2)}},
    {'headX': 101},
    {'interaction': {'waterHands': 'pointer', 'outfitTracking': True}},
    {'snow': {'density': 'heavy', 'wind': 'breeze'}},
    {'snow': {'density': 'flurries', 'wind': 42}},
])
def test_invalid_output_never_replaces_last_published_avatar(client, changes):
    good = client.put(URL, headers=AUTH, json={'output': BUILT_IN}).json()
    response = client.put(URL, headers=AUTH, json={'output': {**BUILT_IN, **changes}})
    assert response.status_code == 422
    assert client.get(URL).json() == good


def test_oversize_fixed_and_streamed_json_are_rejected(client, monkeypatch):
    monkeypatch.setattr(facecast_output, 'MAX_REQUEST_BYTES', 60)
    fixed = client.put(URL, headers=AUTH, json={'output': BUILT_IN})
    streamed = client.put(URL, headers={**AUTH, 'Content-Type': 'application/json'}, content=iter((b'x' * 31, b'y' * 31)))
    assert fixed.status_code == streamed.status_code == 413
    assert client.get(URL).json() == {'output': None}


def test_publish_notifies_current_obs_connections_after_commit(client, monkeypatch):
    with client.websocket_connect('/ws/events?delivery=2') as facecast, client.websocket_connect('/ws/events') as legacy:
        assert facecast.receive_json()['type'] == legacy.receive_json()['type'] == 'connected'
        published = client.put(URL, headers=AUTH, json={'output': BUILT_IN}).json()
        assert facecast.receive_json() == {'type': 'facecast_output_changed'}
        assert client.get(URL).json() == published

        def write_failure(*args, **kwargs):
            raise OSError('Synthetic failure')

        monkeypatch.setattr(facecast_output, 'atomic_json', write_failure)
        assert client.put(URL, headers=AUTH, json={'output': {**BUILT_IN, 'avatar': 'default'}}).status_code == 503
        assert client.get(URL).json() == published

        client.portal.call(client.app.state.events.publish, {'type': 'test_marker'})
        assert facecast.receive_json() == legacy.receive_json() == {'type': 'test_marker'}
