"""Clip Farm creative controls. All times are absolute on the recording clock."""
from __future__ import annotations

import math
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class ClipEffects(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, allow_inf_nan=False)
    look: Literal['natural', 'vivid', 'cinema', 'amber', 'mono', 'noir', 'sepia', 'faded', 'soft'] = 'natural'
    strength: float = Field(default=1, ge=0, le=1)
    brightness: float = Field(default=0, ge=-.5, le=.5)
    contrast: float = Field(default=1, ge=.5, le=1.5)
    saturation: float = Field(default=1, ge=0, le=2)
    vignette: float = Field(default=0, ge=0, le=1)
    motion: Literal['none', 'push', 'pull', 'left', 'right', 'punch', 'snap', 'shake'] = 'none'
    target: Literal['all', 'screen', 'camera', 'camera2', 'object'] = 'all'
    amount: float = Field(default=.5, ge=0, le=1)
    cue: float | None = Field(default=None, ge=0)
    span: float = Field(default=1, ge=.2, le=5)
    transition: Literal['cut', 'black', 'white', 'wipe_left', 'wipe_right', 'shutter', 'iris'] = 'cut'
    transition_seconds: float = Field(default=.4, ge=.2, le=1.2)


# Keep the order in sync with studio-clip-effects.ts. Grade video panels before
# composing chat and subtitles so overlay colours and text contrast are stable.
# Values are brightness, contrast, saturation, sepia fraction.
LOOKS = {
    'natural': (1, 1, 1, 0),
    'vivid': (1.04, 1.10, 1.38, 0),
    'cinema': (.96, 1.19, .73, .08),
    'amber': (1.06, 1.05, 1.17, .38),
    'mono': (1, 1, 0, 0),
    'noir': (.94, 1.42, 0, 0),
    'sepia': (.96, 1.12, 1, 1),
    'faded': (1.07, .79, .71, .13),
    'soft': (1.1, .92, .95, 0),
}


def _matrix(values):
    keys = ('rr','rg','rb','gr','gg','gb','br','bg','bb')
    return 'colorchannelmixer=' + ':'.join(f'{key}={n:.6f}' for key, n in zip(keys, values))


def grade(fx: ClipEffects | None):
    if not fx:
        return ''
    b, c, s, sepia = LOOKS[fx.look]
    brightness = (1 + (b-1)*fx.strength)*(1+fx.brightness)
    contrast = (1 + (c-1)*fx.strength)*fx.contrast
    saturation = (1 + (s-1)*fx.strength)*fx.saturation
    warm = sepia*fx.strength
    chain = []
    if warm:
        matrix = (.393,.769,.189,.349,.686,.168,.272,.534,.131)
        chain.append(_matrix(warm*n + (1-warm)*(i%4==0) for i,n in enumerate(matrix)))
    if saturation != 1:
        # colorchannelmixer caps coefficients at 2. Split very high saturation
        # into two milder passes rather than silently clamping individual channels.
        passes = 2 if saturation > 2 else 1
        factor = saturation ** (1 / passes)
        luma = (.213,.715,.072)
        chain.extend([_matrix((1-factor)*luma[i%3] + factor*(i%4==0) for i in range(9))]*passes)
    if brightness != 1 or contrast != 1:
        expr = f'(val*{brightness:.6f}-127.5)*{contrast:.6f}+127.5'
        chain.append(f'lutrgb=r={expr}:g={expr}:b={expr}')
    if fx.vignette:
        chain.append(f'vignette=angle={fx.vignette*.91:.6f}:dither=0')
    return ''.join(','+entry for entry in chain)


def camera_move(spec, time, zoom, x, y):
    """Return the animated zoom and anchor inside the already tracked box."""
    fx = spec.effects
    t = max(0., min(1., (time-spec.start)/(spec.end-spec.start)))
    ease = t*t*(3-2*t)
    amount = fx.amount
    if fx.motion in ('left','right'):
        # Pan over the available crop, with a small overscan for a matching aspect ratio.
        pos = ease if fx.motion == 'right' else 1-ease
        return zoom*(1+.2*amount), x*(1-amount)+pos*amount, y
    if fx.motion in ('push','pull'):
        distance = ease if fx.motion=='push' else 1-ease
        return zoom*(1+.4*amount*distance), x, y
    cue = (spec.start+spec.end)/2 if fx.cue is None else min(spec.end,max(spec.start,fx.cue))
    phase = (time-cue)*2/fx.span
    if abs(phase) >= 1:
        return zoom, x, y
    weight = math.cos(phase*math.pi/2)**2
    if fx.motion == 'shake':
        intensity = weight*amount
        return (zoom*(1+.09*intensity),
                x*(1-intensity)+(.5+.35*math.sin((time-cue)*51))*intensity,
                y*(1-intensity)+(.5+.26*math.sin((time-cue)*38))*intensity)
    if fx.motion == 'snap':
        weight = min(1., (1-abs(phase))*5)
    return zoom*(1+.5*amount*weight), x, y
