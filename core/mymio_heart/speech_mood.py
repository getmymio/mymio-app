"""Resolve Fish's workspace mood and request-local overrides."""
from typing import get_args

from .schemas import DEFAULT_MOOD_INTENSITY, FishMood


_MOODS = frozenset(get_args(FishMood))


def fish_mood_settings(store, mood=None, mood_intensity=None):
    saved = store.data.get('speech_expression_settings')
    saved = saved if isinstance(saved, dict) else {}
    selected = mood if mood is not None else saved.get('mood')
    level = mood_intensity if mood_intensity is not None else saved.get('mood_intensity')
    return {
        'mood': selected if isinstance(selected, str) and selected in _MOODS else 'balanced',
        'mood_intensity': level if type(level) is int and 0 <= level <= 100 else DEFAULT_MOOD_INTENSITY,
    }


def active_fish_mood(settings):
    return settings if settings.get('mood') != 'balanced' and settings.get('mood_intensity', 0) > 0 else {}
