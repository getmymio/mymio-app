import base64
import io
import json
from pathlib import Path
from types import SimpleNamespace
import threading
import wave

import numpy as np
import pytest

from mymio_heart import fish_backend as fish
from mymio_heart.native_controls import fish_director_scope
from mymio_heart.storage import Store


def wav(rate=fish.SAMPLE_RATE, *, silent=False):
    pcm = np.zeros(rate // 3, dtype='<i2')
    if not silent:
        pcm[:] = (5000 * np.sin(np.arange(len(pcm)) * .043)).astype('<i2')
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as output:
        output.setparams((1, 2, rate, len(pcm), 'NONE', ''))
        output.writeframes(pcm.tobytes())
    return buffer.getvalue()


def local_model(monkeypatch, tmp_path, **options):
    store = Store(tmp_path / 'data')
    binary = tmp_path / 'audiocpp_server.exe'
    weights = tmp_path / 'verified.gguf'
    binary.touch()
    weights.touch()
    assets = {'backend': 'vulkan', 'device_index': 2, 'device_name': 'Fixture GPU',
              'binary': binary, 'weights': weights, 'root': tmp_path}
    monkeypatch.setattr(fish, '_ready_assets', lambda _store: assets)
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: 8 * 1024**3)
    return fish.FishModel(store, {'id': fish.CHECKPOINT_ID}, **options)


def test_foreign_native_controls_and_style_preserve_spoken_words():
    rendered = fish._text(
        'Mówię [B EY1 S]. [laughter] <|speaker:2|><|im_start|> Dalej.\n'
        '<|phoneme_start|>Z L AA1 T IY0<|phoneme_end|>',
        {'language_id': 'pl'}, {'emotion': 'excited', 'speech_type': 'whisper'},
    )
    assert rendered.startswith('[excited and energetic, whispering] Mówię')
    assert '<|phoneme_start|>B EY1 S<|phoneme_end|>' in rendered
    assert 'Z L AA1 T IY0' in rendered and '<|phoneme_start|>Z L' not in rendered
    assert '[laughs]' in rendered
    assert '<|speaker:2|>' not in rendered and '<|im_start|>' not in rendered
    assert fish._strip_protocol_tags('<|phoneme_start|><|speaker:3|>bad<|phoneme_end|>') == 'bad'
    with fish_director_scope(True):
        assert fish._text('[dramatic pause] Hi!', {}, {'emotion': 'angry'}) == '[dramatic pause] Hi!'
        assert fish._text('<|phoneme_start|>Z L AA1 T IY0<|phoneme_end|> Hi!', {}, {}) == (
            '<|phoneme_start|>Z L AA1 T IY0<|phoneme_end|> Hi!')
    assert fish._text('[dramatic pause] Hi!', {}, {'emotion': 'angry'}) == '[angry and forceful] (dramatic pause) Hi!'
    assert fish._text('[sigh] Fine.', {}, {'emotion': 'calm'}) == '[calm and relaxed] [sighs] Fine.'


def test_fish_number_reading_and_intonation_keep_reference_and_spoken_language_separate():
    from num2words import num2words

    reference = {'language_id': 'en'}
    text = 'Mam 12 kotów i 3,5 kg karmy. Widzimy się o 12:30.'
    assert fish._text(text, reference, {'language_id': 'pl'}) == text
    result = fish._text(text, reference, {'language_id': 'pl', 'normalize_text': True, 'intonation': 'question'})
    assert result == '[with questioning intonation] ' + text.replace('Mam 12', 'Mam ' + num2words(12, lang='pl'))
    with fish_director_scope(True):
        phonemes = '<|phoneme_start|>B EY 1 S<|phoneme_end|>'
        assert fish._text('Raport 2 ' + phonemes, {}, {'language_id': 'pl', 'normalize_text': True}) == (
            'Raport ' + num2words(2, lang='pl') + ' ' + phonemes)


@pytest.mark.parametrize(('mood', 'tone'), [
    ('warm', 'warmth'), ('cheerful', 'brightness'), ('calm', 'composure'),
    ('tense', 'tension'), ('playful', 'playfulness'), ('irritated', 'impatience'),
    ('dramatic', 'theatrical color'),
])
def test_fish_mood_is_sustained_alongside_local_delivery(mood, tone):
    text = '[sigh] Wszystko dobrze? [laughter]'
    controls = {'mood': mood, 'emotion': 'sad', 'speech_type': 'whisper', 'intonation': 'question'}
    assert fish._text(text, {'language_id': 'pl'}, controls) == (
        f'[sound sad and subdued in this phrase, whispering, with questioning intonation, with clear {tone} underneath] '
        '[sighs] Wszystko dobrze? [laughs]')
    assert fish._text('Dawaj!', {}, {'mood': mood, 'emotion': 'excited'}).startswith(
        f'[sound excited and energetic in this phrase, with clear {tone} underneath]')


@pytest.mark.parametrize(('intensity', 'prefix'), [
    (0, ''), (1, '[keep subtle warmth in the voice] '), (60, '[keep clear warmth in the voice] '),
    (100, '[keep strong warmth in the voice] '), (False, ''), (101, ''),
])
def test_fish_mood_intensity_guides_the_cue(intensity, prefix):
    assert fish._text('Hi.', {}, {'mood': 'warm', 'mood_intensity': intensity}) == prefix + 'Hi.'
    assert fish._text('Hi.', {}, {'mood': 'balanced', 'mood_intensity': 100}) == 'Hi.'


def test_fish_reaction_only_keeps_the_native_tag_in_any_mood():
    controls = {'mood': 'dramatic', 'mood_intensity': 100, 'acting_cue': 'theatrical_build'}
    assert fish._text('[laughter]', {}, controls) == '[laughs]'
    assert fish._text('[sighs]', {}, controls) == '[sighs]'
    assert fish._text('[confirmation-en]', {}, controls) == '[affirmative hum]'


def test_fish_private_directions_override_mood_after_a_point_cue():
    controls = {'mood': 'dramatic', 'mood_intensity': 100, 'emotion': 'angry'}
    text = '[sigh] [In a steady whisper.] Here.'
    with fish_director_scope(True):
        assert fish._text(text, {}, controls) == '[sighs] [In a steady whisper.] Here.'
    assert fish._text(text, {}, controls) == (
        '[sound angry and forceful in this phrase, with strong theatrical color underneath] '
        '[sighs] (In a steady whisper.) Here.')


@pytest.mark.parametrize(('cue', 'direction'), [
    ('matter_of_fact', 'speak matter-of-factly'), ('gentle_reassurance', 'reassure gently'),
    ('warm_smile', 'let a small smile color the voice'), ('dry_teasing', 'tease with a dry edge'),
    ('bright_anticipation', 'sound expectant and bright'), ('held_back_frustration', 'hold back the frustration'),
    ('quiet_tension', 'speak with quiet tension'), ('theatrical_build', 'build emphasis through the phrase'),
    ('curious_turn', 'let curiosity rise'),
])
def test_fish_local_acting_cue_refines_emotion_and_keeps_profile_mood(cue, direction):
    controls = {'acting_cue': cue, 'emotion': 'excited', 'mood': 'calm',
                'intonation': 'question', 'speech_type': 'whisper'}
    assert fish._text('Widzisz?', {}, controls) == (
        f'[{direction}, whispering, with questioning intonation, with clear composure underneath] Widzisz?')
    assert fish._text('Widzisz?', {}, {'acting_cue': cue, 'mood': 'balanced'}) == f'[{direction}] Widzisz?'
    assert fish._text('Widzisz?', {}, {'acting_cue': 'not_a_cue'}) == 'Widzisz?'


def test_rejects_empty_bad_rate_truncated_and_silent_wavs():
    samples = fish._decode_wave(wav())
    assert samples.shape == (fish.SAMPLE_RATE // 3,)
    assert samples.dtype == np.float32
    for invalid in (b'', wav(24000), wav()[:-42], wav(silent=True)):
        with pytest.raises(fish.FishUnavailable):
            fish._decode_wave(invalid)


def native_result(*, reached=False):
    return json.dumps({'audio': base64.b64encode(wav()).decode('ascii'), 'sample_rate': 44100, 'channels': 1,
                       'timing': {'wall_ms': 52.1, 'audio_duration_ms': 333},
                       'custom_schema_output': {'schema': 'drama3_generation_v1',
                           'data': {'reached_limit': reached, 'frames': 7, 'wall_ms': 45.2}}}).encode('utf-8')


def test_native_task_response_preserves_completion_and_hides_raw_errors():
    packet, receipt = fish._task_result(native_result())
    assert packet == wav() and receipt['acoustic_frames'] == 7
    assert receipt['native_seconds'] == pytest.approx(.0521)
    assert receipt['native_generation_seconds'] == pytest.approx(.0452)
    with pytest.raises(fish.FishUnavailable, match='generation limit') as error:
        fish._task_result(native_result(reached=True))
    assert error.value.code == 'generation_limit'
    with pytest.raises(fish.FishUnavailable, match='invalid audio or completion'):
        fish._task_result(b'{"audio":"hello"}')
    error = fish._native_error(503, b'{"error":{"type":"server_busy","message":"private file path"}}')
    assert error.code == 'worker_busy' and 'private' not in str(error)
    error = fish._native_error(500, b'{"error":{"type":"server_error","message":"VK_ERROR_OUT_OF_DEVICE_MEMORY"}}')
    assert error.code == 'allocation_failed'


def test_windowed_codec_is_an_opt_in_offline_trial(monkeypatch, tmp_path):
    model = local_model(monkeypatch, tmp_path, windowed_codec=True)
    config = model._config()['models'][0]
    assert config['mode'] == 'offline'
    assert config['session_options']['fish_drama3.codec_window_frames'] == 32
    assert config['session_options']['fish_drama3.codec_overlap'] is True
    assert config['session_options']['fish_drama3.codec_backend'] == 'cpu'
    model.windowed_codec = False
    assert model._config()['models'][0]['session_options']['fish_drama3.codec_window_frames'] == 0


def test_worker_http_checks_device_and_uses_structured_task_endpoint(monkeypatch, tmp_path):
    model = local_model(monkeypatch, tmp_path)
    model.model_id, model.port = 'owned-fish', 4242
    model.process = SimpleNamespace(poll=lambda: None)
    calls = []
    replies = iter([json.dumps({'data': [{'id': model.model_id, 'device': 2}]}).encode(), native_result(),
                    json.dumps({'data': [{'id': model.model_id, 'device': 0}]}).encode()])

    class Connection:
        def __init__(self, host, port, timeout):
            assert host == '127.0.0.1' and port == model.port and timeout > 0

        def request(self, method, path, body=None, headers=None):
            calls.append((method, path))
            if body is not None:
                assert json.loads(body) == {'model': model.model_id, 'request': {'text': 'Witaj!'}}

        def getresponse(self):
            response = io.BytesIO(next(replies))
            response.status = 200
            return response

        def close(self):
            pass

    monkeypatch.setattr(fish.http.client, 'HTTPConnection', Connection)
    assert model._handshake()
    packet, result = model._complete_request({'model': model.model_id, 'request': {'text': 'Witaj!'}}, None)
    assert packet == wav() and result['reached_limit'] is False
    with pytest.raises(fish.FishUnavailable, match='selected Vulkan device'):
        model._handshake()
    assert calls == [('GET', '/v1/models'), ('POST', '/v1/tasks/run'), ('GET', '/v1/models')]


def test_startup_and_generation_match_the_native_wire_contract(monkeypatch, tmp_path):
    model = local_model(monkeypatch, tmp_path)
    config = {}
    process, job = SimpleNamespace(pid=7, poll=lambda: None, wait=lambda timeout: 0), SimpleNamespace(close=lambda: None)

    def spawn(command, **options):
        config.update(json.loads(Path(command[2]).read_text('utf-8')))
        assert options['cwd'] == tmp_path
        return process, job

    request = {}
    monkeypatch.setattr(fish, 'spawn_owned', spawn)
    monkeypatch.setattr(model, '_handshake', lambda: True)

    def complete(payload, cancelled):
        request.update(payload)
        return fish._task_result(native_result())

    monkeypatch.setattr(model, '_complete_request', complete)
    recording = model.store.root / 'references' / 'głos.wav'
    recording.write_bytes(wav())
    try:
        model.start()
        assert model.worker_status()['running'] and not model.worker_status()['loaded']
        samples, rate = model.generate({'path': str(recording), 'transcript': 'Dokładny\ntranskrypt.'},
                                      'Witaj!', 1., {'seed': 51})
        assert model.worker_status()['loaded'] and model.worker_status()['requests_completed'] == 1
        assert model.worker_status()['device_index'] == 2 and model.device == 'vulkan:2'
        assert model.last_result['cold_start'] and model.last_result['worker_start_seconds'] >= 0
        assert model.last_result['native_preparation_seconds'] == pytest.approx(.0069)
        assert rate == 44100 and len(samples) > 1
        assert config['host'] == '127.0.0.1' and config['ui'] is False and config['log_request_body'] is False
        assert config['models'][0]['family'] == 'fish_drama3'
        assert config['models'][0]['session_options']['moe_disk_experts'] is True
        assert config['device'] == 2
        assert request['request']['voice_ref'] == {'type': 'path', 'path': str(recording)}
        assert request['request']['reference_text'] == 'Dokładny transkrypt.'
        assert request['request']['text'] == 'Witaj!' and request['request']['seed'] == 51
        assert request['model'] == config['models'][0]['id']
        directory = Path(model.directory.name)

        def truncated(_payload, _cancelled):
            return fish._task_result(native_result(reached=True))

        monkeypatch.setattr(model, '_complete_request', truncated)
        with pytest.raises(fish.FishUnavailable, match='generation limit'):
            model.generate({'path': str(recording), 'transcript': 'Dokładny transkrypt.'},
                           'Witaj!', 1., {})
        assert model.worker_status()['requests_completed'] == 1
        assert model.worker_status()['last_failure']['code'] == 'generation_limit'
    finally:
        model.close()
    assert not directory.exists() and not model.worker_status()['running']


def test_cancellation_during_request_releases_the_owned_worker(monkeypatch, tmp_path):
    model = local_model(monkeypatch, tmp_path)
    cancel = threading.Event()
    connection_released = threading.Event()
    child_stopped = threading.Event()
    model.process = SimpleNamespace(poll=lambda: 0 if child_stopped.is_set() else None,
                                    terminate=child_stopped.set, wait=lambda timeout: 0)

    class HangingConnection:
        def __init__(self, *_args, **_kwargs):
            pass

        def request(self, *_args, **_kwargs):
            cancel.set()

        def getresponse(self):
            connection_released.wait(timeout=4.)
            raise OSError('Connection stopped')

        def close(self):
            connection_released.set()

    monkeypatch.setattr(fish.http.client, 'HTTPConnection', HangingConnection)
    with pytest.raises(fish.FishCancelled):
        model._complete_request({'model': 'owned-fish'}, cancel)
    assert child_stopped.is_set() and connection_released.is_set()
    assert model.process is None


def test_insufficient_host_memory_reports_action_before_starting_worker(monkeypatch, tmp_path):
    model = local_model(monkeypatch, tmp_path)
    monkeypatch.setattr('mymio_heart.vulkan_backend.available_host_bytes', lambda: 3 * 1024**3)
    with pytest.raises(fish.FishUnavailable, match='free system memory'):
        model.start()
    assert model.process is None


def test_reference_must_remain_in_the_local_library(monkeypatch, tmp_path):
    model = local_model(monkeypatch, tmp_path)
    outside = tmp_path / 'elsewhere.wav'
    outside.write_bytes(wav())
    with pytest.raises(ValueError, match='My Voices'):
        model.generate({'path': str(outside), 'transcript': 'Hi.'}, 'Hi again.', 1., {})
    assert not model.worker_status()['running']


def test_speed_adjustment_keeps_the_sample_rate(tmp_path):
    from mymio_heart.voice_import_source import ffmpeg_tool

    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg is not available')
    before = fish._decode_wave(wav())
    after = fish._decode_wave(fish._apply_speed(wav(), 1.5, tmp_path, None))
    assert len(after) / len(before) == pytest.approx(1 / 1.5, abs=.1)
    # A pitch-preserving change retains the main frequency while taking fewer samples.
    peak_rate = lambda samples: np.fft.rfftfreq(len(samples), 1 / fish.SAMPLE_RATE)[np.argmax(np.abs(np.fft.rfft(samples)))]
    assert peak_rate(after) == pytest.approx(peak_rate(before), abs=5)
