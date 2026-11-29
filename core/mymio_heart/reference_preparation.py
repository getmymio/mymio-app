"""Prepare reference volume once on intake; synthesis only reads the result.

The original clip stays byte-for-byte intact. Derived files are content-addressed
by the source and DSP implementation, and reused by import previews/publication.
"""
from __future__ import annotations

import hashlib
import importlib.metadata
import json
from pathlib import Path
import threading
import uuid
import wave

from .observability import observe

VERSION = 2
_gate = threading.RLock()


def loudness_preview(store, source, *, cache_folder=None, channel_policy=None):
    from fastapi.responses import JSONResponse, Response
    prepared = prepare_reference_clip(store, source, audition_louder=True, cache_folder=cache_folder, channel_policy=channel_policy)
    receipt = prepared['normalization']
    if not receipt.get('audition_gain_db'):
        return JSONResponse({'available': False, 'reason': receipt.get('audition_reason', 'no_speech')})
    return Response(Path(prepared['path']).read_bytes(), media_type='audio/wav',
                    headers={'Cache-Control': 'no-store', 'X-Mymio-Gain-Db': str(receipt['audition_gain_db']),
                             'Access-Control-Expose-Headers': 'X-Mymio-Gain-Db'})


def _sha(path):
    result = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for part in iter(lambda: stream.read(131072), b''):
            result.update(part)
    return result.hexdigest()


def prepare_reference_clip(store, source, *, cancelled=None, audition_louder=False, cache_folder=None, channel_policy=None):
    """Return saved-reference fields, with no model loading or playback work."""
    from .speech_normalization import normalize_speech, NormalizationCancelled
    source = Path(source).resolve()
    if cancelled is not None and cancelled.is_set():
        raise NormalizationCancelled('Recording preparation was stopped.')
    original_hash = _sha(source)
    try:
        libraries = {name: importlib.metadata.version(name) for name in ('numpy', 'scipy')}
    except importlib.metadata.PackageNotFoundError as error:
        raise ValueError('The recording volume tools are missing. Run Mymio Setup / repair, then add this recording again. Your saved recordings are kept.') from error
    signature = {'version': VERSION, 'source': original_hash,
                 'dsp': _sha(Path(__file__).with_name('speech_levels.py')),
                 'preparation': _sha(__file__),
                 'libraries': libraries}
    if audition_louder:
        signature['audition_louder'] = True
    if channel_policy is not None:
        signature['channel_policy'] = channel_policy
        signature['channel_code'] = _sha(Path(__file__).with_name('voice_import_pcm.py'))
    key = hashlib.sha256(json.dumps(signature, sort_keys=True).encode()).hexdigest()
    folder = cache_folder if cache_folder is not None else store.root / 'reference-preparation'
    folder.mkdir(parents=True, exist_ok=True)
    destination = folder / (key + '.wav')
    manifest = folder / (key + '.json')

    def fields(receipt):
        return {'path': str(destination if receipt['changed'] else source),
                'original_path': str(source), 'normalization': receipt}

    with _gate:
        try:
            receipt = json.loads(manifest.read_text('utf-8'))
            if (receipt['signature'] == signature and isinstance(receipt['changed'], bool)
                    and (not receipt['changed'] or _sha(destination) == receipt['prepared_sha256'])):
                return fields(receipt)
        except (OSError, ValueError, KeyError, TypeError):
            pass
        import numpy as np
        import soundfile as sf
        from .voice_import_analysis import mono_audio
        from .pcm import encode_pcm
        with sf.SoundFile(str(source)) as recording:
            portable_conversion = recording.subtype in ('FLOAT', 'DOUBLE') or recording.format == 'WAVEX'
            rate = recording.samplerate
            audio = recording.read(dtype='float32', always_2d=True)
        if (audio.shape[1] not in (1, 2) or not .3 <= len(audio) / rate <= 30
                or not 8000 <= rate <= 192000 or not np.isfinite(audio).all()):
            raise ValueError('Prepare a finite mono/stereo voice recording between 0.3 and 30 seconds.')
        if channel_policy is None:
            mono, channel_info = mono_audio(audio, rate)
        else:
            from .voice_import_pcm import apply_channel_policy
            mono, channel_info = apply_channel_policy(audio, channel_policy), channel_policy
        observe(store, category='voice', event='reference_volume_preparing',
                message='Preparing the recording volume once in the separate normalization worker.')
        options = {'audition_louder': True} if audition_louder else {}
        balanced, receipt = normalize_speech(mono, rate, cancelled=cancelled, **options)
        if cancelled is not None and cancelled.is_set():
            raise NormalizationCancelled('Recording preparation was stopped.')
        if _sha(source) != original_hash:
            raise ValueError('The recording changed while its volume was being prepared. Save it again.')
        channel_corrected = channel_info.get('method') == 'single-channel'
        receipt = {**receipt, 'changed': bool(receipt.get('applied') or channel_corrected or portable_conversion or channel_policy), 'signature': signature,
                   'source_sha256': original_hash, 'stage': 'clip-ingestion', 'original_preserved': True,
                   'prepared_sha256': original_hash,
                   'channel_selection': channel_info,
                   'channel_corrected': channel_corrected,
                   'source_near_full_scale_samples': int(np.count_nonzero(np.abs(mono) >= .9999))}
        token = uuid.uuid4().hex
        partial = folder / (key + '.' + token + '.wav.part')
        partial_manifest = folder / (key + '.' + token + '.json.part')
        try:
            if receipt['changed']:
                with wave.open(str(partial), 'wb') as output:
                    output.setnchannels(1)
                    output.setsampwidth(2)
                    output.setframerate(rate)
                    output.writeframes(encode_pcm(balanced))
                receipt['prepared_sha256'] = _sha(partial)
                partial.replace(destination)
            partial_manifest.write_text(json.dumps(receipt, ensure_ascii=False, allow_nan=False), 'utf-8')
            partial_manifest.replace(manifest)
        finally:
            partial.unlink(missing_ok=True)
            partial_manifest.unlink(missing_ok=True)
        observe(store, category='voice', event='reference_volume_prepared',
                message='The recording is ready; its prepared volume will be reused without playback processing.',
                details=receipt)
        return fields(receipt)
