from threading import Event
from types import SimpleNamespace

import numpy as np
import soundfile as sf

from mymio_heart import revoice_restoration as restoration


def test_center_restoration_preserves_audio_format_and_uses_stereo_for_wider_input(tmp_path):
    samples = np.arange(4800)
    tone = .25 * np.sin(2 * np.pi * 233 * samples / 48000)
    quiet_side = .001 * np.sin(2 * np.pi * 120 * samples / 48000)
    source, target = tmp_path / 'cleaned.wav', tmp_path / 'restored.wav'
    sf.write(source, np.stack((tone + quiet_side, tone - quiet_side), axis=1), 48000, subtype='PCM_24')

    runs, stereo = [], []

    def run(command, **kwargs):
        runs.append(command)
        samples, rate = sf.read(source, always_2d=True)
        center, side = restoration._components(samples)
        sf.write(command[-1], restoration._merge(center / 2, side), rate, subtype='PCM_24')
        kwargs['observe']('APOLLO_WINDOW 1 1')

    adapter = SimpleNamespace(__file__=str(tmp_path / 'apollo.py'), ready=lambda *args: True,
                              _worker_python=lambda _: 'local-python', _worker_env=lambda env: env,
                              _vocal_info=sf.info)
    engines = SimpleNamespace(_restoration_module=lambda _: adapter,
                              _restoration_options=lambda *_: {'runtime': tmp_path, 'models': tmp_path,
                                                               'env': {}, 'run': run},
                              restore_vocal=lambda *args: stereo.append(args))
    notices = []
    report = lambda *args: notices.append(args)
    restoration.restore_vocal(engines, 'apollo', source, target, report, Event())
    expected, actual = sf.info(source), sf.info(target)
    assert (actual.frames, actual.channels, actual.samplerate, actual.subtype) == (
           expected.frames, expected.channels, expected.samplerate, expected.subtype)
    samples, _ = sf.read(target, always_2d=True)
    _, side = restoration._components(samples)
    np.testing.assert_allclose(side, quiet_side, atol=2**-22)
    assert len(runs) == 1 and not stereo and any(percent == 100 for _, percent, _ in notices)

    sf.write(source, np.stack((tone, -tone), axis=1), 48000, subtype='PCM_24')
    restoration.restore_vocal(engines, 'apollo', source, target, report, Event())
    assert len(runs) == 1 and len(stereo) == 1
