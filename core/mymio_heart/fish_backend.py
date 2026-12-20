"""An owned audio.cpp worker for local Fish Audio Drama 3 speech."""
from __future__ import annotations

import base64
import http.client
import io
import json
import math
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import threading
import time
import unicodedata
import uuid
import wave

from .native_controls import (FISH_DIRECTOR_TAG, FISH_PHONEME_BLOCK, FISH_POINT_TAGS,
                              fish_director_enabled, only_nonverbal, phoneme_shorthand)
from .owned_native_process import spawn_owned
from .speech_expression_schema import FISH_ACTING_DIRECTIONS

CHECKPOINT_ID = 'fish-drama3'
VERSION = '0.9.8'
ADAPTER_REVISION = 3
SAMPLE_RATE = 44100
MAX_SECONDS = 300
MAX_WAVE_BYTES = SAMPLE_RATE * 2 * MAX_SECONDS + 1024 * 1024
MAX_RESULT_BYTES = ((MAX_WAVE_BYTES + 2) // 3) * 4 + 1024 * 1024
MAX_ERROR_BYTES = 16 * 1024
CONTEXT_LENGTH = 1536
TEXT_CHUNK_SIZE = 240
MAX_TOKENS = 640
MINIMUM_FREE_HOST_BYTES = 6 * 1024**3
LOW_MEMORY_MESSAGE = ('Fish Audio Drama 3 needs about 6 GB of free system memory to start. '
                      'Close unused apps and retry, or choose OmniVoice for this voice.')

_REACTIONS = {
    'laughter': '[laughs]', 'sigh': '[sighs]', 'confirmation-en': '[affirmative hum]',
    'question-en': '[questioning hum]', 'question-ah': '[surprised question]',
    'question-oh': '[questioning with mild surprise]', 'question-ei': '[startled question]',
    'question-yi': '[curious question]', 'surprise-ah': '[surprised gasp]',
    'surprise-oh': '[soft gasp of recognition]', 'surprise-wa': '[delighted gasp]',
    'surprise-yo': '[brief surprised exclamation]', 'dissatisfaction-hnn': '[displeased grunt]',
}
_POINT_CUES = frozenset(_REACTIONS.values()) | {f'[{tag}]' for tag in FISH_POINT_TAGS}
_MOODS = {
    'warm': 'warmth', 'cheerful': 'brightness', 'calm': 'composure',
    'tense': 'tension', 'playful': 'playfulness', 'irritated': 'impatience',
    'dramatic': 'theatrical color',
}
_EMOTIONS = {
    'happy': 'warm and happy', 'sad': 'sad and subdued', 'angry': 'angry and forceful',
    'excited': 'excited and energetic', 'calm': 'calm and relaxed', 'tender': 'soft and tender',
}
_SPEECH_TYPES = {
    'whisper': 'whispering', 'shout': 'shouting', 'narration': 'clear narration',
    'conversation': 'natural conversation', 'chant': 'rhythmic chant',
}
_INTONATION = {'question': 'with questioning intonation', 'exclamation': 'with emphatic intonation'}
_LITERAL_BRACKETS = str.maketrans('[]', '()')
_LITERAL_MARKUP = str.maketrans('[]<>', '()()')
_SPECIAL_TAGS = re.compile(r'<\|[^<>\r\n]*\|>')
_LIMIT_MESSAGE = 'Fish Audio Drama 3 reached its generation limit. Split the message into shorter passages.'


class FishUnavailable(RuntimeError):
    """The selected Fish engine could not start or generate usable audio."""

    def __init__(self, message, code='runtime_error', *, status=None):
        super().__init__(message)
        self.code = code
        self.status = status


class FishCancelled(RuntimeError):
    """The owned Fish request was stopped before it could publish audio."""


def fingerprint(assets):
    """Cheap identity of the verified assets chosen for this worker."""
    files = []
    for name in ('binary', 'weights'):
        path = Path(assets[name]).resolve()
        stat = path.stat()
        files.append((str(path), stat.st_size, stat.st_mtime_ns))
    return VERSION, ADAPTER_REVISION, assets['backend'], assets.get('device_index'), tuple(files)


def _strip_protocol_tags(spoken, *, allow_phonemes=False):
    if not allow_phonemes:
        return _SPECIAL_TAGS.sub('', spoken)
    parts, offset = [], 0
    for match in FISH_PHONEME_BLOCK.finditer(spoken):
        parts.append(_SPECIAL_TAGS.sub('', spoken[offset:match.start()]))
        parts.append(match.group())
        offset = match.end()
    parts.append(_SPECIAL_TAGS.sub('', spoken[offset:]))
    return ''.join(parts)


def _mood_tone(controls):
    tone = _MOODS.get(str(controls.get('mood')))
    intensity = controls.get('mood_intensity', 60)
    if not tone or type(intensity) is not int or not 0 < intensity <= 100:
        return None
    strength = 'subtle' if intensity <= 33 else 'clear' if intensity <= 67 else 'strong'
    return f'{strength} {tone}'


def _opens_with_director_cue(spoken):
    while match := FISH_DIRECTOR_TAG.match(spoken):
        if match.group() not in _POINT_CUES:
            return True
        spoken = spoken[match.end():].lstrip()
    return False


def _text(text, reference, controls):
    from .language_codes import generation_language
    from .omnivoice_runtime import prepare_text

    if not isinstance(text, str) or not text.strip() or '\x00' in text or len(text) > 5000:
        raise ValueError('Enter between one and 5,000 characters of speech text.')
    trusted = fish_director_enabled()
    cleaned = _strip_protocol_tags(text, allow_phonemes=trusted)
    literal = _LITERAL_BRACKETS if trusted else _LITERAL_MARKUP
    parts, cursor = [], 0
    for match in FISH_DIRECTOR_TAG.finditer(cleaned):
        parts.append(cleaned[cursor:match.start()].translate(literal))
        tag = match[1]
        if tag in _REACTIONS:
            parts.append(_REACTIONS[tag])
        elif tag in FISH_POINT_TAGS:
            parts.append(match.group())
        elif phoneme_shorthand(tag):
            parts.append(f'<|phoneme_start|>{tag}<|phoneme_end|>')
        elif trusted:
            parts.append(match.group())
        else:
            parts.append(match.group().translate(literal))
        cursor = match.end()
    parts.append(cleaned[cursor:].translate(literal))
    spoken = prepare_text(''.join(parts), generation_language(controls, reference), dict(controls),
                          native_numbers=False).strip()
    if not spoken:
        raise ValueError('Enter some speech text for Fish Audio Drama 3.')
    # A point cue describes a moment, so it can coexist with the phrase's delivery.
    if not _opens_with_director_cue(spoken) and not only_nonverbal(cleaned, fish=True):
        mood = _mood_tone(controls)
        emotion = _EMOTIONS.get(str(controls.get('emotion')))
        if mood and emotion:
            emotion = f'sound {emotion} in this phrase'
        acting = FISH_ACTING_DIRECTIONS.get(str(controls.get('acting_cue')))
        cues = [cue for cue in (
            acting or emotion, _SPEECH_TYPES.get(str(controls.get('speech_type'))),
            _INTONATION.get(str(controls.get('intonation'))),
        ) if cue]
        if mood:
            cues.append(f'with {mood} underneath' if cues else f'keep {mood} in the voice')
        if cues:
            spoken = f"[{', '.join(cues)}] {spoken}"
    return spoken


def _reference(store, reference):
    transcript = reference.get('transcript')
    if not isinstance(transcript, str) or not transcript.strip():
        raise ValueError('Add the exact transcript to this voice recording before using Fish Audio Drama 3.')
    if '\x00' in transcript:
        raise ValueError('The voice transcript contains an invalid character. Edit it in My Voices and try again.')
    try:
        path = Path(reference['path']).resolve(strict=True)
        if not path.is_relative_to(Path(store.root).resolve()) or not path.is_file() or path.suffix.lower() != '.wav':
            raise ValueError('Recording must be a WAV in the local voice library.')
    except (KeyError, TypeError, OSError, RuntimeError, ValueError) as error:
        raise ValueError('Choose a saved WAV recording from My Voices for Fish Audio Drama 3.') from error
    cleaned = ' '.join(_SPECIAL_TAGS.sub('', unicodedata.normalize('NFC', transcript)).translate(_LITERAL_MARKUP).split())
    if not cleaned:
        raise ValueError('Add the words spoken in this recording to its transcript in My Voices.')
    return path, cleaned


def _decode_wave(packet):
    from .pcm import check_speech_pcm
    import numpy as np

    if len(packet) > MAX_WAVE_BYTES:
        raise FishUnavailable('Fish Audio Drama 3 returned speech longer than the five-minute limit.')
    try:
        with wave.open(io.BytesIO(packet), 'rb') as source:
            if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (1, 2, SAMPLE_RATE):
                raise FishUnavailable('Fish Audio Drama 3 returned an unexpected audio format.')
            count = source.getnframes()
            if not 0 < count <= SAMPLE_RATE * MAX_SECONDS:
                raise FishUnavailable('Fish Audio Drama 3 returned an empty or oversized recording.')
            pcm = source.readframes(count)
            if len(pcm) != count * 2:
                raise FishUnavailable('Fish Audio Drama 3 returned an incomplete recording.')
        check_speech_pcm(pcm, SAMPLE_RATE)
    except (ValueError, wave.Error, EOFError) as error:
        raise FishUnavailable('Fish Audio Drama 3 returned unreadable speech. Check the voice sample and try again.') from error
    return np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768.


def _apply_speed(packet, speed, directory, cancelled):
    from .voice_import_source import ImportCancelled, ffmpeg_tool, run_process

    if speed == 1:
        return packet
    with tempfile.TemporaryDirectory(dir=directory, prefix='tempo-') as temporary:
        source = Path(temporary) / 'source.wav'
        target = Path(temporary) / 'paced.wav'
        source.write_bytes(packet)
        try:
            run_process([ffmpeg_tool('ffmpeg'), '-hide_banner', '-v', 'error', '-nostdin',
                         '-protocol_whitelist', 'file', '-i', source, '-af', f'atempo={speed:.6f}',
                         '-ac', '1', '-ar', str(SAMPLE_RATE), '-c:a', 'pcm_s16le',
                         '-fs', str(MAX_WAVE_BYTES + 1), target], timeout=45, cancel=cancelled)
            if target.stat().st_size > MAX_WAVE_BYTES:
                raise FishUnavailable('The selected speech speed would exceed the five-minute output limit.')
            return target.read_bytes()
        except ImportCancelled as error:
            raise FishCancelled('Speech was stopped before it could be published.') from error
        except (OSError, TimeoutError, RuntimeError, ValueError) as error:
            if isinstance(error, FishUnavailable):
                raise
            raise FishUnavailable('Mymio could not apply the selected speech speed. Retry at normal speed.') from error


def _ready_assets(store):
    from .fish_assets import ready_assets

    try:
        assets = ready_assets(store)
        if not assets:
            raise ValueError('Assets are not installed.')
        return assets
    except (OSError, ValueError, RuntimeError) as error:
        raise FishUnavailable('Set up Fish Audio Drama 3 in Settings before generating speech.', 'assets_unavailable') from error


def _native_error(status, body):
    kind = message = ''
    try:
        document = json.loads(body)
        error = document.get('error') if isinstance(document, dict) else None
        if isinstance(error, dict):
            kind = error.get('type') if isinstance(error.get('type'), str) else ''
            message = error.get('message') if isinstance(error.get('message'), str) else ''
    except (ValueError, TypeError):
        pass
    detail = message.casefold()
    if kind == 'server_busy':
        return FishUnavailable('The Fish Audio worker is busy. Wait for the current speech request before retrying.', 'worker_busy', status=status)
    if kind == 'insufficient_memory' or any(value in detail for value in (
            'out of memory', 'out_of_device_memory', 'out_of_host_memory', 'failed to allocate', 'bad_alloc')):
        return FishUnavailable('Fish Audio could not allocate enough memory. Free system memory or select another device in Processing settings.',
                               'allocation_failed', status=status)
    if status in (400, 422) or kind == 'invalid_request_error':
        return FishUnavailable('The Fish Audio runtime could not use this speech request. Check the reference recording and transcript.',
                               'invalid_request', status=status)
    return FishUnavailable(f'Fish Audio could not render this request (HTTP {status}). Check the selected device and try a shorter line.',
                           'worker_request_failed', status=status)


def _seconds(milliseconds):
    return milliseconds / 1000 if type(milliseconds) in (int, float) and 0 <= milliseconds < 1e9 else None


def _task_result(body):
    try:
        document = json.loads(body)
        custom = document['custom_schema_output']
        native = custom['data']
        if custom['schema'] != 'drama3_generation_v1' or type(native['reached_limit']) is not bool:
            raise ValueError('Unknown completion metadata')
        if native['reached_limit']:
            raise FishUnavailable(_LIMIT_MESSAGE, 'generation_limit')
        encoded = document['audio']
        if not isinstance(encoded, str) or len(encoded) > ((MAX_WAVE_BYTES + 2) // 3) * 4:
            raise ValueError('Invalid output size')
        packet = base64.b64decode(encoded, validate=True)
        timing = document.get('timing')
        wall = _seconds(timing.get('wall_ms')) if isinstance(timing, dict) else None
        return packet, {'native_seconds': wall, 'native_generation_seconds': _seconds(native.get('wall_ms')),
                        'reached_limit': False, 'acoustic_frames': native.get('frames') if type(native.get('frames')) is int else None}
    except (KeyError, TypeError, ValueError, OverflowError) as error:
        raise FishUnavailable('Fish Audio returned invalid audio or completion information. Retry the request.',
                               'invalid_result') from error


class FishModel:
    sampling_rate = SAMPLE_RATE

    def __init__(self, store, checkpoint, *, timeout=600., windowed_codec=False):
        self.store, self.checkpoint, self.timeout = store, dict(checkpoint), timeout
        self.windowed_codec = windowed_codec  # Benchmark opt-in. Live keeps the existing offline codec profile.
        self.assets = _ready_assets(store)
        self.device_index = self.assets.get('device_index') if self.assets['backend'] == 'vulkan' else None
        self.device = f'vulkan:{self.device_index}' if self.device_index is not None else self.assets['backend']
        self.process = self._job = self._log = self.port = self.directory = None
        self.model_id = None
        self.requests_completed = 0
        self._loaded = False
        self._worker_start_seconds = 0.
        self.last_result = None
        self.last_failure = None
        self._closed = threading.Event()
        self._operation = threading.RLock()

    def worker_status(self):
        process = self.process
        running = process is not None and process.poll() is None
        return {'running': running, 'loaded': running and self._loaded, 'pid': process.pid if running else None,
                'requests_completed': self.requests_completed, 'version': VERSION,
                'backend': self.assets['backend'], 'device_index': self.device_index,
                'device_name': self.assets.get('device_name'), 'device_message': self.assets.get('device_message'),
                'last_result': self.last_result, 'last_failure': self.last_failure, 'prompt_cache_scope': 'native encoded WAV cache'}

    def _record_failure(self, error, stage):
        from .observability import observe

        self.last_failure = {'code': error.code, 'stage': stage, 'http_status': error.status,
                             'device_index': self.device_index, 'backend': self.assets['backend']}
        observe(self.store, category='model', event='fish_request_failed', level='warning',
                message=str(error), details={'checkpoint_id': CHECKPOINT_ID, **self.last_failure})

    def _check_cancelled(self, cancelled):
        if self._closed.is_set() or (cancelled is not None and cancelled.is_set()):
            raise FishCancelled('Speech generation was stopped before it could be published.')

    def _config(self):
        from .speech_cpu import requested_threads

        backend = self.assets['backend']
        available = max(1, os.cpu_count() or 1)
        threads = min(requested_threads(self.store) or 8, available)
        session = {
            'fish_drama3.context_length': CONTEXT_LENGTH,
            'fish_drama3.codec_encoder_chunk_samples': 65536,
            'fish_drama3.codec_window_frames': 32 if self.windowed_codec else 0,
            'fish_drama3.reference_cache_dir': str(Path(self.store.root) / 'voice-prompts/fish-drama3'),
            'moe_disk_experts': True, 'moe_cpu_expert_layers': 0, 'moe_expert_cache_size': 8,
            'moe_disk_expert_read_threads': 4,
        }
        if self.windowed_codec:
            session['fish_drama3.codec_overlap'] = True
        if backend == 'vulkan':
            session['fish_drama3.codec_backend'] = 'cpu'
        return {
            'host': '127.0.0.1', 'port': self.port, 'backend': backend, 'threads': threads,
            **({'device': self.device_index} if self.device_index is not None else {}),
            'ui': False, 'ui_management': False, 'lazy_load': True, 'max_loaded_models': 1,
            # The server estimates residency from the full GGUF, including
            # experts that this configuration reads on demand from disk.
            'idle_unload_ms': 0, 'max_request_body_bytes': 1024 * 1024, 'min_free_memory_mb': 0,
            'log_request_body': False,
            'models': [{'id': self.model_id, 'family': 'fish_drama3', 'path': str(self.assets['weights']),
                        'task': 'tts', 'mode': 'offline', 'session_options': session,
                        'default_request_options': {'top_k': 4097, 'top_p': .9,
                                                    'text_chunk_size': TEXT_CHUNK_SIZE}}],
        }

    def start(self, cancelled=None):
        from .observability import observe
        from .omnivoice_runtime import _report_stage
        from .vulkan_backend import available_host_bytes

        with self._operation:
            self._check_cancelled(cancelled)
            if self.worker_status()['running']:
                return
            self._stop()
            available = available_host_bytes()
            if available is not None and available < MINIMUM_FREE_HOST_BYTES:
                error = FishUnavailable(LOW_MEMORY_MESSAGE, 'insufficient_host_memory')
                self._record_failure(error, 'preflight')
                raise error
            self.assets = _ready_assets(self.store)
            self.device_index = self.assets.get('device_index') if self.assets['backend'] == 'vulkan' else None
            self.device = f'vulkan:{self.device_index}' if self.device_index is not None else self.assets['backend']
            details = {'checkpoint_id': CHECKPOINT_ID, 'backend': self.assets['backend']}
            _report_stage(self.store, 'Starting Fish Audio Drama 3', details=details)
            started = time.perf_counter()
            try:
                worker_root = Path(self.assets['root']) / 'workers'
                worker_root.mkdir(parents=True, exist_ok=True)
                self.directory = tempfile.TemporaryDirectory(dir=worker_root, prefix='fish-')
                directory = Path(self.directory.name)
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
                    listener.bind(('127.0.0.1', 0))
                    self.port = listener.getsockname()[1]
                self.model_id = 'mymio-fish-' + uuid.uuid4().hex
                config = directory / 'server.json'
                config.write_text(json.dumps(self._config()), encoding='utf-8')
                self._log = (directory / 'worker.log').open('wb')
                binary = Path(self.assets['binary'])
                self.process, self._job = spawn_owned(
                    [str(binary), '--config', str(config), '--no-ui', '--log'], cwd=binary.parent,
                    stdin=subprocess.DEVNULL, stdout=self._log, stderr=self._log,
                    env={**os.environ, 'TMP': str(directory), 'TEMP': str(directory)},
                    creationflags=getattr(subprocess, 'BELOW_NORMAL_PRIORITY_CLASS', 0),
                )
                deadline = time.monotonic() + 30.
                while time.monotonic() < deadline:
                    self._check_cancelled(cancelled)
                    if self.process.poll() is not None:
                        raise FishUnavailable('Fish Audio could not open the configured runtime. Check its installation and selected device in Settings.',
                                              'worker_start_failed')
                    if self._handshake():
                        self._worker_start_seconds = time.perf_counter() - started
                        observe(self.store, category='model', event='fish_worker_started',
                                message='The local Fish Audio worker registered the model. Weights load with the first render.',
                                details={**details, 'pid': self.process.pid, 'runtime_version': VERSION,
                                         'device_index': self.device_index, 'worker_start_seconds': self._worker_start_seconds})
                        return
                    self._closed.wait(.15)
                raise FishUnavailable('Fish Audio Drama 3 did not start in time. Retry from Settings or choose another speech model.',
                                      'worker_start_timeout')
            except OSError as error:
                self._stop()
                failure = FishUnavailable('Mymio could not start the local Fish Audio Drama 3 worker. Check its setup in Settings.', 'worker_start_failed')
                self._record_failure(failure, 'worker_start')
                raise failure from error
            except FishUnavailable as error:
                self._record_failure(error, 'worker_start')
                self._stop()
                raise
            except BaseException:
                self._stop()
                raise

    def _handshake(self):
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=.7)
        try:
            connection.request('GET', '/v1/models')
            response = connection.getresponse()
            packet = response.read(1024 * 1024 + 1)
            if response.status != 200 or len(packet) > 1024 * 1024:
                return False
            data = json.loads(packet).get('data')
            row = next((row for row in data if isinstance(row, dict) and row.get('id') == self.model_id), None) if isinstance(data, list) else None
            if row is None:
                return False
            if self.device_index is not None and row.get('device') != self.device_index:
                raise FishUnavailable('The local Fish Audio worker is not using the selected Vulkan device. Check Processing settings.',
                                      'device_mismatch')
            return True
        except (AttributeError, ValueError, OSError, http.client.HTTPException):
            return False
        finally:
            connection.close()

    def _complete_request(self, payload, cancelled):
        connection = http.client.HTTPConnection('127.0.0.1', self.port, timeout=self.timeout)
        result, finished = {}, threading.Event()

        def request():
            try:
                connection.request('POST', '/v1/tasks/run', json.dumps(payload).encode('utf-8'),
                                   headers={'Content-Type': 'application/json'})
                response = connection.getresponse()
                if response.status != 200:
                    raise _native_error(response.status, response.read(MAX_ERROR_BYTES + 1)[:MAX_ERROR_BYTES])
                data = response.read(MAX_RESULT_BYTES + 1)
                if len(data) > MAX_RESULT_BYTES:
                    raise FishUnavailable('Fish Audio returned a recording over the output size limit. Shorten the message.', 'output_limit')
                result['task_result'] = _task_result(data)
            except (OSError, http.client.HTTPException, FishUnavailable) as error:
                result['error'] = error
            finally:
                connection.close()
                finished.set()

        reader = threading.Thread(target=request, name='mymio-fish-response', daemon=True)
        reader.start()
        deadline = time.monotonic() + self.timeout
        try:
            while not finished.wait(.15):
                self._check_cancelled(cancelled)
                if time.monotonic() >= deadline:
                    raise FishUnavailable('Fish Audio Drama 3 took too long. Try a shorter message.', 'request_timeout')
                if self.process.poll() is not None:
                    raise FishUnavailable('Fish Audio Drama 3 stopped while rendering. Check available memory and try again.', 'worker_exited')
            self._check_cancelled(cancelled)
            if 'task_result' not in result:
                error = result.get('error')
                if isinstance(error, FishUnavailable):
                    raise error
                raise FishUnavailable('Mymio could not receive the Fish Audio Drama 3 recording.', 'worker_connection_failed') from error
            return result['task_result']
        except FishUnavailable as error:
            if error.code not in {'generation_limit', 'invalid_request', 'worker_busy'}:
                self._stop()
            raise
        except BaseException:
            self._stop()
            raise
        finally:
            connection.close()
            reader.join(3.)

    def generate(self, reference, text, speed, controls, *, cancelled=None):
        from .observability import observe
        from .omnivoice_runtime import _report_stage

        with self._operation:
            self._check_cancelled(cancelled)
            if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not math.isfinite(speed) or not .5 <= speed <= 2.:
                raise ValueError('Speech speed must be between 0.5 and 2.')
            if controls.get('duration') is not None:
                raise ValueError('Fixed-duration speech is unavailable with Fish Audio Drama 3. Clear the duration or choose OmniVoice.')
            path, transcript = _reference(self.store, reference)
            spoken = _text(text, reference, controls)
            request = {
                'text': spoken, 'max_tokens': MAX_TOKENS,
                'voice_ref': {'type': 'path', 'path': str(path)}, 'reference_text': transcript,
                'options': {'temperature': .75},
            }
            seed = controls.get('seed')
            if type(seed) is int and seed >= 0:
                request['seed'] = seed
            self.start(cancelled)
            cold = not self._loaded
            details = {'checkpoint_id': CHECKPOINT_ID, 'backend': self.assets['backend']}
            started = time.perf_counter()
            _report_stage(self.store, 'Loading Fish Audio weights and generating speech' if cold else
                          'Generating speech with Fish Audio Drama 3', details=details)
            try:
                packet, native = self._complete_request({'model': self.model_id, 'request': request}, cancelled)
                request_seconds = time.perf_counter() - started
                _report_stage(self.store, 'Checking generated Fish Audio Drama 3 audio', details=details)
                validating = time.perf_counter()
                samples = _decode_wave(packet)
                validation_seconds = time.perf_counter() - validating
                tempo_seconds = 0.
                if speed != 1:
                    _report_stage(self.store, 'Adjusting Fish Audio speaking pace', details=details)
                    adjusting = time.perf_counter()
                    paced = _apply_speed(packet, speed, self.directory.name, cancelled)
                    tempo_seconds = time.perf_counter() - adjusting
                    validating = time.perf_counter()
                    samples = _decode_wave(paced)
                    validation_seconds += time.perf_counter() - validating
            except FishUnavailable as error:
                self._record_failure(error, 'generation')
                raise
            self._check_cancelled(cancelled)
            self._loaded = True
            native_seconds = native.get('native_seconds')
            native_generation = native.get('native_generation_seconds')
            self.last_result = {**native, 'cold_start': cold, 'request_seconds': request_seconds,
                                'worker_start_seconds': self._worker_start_seconds if cold else 0.,
                                'cold_overhead_seconds': max(0., request_seconds - native_seconds) if cold and native_seconds is not None else None,
                                'native_preparation_seconds': max(0., native_seconds - native_generation) if native_seconds is not None and native_generation is not None else None,
                                'tempo_seconds': tempo_seconds, 'validation_seconds': validation_seconds,
                                'audio_seconds': len(samples) / SAMPLE_RATE}
            self.requests_completed += 1
            observe(self.store, category='model', event='fish_request_completed',
                    message='Fish Audio Drama 3 speech is ready.',
                    details={**details, 'device_index': self.device_index, **self.last_result})
            return samples, SAMPLE_RATE

    def _stop(self):
        process, self.process = self.process, None
        self._loaded = False
        try:
            if process is not None and process.poll() is None:
                if self._job is not None:
                    self._job.close()
                else:
                    process.terminate()
                try:
                    process.wait(timeout=3.)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=3.)
        finally:
            if self._job is not None:
                self._job.close()
                self._job = None
            if self._log is not None:
                self._log.close()
                self._log = None
            if self.directory is not None:
                self.directory.cleanup()
                self.directory = None

    def close(self):
        self._closed.set()
        with self._operation:
            self._stop()
