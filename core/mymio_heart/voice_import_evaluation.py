"""Bounded offline measurements for a generated clone and its reference.

Only the existing CPU import assets are used. Scores describe measured signal,
recognition and embedding evidence; none certifies that a voice sounds natural
or belongs to a particular person.
"""
from __future__ import annotations

from pathlib import Path
import time

from .fish_assets import CHECKPOINT_ID
from .language_codes import whisper_language_id
from .voice_import_models import DEFAULT_OPTIONS, asset_paths, model_ready
from .voice_import_quality import transcript_errors, without_reaction_tags


def evaluate_clone(root, generated_path, reference_path, expected_text, language=None, *, options=None,
                   progress=lambda *args: None):
    import numpy as np
    import soundfile as sf
    import sherpa_onnx as sherpa
    from .voice_import_analysis import AcousticModels, mono_audio, quality, resample, subtract, union
    started = time.perf_counter()
    root = Path(root)
    if not isinstance(expected_text, str) or not 1 <= len(expected_text.strip()) <= 2000:
        raise ValueError('Evaluate a short generated excerpt with its expected spoken text.')
    fish = (options or {}).get('checkpoint_id') == CHECKPOINT_ID
    expected_text = without_reaction_tags(expected_text, fish=fish)
    if not any(character.isalnum() for character in expected_text):
        raise ValueError('Enter a short sentence with spoken words to compare.')
    if language is not None:
        language = whisper_language_id(language)
        if language is None:
            raise ValueError('Choose a language supported by local Whisper for this generated speech comparison.')
    for identifier in ('silero-vad', 'whisper-base', 'sherpa-diarization'):
        if not model_ready(root, identifier, verify_hash=True):
            raise RuntimeError('Install the existing CPU import models before measuring a cloned preview: ' + identifier)
    settings = {**DEFAULT_OPTIONS, **(options or {}), 'asr_model': 'base'}
    from .audio_hardware import worker_threads
    settings['cpu_threads'] = worker_threads(settings.get('cpu_threads'))
    models = AcousticModels(root, settings, progress)

    def read(path, limit):
        with sf.SoundFile(Path(path)) as source:
            rate = source.samplerate
            if not 8000 <= rate <= 96000 or not .3 <= source.frames / rate <= limit or source.channels not in (1, 2):
                raise ValueError('Choose finite mono/stereo WAV audio within the short preview limit.')
            data = source.read(dtype='float32', always_2d=True)
        if not np.isfinite(data).all():
            raise ValueError('Choose finite mono/stereo WAV audio within the short preview limit.')
        mono, channel = mono_audio(data, rate)
        return data, rate, mono, resample(mono, rate, 16000), channel

    generated, rate, mono, audio, channel = read(generated_path, 90)
    reference, reference_rate, reference_mono, reference_audio, reference_channel = read(reference_path, 30)
    progress('evaluate_speech', {'progress': None})
    speech = models.speech(audio)['intervals']
    reference_speech = models.speech(reference_audio)['intervals']
    speech_seconds = sum(end - start for start, end in union(speech))
    reference_speech_seconds = sum(end - start for start, end in union(reference_speech))
    duration = len(audio) / 16000
    signal = {'duration_seconds': duration, 'sample_rate': rate, 'channels': int(generated.shape[1]),
        'quality': quality(generated), 'speech_seconds': round(speech_seconds, 4),
        'speech_ratio': round(speech_seconds / duration, 4), 'speech_intervals': speech,
        'leading_silence_seconds': speech[0][0] if speech else duration,
        'trailing_silence_seconds': max(0., duration - speech[-1][1]) if speech else duration,
        'longest_internal_silence_seconds': max((right - left for left, right in subtract(0., duration, speech)
                                                if left > 0 and right < duration), default=0.),
        'channel_analysis': channel}
    progress('evaluate_transcript', {'progress': None})
    receipt = models.transcribe(audio, language) if speech_seconds >= .3 else {
        'text': '', 'words': [], 'detected_language': None, 'language_confidence': 0., 'language_probabilities': []}
    errors = transcript_errors(expected_text, without_reaction_tags(receipt['text'], fish=fish))
    recognition = {**receipt, **errors, 'expected_text': expected_text, 'transcription_language': language,
                   'language_conflict': bool(language and receipt.get('detected_language') not in (None, language))}
    progress('evaluate_speaker', {'progress': None})
    speaker = {'available': False, 'cosine_similarity': None, 'model_id': 'nemo_en_titanet_small',
        'reference_speech_seconds': round(reference_speech_seconds, 4),
        'generated_speech_seconds': round(speech_seconds, 4),
        'reference_channel_analysis': reference_channel,
        'qualification': 'Embedding similarity is diagnostic and text/language/FX dependent. It is not calibrated identity verification or a perceptual-quality score.'}
    if speech_seconds >= 1 and reference_speech_seconds >= 1:
        config = sherpa.SpeakerEmbeddingExtractorConfig(model=str(asset_paths(root, 'sherpa-diarization')['embedding.onnx']),
                                                        num_threads=settings['cpu_threads'], provider='cpu')
        if not config.validate():
            raise RuntimeError('The installed CPU speaker embedding configuration is unavailable.')
        extractor = sherpa.SpeakerEmbeddingExtractor(config)

        def embedding(signal_audio, regions):
            # Concatenation is only for an embedding measurement. Playback,
            # reference bytes and all source timestamp mappings stay unchanged.
            signal_audio = np.concatenate([signal_audio[round(left * 16000):round(right * 16000)]
                                           for left, right in union(regions)])[:16000 * 12]
            stream = extractor.create_stream()
            stream.accept_waveform(sample_rate=16000, waveform=np.ascontiguousarray(signal_audio))
            stream.input_finished()
            if not extractor.is_ready(stream):
                return None
            vector = np.asarray(extractor.compute(stream), dtype=np.float64)
            norm = float(np.linalg.norm(vector))
            return vector / norm if np.isfinite(vector).all() and norm > 1e-8 else None

        generated_embedding, reference_embedding = embedding(audio, speech), embedding(reference_audio, reference_speech)
        if generated_embedding is not None and reference_embedding is not None:
            speaker.update(available=True, cosine_similarity=float(np.clip(np.dot(generated_embedding, reference_embedding), -1., 1.)))
    flags = []
    if speech_seconds < .3:
        flags.append({'code': 'no_speech', 'reason': 'No usable speech was detected in the generated preview.'})
    flags.extend({'code': 'signal_quality', 'reason': warning} for warning in signal['quality']['warnings'])
    if not errors['exact_normalized_match']:
        flags.append({'code': 'recognition_mismatch', 'reason': 'Automatic recognition differs from the requested text; listen for omitted or changed words.'})
    if errors['missing_expected_head_words']:
        flags.append({'code': 'possible_missing_start', 'reason': 'The recognizer did not recover the opening requested words.'})
    if errors['missing_expected_tail_words']:
        flags.append({'code': 'possible_missing_end', 'reason': 'The recognizer did not recover the final requested words.'})
    if recognition['language_conflict']:
        flags.append({'code': 'language_conflict', 'reason': 'Independent language recognition differs from the requested speech language.'})
    if not speaker['available']:
        flags.append({'code': 'speaker_evidence_unavailable', 'reason': 'Insufficient clean measured speech was available for an embedding comparison.'})
    progress('evaluate_complete', {'progress': 100})
    return {'version': 1, 'device': 'cpu', 'cpu_threads': settings['cpu_threads'], 'seconds': time.perf_counter() - started,
        'signal': signal, 'recognition': recognition, 'speaker': speaker, 'flags': flags,
        'technical_status': 'issues_detected' if flags else 'measured', 'usable_voice_verified': False,
        'requires_listening': True, 'downloads': 0,
        'qualification': 'These are objective signal/model measurements. They do not replace listening, confirm exact words, certify emotion/naturalness, or prove speaker identity.'}
