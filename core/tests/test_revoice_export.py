from fractions import Fraction
from threading import Event
from types import SimpleNamespace
import wave

from fastapi import HTTPException
import pytest

from mymio_heart.revoice_batch import RevoiceBatches, combined_cues
from mymio_heart.revoice_batch_comparison import original_timeline
from mymio_heart.revoice_export import FRAME_BYTES, verify_bundle
from mymio_heart.revoice_extension import captions
from mymio_heart.revoice_media import SAMPLE_RATE, ffmpeg, inspect_source
from mymio_heart.voice_import_source import ffmpeg_tool


def write_wav(path, duration):
    with wave.open(str(path), 'wb') as audio:
        audio.setparams((2, 2, SAMPLE_RATE, 0, 'NONE', ''))
        audio.writeframes(b'\x00' * FRAME_BYTES * round(duration * SAMPLE_RATE))


def test_export_preserves_portrait_resolution_and_fractional_source_cadence(tmp_path):
    if not ffmpeg_tool('ffmpeg', required=False):
        pytest.skip('FFmpeg unavailable')
    service = RevoiceBatches(SimpleNamespace(root=tmp_path))
    excerpts = [{'id': 'a' * 32, 'index': 1, 'start': 12.321, 'end': 12.654},
                {'id': 'b' * 32, 'index': 2, 'start': 12.654, 'end': 13.065}]
    row = {'id': 'c' * 32, 'start': excerpts[0]['start'], 'end': excerpts[-1]['end'], 'excerpts': excerpts}
    work = service.folder(row['id']) / 'work'
    work.mkdir(parents=True)
    inputs = []
    for item in excerpts:
        duration = item['end'] - item['start']
        audio, video, subtitles = (tmp_path / f'{item["index"]}.{ext}' for ext in ('wav', 'mp4', 'srt'))
        write_wav(audio, duration)
        ffmpeg(['-f', 'lavfi', '-i', f'color=black:s=1080x1920:r=60000/1001:d={duration:.6f}',
                '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', video])
        subtitles.write_text('', 'utf-8')
        inputs.append((item, audio, video, subtitles))

    service.join(row, Event(), inputs, work)
    report = verify_bundle(row, Event(), inputs, work, [], None, None)
    assert report['decoded_picture_frames'] == 45
    assert report['picture_frame_rate'] == '60000/1001'
    assert report['audio_samples_per_channel'] == 35712
    picture = inspect_source(work / 'project.mp4')
    assert (picture['width'], picture['height']) == (1080, 1920)
    assert float(Fraction(picture['frame_rate'])) == pytest.approx(60000 / 1001, abs=.02)


def test_export_checks_subtitle_timing_and_repairs_legacy_blank_lines(tmp_path):
    item = {'start': 1, 'end': 3, 'index': 1}
    subtitles = tmp_path / 'excerpt.srt'
    inputs = [(item, None, None, subtitles)]
    subtitles.write_text('1\n00:00:00,400 --> 00:00:01,100\nFirst line\n\nYet another.\n', 'utf-8')
    result = combined_cues(1, inputs)
    assert result == [{'start': .4, 'end': 1.1, 'text': 'First line\nYet another.'}]
    result[0]['text'] = 'Keep this\n\nTogether'
    assert captions(result, 'text').endswith('Keep this\nTogether\n')
    with subtitles.open('a', encoding='utf-8') as stream:
        stream.write('\n2\n00:00:70,000 --> 00:00:71,000\nBad time\n')
    with pytest.raises(ValueError, match='Excerpt 1 subtitles'):
        combined_cues(1, inputs)


def test_comparison_rejects_truncated_source_with_an_intact_wave_header(tmp_path):
    original = tmp_path / 'source.wav'
    write_wav(original, 1)
    with original.open('r+b') as stream:
        stream.truncate(original.stat().st_size - FRAME_BYTES)
    item = {'id': 'a' * 32, 'index': 1, 'start': 0, 'end': 1}
    service = SimpleNamespace(project_or_none=lambda _: {'source': item},
                              service=SimpleNamespace(checkpoint=lambda *_: original))
    with pytest.raises(HTTPException) as error:
        original_timeline(service, {'start': 0, 'end': 1, 'excerpts': [item]})
    assert error.value.status_code == 422
