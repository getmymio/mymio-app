"""Owned, killable CPU import subprocess. Stdout contains only safe progress.

No audio/text leaves the machine. Importing the main app does not import this
runtime or load any model. Callers own the process tree and cancellation.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import time


def progress(stage, values=None):
    safe = {'stage': stage}
    for key in ('progress', 'completed', 'total', 'model_id'):
        if key in (values or {}) and (isinstance(values[key], (str, int, float)) or key == 'progress' and values[key] is None):
            safe[key] = values[key]
    print('MYMIO_PROGRESS ' + json.dumps(safe, ensure_ascii=True), flush=True)


def background_progress(request):
    """Yield at model progress boundaries when Live is using the speech engine."""
    try:
        if os.name == 'nt':
            import ctypes
            kernel = ctypes.windll.kernel32
            kernel.SetPriorityClass(kernel.GetCurrentProcess(), 0x4000)  # BELOW_NORMAL_PRIORITY_CLASS
        else:
            os.nice(5)
    except (AttributeError, OSError):
        pass
    if not request.get('pause_file'):
        return progress
    pause = Path(request['pause_file'])
    ack = pause.with_suffix('.paused')
    def report(stage, values=None):
        if pause.is_file():
            ack.touch()
            try:
                progress('Waiting for live speech')
                while pause.is_file():
                    time.sleep(.12)
            finally:
                ack.unlink(missing_ok=True)
        progress(stage, values)
    return report


def validate(root, identifiers, options=None):
    import numpy as np
    from .voice_import_analysis import AcousticModels
    from .voice_import_models import MODELS, asset_paths, model_ready
    models = AcousticModels(root, options or {'cpu_threads': 2, 'asr_model': 'tiny'})
    checks = []
    for identifier in identifiers:
        if identifier not in MODELS or not model_ready(root, identifier, verify_hash=True):
            raise ValueError('The selected local import model is incomplete or failed its checksum.')
        progress('validate', {'model_id': identifier})
        started = time.perf_counter()
        paths = asset_paths(root, identifier)
        if identifier == 'silero-vad':
            result = models.speech(np.zeros(16000, np.float32))
            assert result['intervals'] == [], 'Silence was incorrectly treated as usable speech.'
        elif identifier == 'yamnet':
            result = models.events(np.zeros(32000, np.float32))
            assert result and all(np.isfinite(row['music']) for row in result)
        elif identifier == 'sherpa-diarization':
            import sherpa_onnx as sherpa
            session = models.session(paths['segmentation.int8.onnx'])
            meta = session.get_modelmeta().custom_metadata_map
            window = int(meta.get('window_size', 160000))
            result = session.run(None, {session.get_inputs()[0].name: np.zeros((1, 1, window), np.float32)})[0]
            assert result.ndim == 3 and result.shape[-1] == 7 and np.isfinite(result).all()
            config = sherpa.SpeakerEmbeddingExtractorConfig(model=str(paths['embedding.onnx']), provider='cpu', num_threads=1)
            assert config.validate()
            extractor = sherpa.SpeakerEmbeddingExtractor(config)
            stream = extractor.create_stream()
            stream.accept_waveform(sample_rate=16000, waveform=np.zeros(48000, np.float32))
            stream.input_finished()
            assert extractor.is_ready(stream)
            embedding = np.asarray(extractor.compute(stream))
            assert embedding.size > 0 and np.isfinite(embedding).all()
        elif identifier.startswith('whisper-'):
            from faster_whisper import WhisperModel
            from .voice_import_models import model_directory
            model = WhisperModel(str(model_directory(root, identifier)), device='cpu', compute_type='int8', cpu_threads=1, local_files_only=True)
            segments, info = model.transcribe(np.zeros(16000, np.float32), beam_size=1, word_timestamps=True, condition_on_previous_text=False)
            list(segments)
            assert isinstance(info.language, str)
            del model
        elif identifier == 'distilhubert-ser':
            from .studio_voice_emotions import predict
            predict(models.session(paths['distilhubert_ser_int8.onnx']), np.zeros(32000, dtype=np.float32))
        elif identifier == 'dpdfnet':
            import sherpa_onnx as sherpa
            config = sherpa.OfflineSpeechDenoiserConfig(model=sherpa.OfflineSpeechDenoiserModelConfig(
                dpdfnet=sherpa.OfflineSpeechDenoiserDpdfNetModelConfig(model=str(paths['dpdfnet.onnx']), attenuation_limit_db=12),
                num_threads=1, provider='cpu'))
            assert config.validate()
            denoiser = sherpa.OfflineSpeechDenoiser(config)
            result = denoiser(np.zeros(48000, np.float32), 48000)
            assert result.sample_rate == 48000 and np.isfinite(result.samples).all()
        checks.append({'id': identifier, 'passed': True, 'device': 'cpu', 'seconds': time.perf_counter() - started})
    return {'passed': True, 'checks': checks, 'device': 'cpu', 'downloads': 0}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--request', required=True)
    parser.add_argument('--result', '--output', dest='result', required=True)
    args = parser.parse_args()
    # These are offline worker settings, not user device preferences. No model
    # downloader can run as an accidental side effect of inference.
    os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', CUDA_VISIBLE_DEVICES='',
                      HF_HUB_DISABLE_TELEMETRY='1', HF_HUB_DISABLE_PROGRESS_BARS='1')
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    request = json.loads(Path(args.request).read_text('utf-8-sig'))
    root = Path(request['store_root']).resolve()
    options = request.get('options') or {}
    from .audio_hardware import worker_environment, worker_threads
    options['cpu_threads'] = worker_threads(options.get('cpu_threads'))
    os.environ.update(worker_environment(options['cpu_threads']))
    action = request.get('action', 'analyse')
    if action == 'validate':
        from .voice_import_models import required_models
        result = validate(root, request.get('model_ids') or list(required_models(options)), options)
    elif action in ('analyse', 'recover_cleanup'):
        from .voice_import_analysis import analyse, enhance
        signal = Path(request['source_path'])
        report = background_progress(request)
        cleanup = None
        if action == 'recover_cleanup':
            started = time.perf_counter()
            cleaned = Path(request['output_path'])
            cleanup = enhance(root, signal, cleaned, attenuation_limit_db=request['attenuation_limit_db'],
                cpu_threads=options['cpu_threads'], progress=report, compare=False)
            if not cleanup['timestamp_mapping_verified']:
                raise ValueError('Cleanup could not preserve the timing confidently. Try a shorter range with clearer speech.')
            signal = cleaned
            cleanup['seconds'] = time.perf_counter() - started
        result = analyse(root, signal, Path(request['work_dir']), options,
                         source_offset=float(request.get('source_offset', options.get('source_offset', 0))),
                         source_duration=request.get('source_duration'), progress=report)
        if cleanup:
            result['source_cleanup'] = cleanup
            result['timings']['cleanup'] = cleanup['seconds']
            result['timings']['total'] += cleanup['seconds']
    elif action == 'enhance':
        from .voice_import_analysis import enhance
        output = request.get('output_path') or str(Path(request['work_dir']) / 'enhanced.wav')
        result = enhance(root, Path(request['source_path']), Path(output),
                         attenuation_limit_db=request.get('attenuation_limit_db', 12),
                         cpu_threads=options.get('cpu_threads', 2), asr_model=options.get('asr_model', 'base'),
                         channel_policy=request.get('channel_policy'),
                         language=request.get('language'), reviewed_text=request.get('reviewed_text'), progress=background_progress(request))
    elif action == 'transcribe_excerpt':
        import soundfile as sf
        from .voice_import_analysis import AcousticModels, mono_audio, resample
        from .voice_import_models import DEFAULT_OPTIONS, model_ready
        settings = {**DEFAULT_OPTIONS, **options}
        if not model_ready(root, 'whisper-' + settings['asr_model'], verify_hash=True):
            raise ValueError('Install the transcription model used by this import, or enter the exact words after listening.')
        data, rate = sf.read(request['source_path'], dtype='float32', always_2d=True)
        if not .3 <= len(data)/rate <= 30.001:
            raise ValueError('Choose a short excerpt for transcription.')
        from .voice_import_pcm import apply_channel_policy
        policy = request.get('channel_policy')
        mono = mono_audio(data, rate)[0] if policy is None else apply_channel_policy(data, policy)
        audio = resample(mono, rate, 16000)
        models = AcousticModels(root, settings, progress)
        speech = models.speech(audio)['intervals'] if model_ready(root, 'silero-vad', verify_hash=True) else None
        result = models.transcribe(audio, request.get('language'), speech_intervals=speech,
                                   allow_missing_word_recovery=True)
    elif action == 'evaluate_clone':
        from .voice_import_evaluation import evaluate_clone
        result = evaluate_clone(root, Path(request['generated_path']), Path(request['reference_path']),
                                request['expected_text'], request.get('language'), options=options, progress=background_progress(request))
    elif action == 'review_generated_audio':
        from .audio_review_analysis import analyse_audio
        result = analyse_audio(root, Path(request['generated_path']),
                               Path(request['reference_path']) if request.get('reference_path') else None,
                               request.get('expected_text'), request.get('language'), options=options, progress=background_progress(request),
                               quick_report=request.get('quick_report'))
    elif action == 'verify_reference_speaker':
        import hashlib
        import numpy as np
        import soundfile as sf
        from .voice_import_analysis import AcousticModels, mono_audio, resample
        from .voice_import_models import model_ready
        source = Path(request['source_path'])
        if not model_ready(root, 'sherpa-diarization', verify_hash=True):
            raise ValueError('Install the local speaker-check models before checking this reference.')
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        audio, rate = sf.read(source, dtype='float32', always_2d=True)
        if not .3 <= len(audio) / rate <= 30 or audio.shape[1] not in (1, 2) or not np.isfinite(audio).all():
            raise ValueError('Check a finite mono/stereo recording between 0.3 and 30 seconds.')
        from .voice_import_pcm import apply_channel_policy
        policy = request.get('channel_policy')
        mono, channel = mono_audio(audio, rate) if policy is None else (apply_channel_policy(audio, policy), policy)
        models = AcousticModels(root, options, progress)
        signal = resample(mono, rate, 16000)
        # Keep the independently measured within-clip evidence even when
        # an expressive voice is difficult for VAD to detect.
        result = models.reference_speakers(signal)
        if model_ready(root, 'silero-vad', verify_hash=True):
            detection = models.speech(signal)
            speech_seconds = sum(end-start for start, end in detection['intervals'])
            maximum = max(detection['probabilities'], default=0.)
            segmentation = result.get('segmentation') or {}
            confidently_empty = (len(signal) >= 16000 and not speech_seconds and maximum < .35
                                 and float(np.quantile(detection['probabilities'], .95)) < .1
                                 and segmentation.get('measured_frame_coverage', 0.) >= .9
                                 and segmentation.get('speech_seconds', 1.) < .1)
            result['speech_activity'] = {'status': 'no_speech' if confidently_empty else 'speech' if speech_seconds else 'uncertain',
                                         'seconds': round(speech_seconds, 3), 'max_probability': round(maximum, 4)}
            if speech_seconds >= .8:
                _, extractor = models.speaker_tools()
                from .voice_import_speaker_purity import profile_embedding
                result.update(profile_embedding(extractor, signal, detection['intervals']))
        if hashlib.sha256(source.read_bytes()).hexdigest() != digest:
            raise ValueError('The reference changed while its speakers were checked.')
        result.update(verified_file_sha256=digest, channel_analysis=channel)
    else:
        raise ValueError('This local import operation is unavailable.')
    if action in ('analyse', 'enhance', 'recover_cleanup'):
        result['processing'] = {'device': 'cpu', 'cpu_thread_limit': options['cpu_threads']}
    target = Path(args.result)
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_suffix('.tmp')
    temporary.write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), 'utf-8')
    temporary.replace(target)


if __name__ == '__main__':
    main()
