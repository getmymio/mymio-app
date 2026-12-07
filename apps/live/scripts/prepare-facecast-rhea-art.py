"""Artwork preparation helpers for the paused Rhea portrait study."""

from pathlib import Path

from facecast_raster_art import feature_mask, ink_from_plate, on_rig, recover_skin, relocate, split_portrait


LIVE = Path(__file__).resolve().parents[1]
SOURCE = LIVE / 'facecast-v2' / 'art-source' / 'avatars'
OUTPUT = LIVE / 'public' / 'facecast-v2' / 'art' / 'avatars' / 'RHEA'
