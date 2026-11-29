"""Resolve the saved mix when a donation or an OBS scene chooses a design."""

INTRO_LIBRARY = 'alert_sounds'
BACKGROUND_LIBRARY = 'live_background_sounds'


def find_sound(data, library, identifier):
    if not identifier:
        return None
    return next((row for row in data.get(library, []) if row['id'] == identifier), None)


def soundtrack_resources(appearance):
    mix = appearance.get('soundtrack') or {}
    if mix.get('intro_mode') == 'custom':
        yield INTRO_LIBRARY, mix.get('intro_id')
    if mix.get('background_id'):
        yield BACKGROUND_LIBRARY, mix['background_id']


def check_soundtrack(data, appearance):
    for library, identifier in soundtrack_resources(appearance):
        if not find_sound(data, library, identifier):
            kind = 'intro sound' if library == INTRO_LIBRARY else 'background track'
            raise ValueError(f'Open Sound mix in the overlay designer and choose an available {kind}.')


def resolve_soundtrack(data, appearance, kind, routed_intro, explicit_intro):
    mix = appearance.get('soundtrack') or {}
    intro = routed_intro
    if not explicit_intro:
        if mix.get('intro_mode') == 'off':
            intro = None
        elif mix.get('intro_mode') == 'custom':
            intro = find_sound(data, INTRO_LIBRARY, mix.get('intro_id'))
        if intro and mix.get('intro_volume') is not None:
            intro = {**intro, 'volume': mix['intro_volume']}
    if kind != 'donation' or not intro or intro.get('volume', 1) <= 0:
        intro = None
    background = find_sound(data, BACKGROUND_LIBRARY, mix.get('background_id'))
    volume = mix.get('background_volume', 0.18)
    if background and volume > 0:
        background = {**background, 'volume': volume, 'loop': mix.get('loop_background', True),
                      'duck': mix.get('duck_background', True)}
    else:
        background = None
    return dict(intro) if intro else None, background
