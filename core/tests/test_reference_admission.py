"""Reference admission rejects missing sound without measuring speech quality."""
import io
from pathlib import Path
from types import SimpleNamespace
import wave

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app, inspect_pcm_reference


def pcm(width=2, channels=1, *, pattern=None, frames=24000):
    silence = b'\x80' if width == 1 else b'\x00' * width
    frame = silence * channels
    pattern = frame if pattern is None else pattern
    size = frames * channels * width
    data = (pattern * (size // len(pattern) + 1))[:size]
    output = io.BytesIO()
    with wave.open(output, 'wb') as audio:
        audio.setparams((channels, width, 48000, 0, 'NONE', 'not compressed'))
        audio.writeframes(data)
    return output.getvalue()


@pytest.mark.parametrize('width', [1, 2, 3, 4])
@pytest.mark.parametrize('channels', [1, 2])
def test_exact_digital_silence_is_rejected_for_all_integer_pcm_widths(tmp_path, width, channels):
    source = tmp_path / 'muted.wav'
    source.write_bytes(pcm(width, channels))
    with pytest.raises(ValueError, match='silent.*microphone or input level.*upload'):
        inspect_pcm_reference(source)


@pytest.mark.parametrize('width', [1, 2, 3, 4])
@pytest.mark.parametrize('channels', [1, 2])
def test_nonzero_signal_is_retained_even_at_the_smallest_pcm_amplitude(tmp_path, width, channels):
    silence = b'\x80' if width == 1 else b'\x00' * width
    quiet = b'\x81' if width == 1 else (1).to_bytes(width, 'little', signed=True)
    source = tmp_path / 'very-quiet.wav'
    source.write_bytes(pcm(width, channels, pattern=(silence + quiet) * channels))
    assert inspect_pcm_reference(source) == .5


def test_unsigned_pcm_zero_is_not_its_silent_midpoint(tmp_path):
    source = tmp_path / 'unsigned-eight-bit.wav'
    source.write_bytes(pcm(1, pattern=b'\x00\xff'))
    assert inspect_pcm_reference(source) == .5


def test_one_active_stereo_channel_is_enough(tmp_path):
    source = tmp_path / 'stereo.wav'
    source.write_bytes(pcm(2, 2, pattern=b'\x00\x00\x01\x00'))
    assert inspect_pcm_reference(source) == .5


def test_audible_tail_is_found_with_bounded_reads_and_full_file_validation(tmp_path, monkeypatch):
    source = tmp_path / 'tail.wav'
    data = bytearray(pcm(frames=72000))
    data[-2:] = b'\x01\x00'
    source.write_bytes(data)
    original = wave.open
    reads = []
    def bounded_reader(*args, **kwargs):
        audio = original(*args, **kwargs)
        readframes = audio.readframes
        def read(count):
            assert count <= 32768, 'Reference validation must not allocate all declared frames at once.'
            reads.append(count)
            return readframes(count)
        audio.readframes = read
        return audio
    monkeypatch.setattr('mymio_heart.app.wave.open', bounded_reader)
    assert inspect_pcm_reference(source) == 1.5
    assert len(reads) >= 3


def test_silent_upload_leaves_existing_voice_and_recordings_untouched(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        good = pcm(pattern=b'\xe8\x03\x18\xfc')
        reference = client.post('/api/references', data={'name': 'Quiet take', 'transcript': 'Exact words.'},
            files={'file': ('quiet.wav', good, 'audio/wav')})
        assert reference.status_code == 201
        existing = client.get('/api/references').json()
        store = client.app.state.store
        original_metadata = store.path.read_bytes()
        files = {path.name: path.read_bytes() for path in (tmp_path / 'references').iterdir()}
        monkeypatch.setattr(client.app.state.engine, '_load', lambda *_: pytest.fail('Invalid recording reached model loading.'))
        response = client.post('/api/references', data={'name': 'Muted microphone', 'transcript': 'My attempted words.', 'request_id': 'a' * 32},
            files={'file': ('muted.wav', pcm(), 'audio/wav')})
        assert response.status_code == 400 and 'silent' in response.json()['detail']
        assert client.get('/api/references').json() == existing
        assert store.path.read_bytes() == original_metadata
        assert {path.name: path.read_bytes() for path in (tmp_path / 'references').iterdir()} == files


def test_silent_converted_microphone_audio_is_rejected_and_temporary_files_are_removed(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        monkeypatch.setattr('mymio_heart.app.shutil.which', lambda *_: 'ffmpeg')
        conversions = []
        def convert(command, **kwargs):
            conversions.append(command)
            Path(command[-1]).write_bytes(pcm())
            return SimpleNamespace(returncode=0)
        monkeypatch.setattr('mymio_heart.app.subprocess.run', convert)
        response = client.post('/api/references', files={'file': ('microphone.webm', b'encoded microphone data', 'audio/webm')})
        assert response.status_code == 400 and 'silent' in response.json()['detail']
        assert len(conversions) == 1
        assert client.get('/api/references').json() == []
        assert list((tmp_path / 'references').iterdir()) == []
