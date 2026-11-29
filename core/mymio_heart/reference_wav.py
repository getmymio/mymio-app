"""Validate float and extensible WAV containers before any channel conversion."""
import numpy as np
import soundfile as sf


def alternate_wav_info(source):
    if hasattr(source, 'seek'):
        source.seek(0)
    try:
        audio = sf.SoundFile(source)
    except sf.LibsndfileError:
        return None
    with audio:
        if audio.format not in ('WAV', 'WAVEX'):
            return None
        if audio.subtype not in ('FLOAT', 'DOUBLE') and not (
                audio.format == 'WAVEX' and audio.subtype in ('PCM_U8','PCM_16','PCM_24','PCM_32')):
            return None
        duration = audio.frames / audio.samplerate
        if not (.3 <= duration <= 30 and 8000 <= audio.samplerate <= 192000 and audio.channels in (1, 2)):
            raise ValueError('Use a mono or stereo WAV between 0.3 and 30 seconds at 8–192 kHz.')
        sound = False
        for block in audio.blocks(blocksize=32768, dtype='float64'):
            if not np.isfinite(block).all():
                raise ValueError('The WAV contains invalid sample values. Export the recording again.')
            sound = sound or bool(np.any(block))
        if not sound:
            raise ValueError('This recording is silent. Choose a recording containing speech.')
        return {'duration': duration, 'sample_rate': audio.samplerate, 'channels': audio.channels}
