"""Non-destructive measurements for generated speech and its reference.

Fast checks reuse the media import's signal helpers. Optional detailed checks
reuse its installed CPU models inside the existing isolated import worker.
No check downloads a model, changes audio, or certifies naturalness/emotion.
"""
from __future__ import annotations

from copy import deepcopy
from difflib import SequenceMatcher
import hashlib
import json
import math
from pathlib import Path
import re
import time
import unicodedata


VERSION = 1
MAX_GENERATED_SECONDS = 300
MAX_REFERENCE_SECONDS = 30
MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_FLAGS = 200
MAX_WAVEFORM_POINTS = 1500
FRAME_SECONDS = .02
_CATALOG = json.loads(Path(__file__).with_name('audio_review_issues.json').read_text('utf-8'))
_ISSUES = {item['id']: item for group in _CATALOG['groups'] for item in group['issues']}


class AudioReviewCancelled(InterruptedError):
    pass


def issue_catalog():
    """Reading issue choices never imports an audio or model runtime."""
    return deepcopy(_CATALOG)


def _check(cancelled):
    check = getattr(cancelled, 'is_set', None)
    if cancelled is not None and (check() if callable(check) else cancelled()):
        raise AudioReviewCancelled('Audio analysis stopped. Your recordings and notes are kept.')


def _db(value):
    return round(max(-120., 20 * math.log10(max(float(value), 1e-6))), 3)


def _flag(issue, start, end, message, evidence, *, source='signal', confidence='measured', target='generated'):
    assert issue in _ISSUES
    start, end = round(max(0., float(start)), 4), round(max(0., float(end)), 4)
    identifier = hashlib.sha256(f'{target}:{issue}:{start}:{end}'.encode()).hexdigest()[:20]
    return {'id': identifier, 'issue_id': issue, 'start': start, 'end': max(start, end),
            'message': message, 'evidence': evidence, 'source': source,
            'severity': 'review', 'confidence': confidence, 'target': target,
            'requires_listening': True}


def _runs(mask, starts, ends, *, minimum=0.):
    result, beginning = [], None
    for index, on in enumerate([*map(bool, mask), False]):
        if on and beginning is None:
            beginning = index
        elif not on and beginning is not None:
            left, right = float(starts[beginning]), float(ends[index - 1])
            if right - left >= minimum - 1e-8:
                result.append((left, right, beginning, index))
            beginning = None
    return result


def _read_signal(path, *, limit, target, progress, cancelled):
    import numpy as np
    import soundfile as sf
    from .voice_import_analysis import _local_phase_loss, _stereo_choice

    path = Path(path)
    if not path.is_file() or not 44 <= path.stat().st_size <= MAX_FILE_BYTES:
        raise ValueError('Choose a complete WAV recording up to 64 MB.')
    rows, stereo, frames_read = [], [], 0
    channel_choices = {}
    square_sum = sample_sum = 0.
    clipped, peak = 0, 0.
    with sf.SoundFile(path) as source:
        rate, channels, total_frames = source.samplerate, source.channels, len(source)
        if (source.format not in ('WAV', 'WAVEX', 'RF64') or not 8000 <= rate <= 192000
                or channels not in (1, 2) or not .3 <= total_frames / rate <= limit):
            raise ValueError(f'Choose finite mono/stereo WAV audio between 0.3 and {limit} seconds.')
        width = max(1, round(rate * FRAME_SECONDS))
        bin_count = min(MAX_WAVEFORM_POINTS, math.ceil(total_frames / width))
        # The player spaces peaks uniformly in time. Unequal groups of 20 ms
        # frames would shift peaks by seconds in recordings longer than 30 s.
        edges = (np.arange(bin_count + 1, dtype=np.int64) * total_frames + bin_count - 1) // bin_count
        waveform = np.zeros(bin_count, dtype=np.float32)
        while len(data := source.read(width * 50, dtype='float32', always_2d=True)):
            _check(cancelled)
            if not np.isfinite(data).all():
                raise ValueError('This WAV contains invalid audio samples. Export a new WAV and try again.')
            source_abs = np.abs(data)
            powers = np.einsum('ij,ij->j', data, data, dtype=np.float64)
            near_limit = np.count_nonzero(source_abs >= .999, axis=0)
            square_sum += float(powers.sum())
            sample_sum += float(np.sum(data, dtype=np.float64))
            clipped += int(near_limit.sum())
            peak = max(peak, float(source_abs.max()))
            if channels == 2:
                levels = np.sqrt(powers / len(data))
                probe = data[::4]
                corr = float(np.corrcoef(probe.T)[0, 1]) if min(probe.std(axis=0)) > 1e-7 else 0.
                # A phase reversal can start well after the introduction.
                local_loss = _local_phase_loss(data, rate)
                channel = _stereo_choice([{'rms_dbfs': _db(level), 'clipped_fraction': count / len(data)}
                                          for level, count in zip(levels, near_limit)], corr, local_loss)
                stereo.append({'start': frames_read / rate, 'end': (frames_read + len(data)) / rate,
                    'correlation': corr, 'phase_loss': local_loss,
                    'left_rms': float(levels[0]), 'right_rms': float(levels[1])})
            else:
                channel = {'method': 'mono', 'channel': 0}
            channel_choices.setdefault((channel['method'], channel['channel']), channel)
            mono = data[:, channel['channel']] if channel['channel'] is not None else data.mean(axis=1)
            amplitude = np.abs(mono) if channels == 2 else source_abs[:, 0]
            offsets = np.arange(0, len(mono), width)
            lengths = np.minimum(width, len(mono) - offsets)
            frame_rms = np.sqrt(np.add.reduceat(np.square(mono, dtype=np.float64), offsets) / lengths)
            padded = np.pad(amplitude, (0, -len(mono) % width)) if len(mono) % width else amplitude
            peak_indices = offsets + padded.reshape(-1, width).argmax(axis=1)
            frame_peaks = amplitude[peak_indices]
            source_peaks = np.maximum.reduceat(source_abs.max(axis=1), offsets) if channels == 2 else frame_peaks
            for index, offset in enumerate(offsets.tolist()):
                rows.append({'start': (frames_read + offset) / rate,
                    'end': (frames_read + offset + int(lengths[index])) / rate,
                    'rms': float(frame_rms[index]), 'peak': float(frame_peaks[index]),
                    'source_peak': float(source_peaks[index]),
                    'peak_time': (frames_read + int(peak_indices[index])) / rate})
            lo, hi = np.searchsorted(edges, [frames_read, frames_read + len(data) - 1], side='right') - 1
            bin_offsets = np.r_[0, edges[lo + 1:hi + 1] - frames_read]
            waveform[lo:hi + 1] = np.maximum(waveform[lo:hi + 1], np.maximum.reduceat(amplitude, bin_offsets))
            frames_read += len(data)
            if len(rows) % 250 == 0:
                progress('review_signal', {'completed': frames_read, 'total': total_frames})
        if frames_read != total_frames:
            raise ValueError('This WAV is incomplete. Finish copying or exporting it, then try again.')
    samples = frames_read * channels
    duration = frames_read / rate
    rms, dc = math.sqrt(square_sum / samples), sample_sum / samples
    channel = next(iter(channel_choices.values())) if len(channel_choices) == 1 else {
        'method': 'adaptive', 'channel': None,
        'warning': 'Analysis used one channel where the stereo mix would cancel speech.'}
    signal = {'duration': duration, 'sample_rate': rate, 'channels': channels,
        'rms_dbfs': _db(rms), 'sample_peak': round(peak, 7), 'sample_peak_dbfs': _db(peak),
        'near_full_scale_samples': clipped, 'clipped_fraction': round(clipped / samples, 8),
        'dc_offset': round(dc, 7), 'analysis_channel': channel,
        'true_peak_computed': False, 'measurement_resolution_seconds': width / rate}
    starts, ends = [row['start'] for row in rows], [row['end'] for row in rows]
    quiet = [row['rms'] < 10 ** (-55 / 20) for row in rows]
    gaps = _runs(quiet, starts, ends, minimum=.4)
    signal['low_level_intervals'] = [{'start': round(left, 4), 'end': round(right, 4)} for left, right, *_ in gaps]
    flags = []
    if rms < .004:
        flags.append(_flag('quiet_audio', 0, duration,
            'The measured level is very quiet. A deliberate whisper can also produce this result.',
            {'rms_dbfs': signal['rms_dbfs'], 'threshold_dbfs': _db(.004)}, target=target))
    if abs(dc) > .025:
        flags.append(_flag('dc_offset', 0, duration, 'A substantial waveform offset was measured.',
                           {'dc_offset': signal['dc_offset']}, target=target))
    if clipped >= 3:
        for left, right, begin, finish in _runs([row['source_peak'] >= .999 for row in rows], starts, ends):
            flags.append(_flag('clipping', left, right,
                'Samples reach the digital limit around here. Listen for distortion; a peak alone does not prove audible clipping.',
                {'sample_peak': max(row['source_peak'] for row in rows[begin:finish]),
                 'near_full_scale_samples_in_file': clipped}, target=target))
    if not all(quiet):
        for left, right, *_ in gaps:
            if left <= FRAME_SECONDS:
                issue, message = 'leading_silence', 'Low-level audio continues before the first stronger sound. Check whether this start is intentional.'
            elif right >= duration - FRAME_SECONDS:
                issue, message = 'trailing_silence', 'Low-level audio continues after the last stronger sound. Check the intended ending.'
            elif right - left >= .65:
                issue, message = 'gap_long', 'A low-level gap interrupts stronger audio. Listen before treating it as an unwanted speech pause.'
            else:
                continue
            flags.append(_flag(issue, left, right, message,
                {'duration_seconds': round(right - left, 4), 'threshold_dbfs': -55.,
                 'speech_aware': False}, target=target))
    for index, row in enumerate(rows):
        if row['peak'] < .25 or row['peak'] / max(row['rms'], 1e-8) < 10:
            continue
        neighbors = rows[max(0, index - 1):index] + rows[index + 1:index + 2]
        if neighbors and max(other['peak'] for other in neighbors) < row['peak'] * .3:
            flags.append(_flag('clicks_pops', max(0., row['peak_time'] - .01), min(duration, row['peak_time'] + .01),
                'An isolated sharp transient was measured. It may be a click, a plosive or another intentional sound.',
                {'crest_ratio': round(row['peak'] / max(row['rms'], 1e-8), 3), 'sample_peak': row['peak']},
                confidence='possible', target=target))
    # Sustained phrase changes, rather than individual consonant troughs.
    levels = []
    for begin in range(0, len(rows), 10):
        block = rows[begin:begin + 10]
        level = math.sqrt(sum(row['rms'] ** 2 * (row['end'] - row['start']) for row in block)
                          / sum(row['end'] - row['start'] for row in block))
        levels.append({'start': round(block[0]['start'], 4), 'end': round(block[-1]['end'], 4),
                       'rms_dbfs': _db(level), 'peak_dbfs': _db(max(row['peak'] for row in block))})
    active_levels = [row['rms_dbfs'] for row in levels if row['rms_dbfs'] > -45]
    signal['active_median_dbfs'] = round(float(np.median(active_levels)), 3) if active_levels else None
    if active_levels:
        typical = float(np.median(active_levels))
        for issue, mask in (
            ('loudness_drop', [row['rms_dbfs'] > -50 and row['rms_dbfs'] <= typical - 12 for row in levels]),
            ('loudness_jump', [row['rms_dbfs'] >= typical + 12 for row in levels])):
            for left, right, begin, finish in _runs(mask, [row['start'] for row in levels], [row['end'] for row in levels], minimum=.4):
                flags.append(_flag(issue, left, right,
                    'This sustained passage has a different level from the typical active audio. Natural dynamics or intentional delivery may explain it.',
                    {'passage_rms_dbfs': round(float(np.median([row['rms_dbfs'] for row in levels[begin:finish]])), 3),
                     'active_median_dbfs': typical, 'minimum_contrast_db': 12}, confidence='possible', target=target))
    if stereo:
        phase = [(row['correlation'] < -.6 or row['phase_loss'])
                 and min(row['left_rms'], row['right_rms']) > .003 for row in stereo]
        imbalance = [abs(_db(row['left_rms']) - _db(row['right_rms'])) >= 18
                     and max(row['left_rms'], row['right_rms']) > .003 for row in stereo]
        for issue, mask, message in (
            ('stereo_phase', phase, 'Stereo channels oppose one another. Mixing them to mono may cancel speech.'),
            ('stereo_imbalance', imbalance, 'The stereo channels have substantially different levels. Check whether this is intended.')):
            for left, right, *_ in _runs(mask, [row['start'] for row in stereo], [row['end'] for row in stereo], minimum=.3):
                flags.append(_flag(issue, left, right, message, {'analysis_window_seconds': 1.}, target=target))
    peaks = [round(min(1., float(value)), 5) for value in waveform]
    return signal, flags, {'duration': duration, 'peaks': peaks,
                          'resolution_seconds': duration / max(1, len(peaks))}, levels


def _tokens(text):
    return re.findall(r"\w+(?:['’]\w+)*", unicodedata.normalize('NFKC', text).casefold())


def _recognition_flags(receipt, expected_text, start, end, language, *, fish=False):
    flags, comparison = [], {'status': 'skipped', 'message': 'Provide the exact spoken text to compare words.'}
    if language and receipt.get('detected_language') not in (None, language) and receipt.get('language_confidence', 0) >= .75:
        flags.append(_flag('wrong_language', start, end,
            'Independent language recognition differs from the selected language. Names and short passages can confuse it.',
            {'requested_language': language, 'detected_language': receipt['detected_language'],
             'model_score': receipt.get('language_confidence'), 'calibrated_probability': False}, source='model', confidence='possible'))
    if not expected_text:
        return flags, comparison
    from .voice_import_quality import transcript_errors, without_reaction_tags
    from .native_controls import control_strings
    expected_text = without_reaction_tags(expected_text, fish=fish)
    if control_strings(expected_text):
        return flags, {'status': 'skipped', 'message': 'Pronunciation controls need a plain-text transcript before comparing spoken words.'}
    expected = _tokens(expected_text)
    recognized, timings = [], []
    for word in receipt.get('words', []):
        parts = _tokens(without_reaction_tags(str(word.get('word', '')), fish=fish))
        recognized.extend(parts)
        timings.extend([(float(word['start']), float(word['end']))] * len(parts))
    if not expected or len(expected) > 1000 or len(recognized) > 2000:
        return flags, {'status': 'skipped', 'message': 'Compare a shorter exact spoken-text excerpt.'}
    transcript = without_reaction_tags(receipt.get('text', ''), fish=fish)
    if not recognized and not _tokens(transcript):
        return flags, {'status': 'skipped',
                       'message': 'The recognizer returned no words for this interval. Listen to confirm what was spoken.'}
    comparison = {'status': 'complete', **transcript_errors(' '.join(expected), transcript)}
    if not recognized:
        return flags, {**comparison, 'status': 'partial',
            'message': 'Recognized text has no word timestamps. The overall transcript can be compared, but differences cannot be placed on the waveform.'}
    for operation, first, last, left, right in SequenceMatcher(a=expected, b=recognized, autojunk=False).get_opcodes():
        if operation == 'equal':
            continue
        before = timings[left - 1][1] if left else start
        after = timings[left][0] if left < len(timings) else end
        if operation == 'delete':
            issue, message = 'missing_words', 'The recognizer did not recover these requested words. Listen to confirm an omission.'
            lo, hi = max(start, before), min(end, max(before + .05, after))
        elif operation == 'insert':
            inserted = recognized[left:right]
            adjacent = (expected[max(0, first - len(inserted)):first], expected[first:first + len(inserted)])
            if inserted and inserted in adjacent:
                issue, message = 'repeated_words', 'The recognizer reports a repeated neighboring word or phrase here. Listen to confirm whether it was repeated.'
            else:
                issue, message = 'added_words', 'The recognizer reports extra words here. A vocal reaction or recognition error may explain them.'
            lo, hi = timings[left][0], timings[right - 1][1]
        else:
            issue, message = 'mispronunciation', 'Recognized words differ from the script here. Recognition and spelling errors can also cause this flag.'
            lo = timings[left][0] if left < len(timings) else before
            hi = timings[right - 1][1] if right and right <= len(timings) else after
        flags.append(_flag(issue, max(start, lo), min(end, max(lo + .02, hi)), message,
            {'expected_words': expected[first:last], 'recognized_words': recognized[left:right],
             'automatic_transcript_only': True}, source='model', confidence='possible'))
    return flags, comparison


def _detailed(root, path, reference_path, expected_text, language, duration, options, progress, cancelled):
    import soundfile as sf
    from .language_codes import whisper_language_id
    from .voice_import_analysis import AcousticModels, mono_audio, resample, _event_regions, union
    from .voice_import_models import DEFAULT_OPTIONS, model_ready

    start = float(options.get('analysis_start', 0))
    end = float(options.get('analysis_end', min(duration, start + 90)))
    if not math.isfinite(start) or not math.isfinite(end) or not 0 <= start < end <= duration + 1e-4 or end - start > 90.001:
        raise ValueError('Choose an analysis range within the recording and no longer than 90 seconds.')
    from .audio_hardware import worker_threads
    settings = {**DEFAULT_OPTIONS, 'asr_model': 'base', 'cpu_threads': worker_threads(options.get('cpu_threads'))}
    speech_language = whisper_language_id(language)
    tools, flags, reference_flags, detail = [], [], [], {'analysed_range': {'start': start, 'end': end}}
    models = AcousticModels(root, settings, progress, cancelled=lambda: _is_cancelled(cancelled))
    audio = None
    scope = {'start': round(start, 4), 'end': round(end, 4)}

    def load_excerpt():
        with sf.SoundFile(path) as source:
            rate = source.samplerate
            first = round(start * rate)
            source.seek(first)
            data = source.read(round(end * rate) - first, dtype='float32', always_2d=True)
        mono, _ = mono_audio(data, rate)
        return resample(mono, rate, 16000)

    def tool(identifier, label, function):
        nonlocal audio
        _check(cancelled)
        if not model_ready(root, identifier, verify_hash=True):
            tools.append({'id': identifier, 'label': label, 'status': 'unavailable',
                'message': 'The existing local import model is not installed or verified. Basic signal checks still work.', 'analysed_range': scope})
            return None
        try:
            began = time.perf_counter()
            progress('review_' + identifier, {'progress': None})
            if audio is None:
                audio = load_excerpt()
            result = function(audio)
            _check(cancelled)
            tools.append({'id': identifier, 'label': label, 'status': 'complete',
                          'message': 'Measured with the existing installed CPU import tool.', 'analysed_range': scope,
                          'device': 'cpu', 'cpu_threads': settings['cpu_threads'],
                          'seconds': round(time.perf_counter() - began, 4)})
            return result
        except Exception:
            _check(cancelled)
            tools.append({'id': identifier, 'label': label, 'status': 'failed',
                'message': 'This optional check could not finish. Basic measurements and your listening notes are kept.', 'analysed_range': scope,
                'seconds': round(time.perf_counter() - began, 4)})
            return None

    speech = tool('silero-vad', 'Speech and pause detection', models.speech)
    if speech is not None:
        # Speaker clustering accepts the same measured intervals. Reusing them
        # avoids running VAD a second time within this review job.
        models._speech_intervals = speech['intervals']
        intervals = [[round(left + start, 4), round(right + start, 4)] for left, right in speech['intervals']]
        detail['speech'] = {'intervals': intervals, 'resolution_seconds': speech['resolution_seconds'],
                            'qualification': 'VAD estimates speech activity; breaths or quiet consonants can be misclassified.'}
        for previous, following in zip(intervals, intervals[1:]):
            if following[0] - previous[1] >= .8:
                flags.append(_flag('gap_long', previous[1], following[0],
                    'The speech detector found a pause. Confirm whether punctuation or a deliberate breath explains it.',
                    {'duration_seconds': following[0] - previous[1], 'speech_aware': True}, source='model', confidence='possible'))
    events = tool('yamnet', 'Background sound and music detection', models.events)
    if events is not None:
        regions = _event_regions(events, settings, end - start)
        detail['sound_events'] = [{**row, 'start': round(start + row['start'], 4), 'end': round(start + row['end'], 4)} for row in regions[:300]]
        for kind in ('music', 'effects', 'crowd'):
            selected = [row for row in regions if row['kind'] == kind]
            for left, right in union([(row['start'], row['end']) for row in selected], gap=.2):
                evidence = [row for row in selected if row['start'] < right and row['end'] > left]
                labels = list(dict.fromkeys(label['name'] for row in evidence for label in row.get('labels', [])))[:8]
                noisy = any(any(term in label.casefold() for term in ('noise', 'static', 'rain')) for label in labels)
                issue = 'background_music' if kind == 'music' else 'crowd_voice' if kind == 'crowd' else 'background_noise' if noisy else 'background_effect'
                flags.append(_flag(issue, start + left, start + right,
                    'The sound-event model suggests background sound here. Its scores are not calibrated probabilities; listen to identify the source.',
                    {'labels': labels, 'model_score': max(row['score'] for row in evidence),
                     'resolution_seconds': .96, 'calibrated_probability': False}, source='model', confidence='possible'))
        if reference_path:
            try:
                with sf.SoundFile(reference_path) as source:
                    reference_rate = source.samplerate
                    reference, _ = mono_audio(source.read(dtype='float32', always_2d=True), reference_rate)
                reference_audio = resample(reference, reference_rate, 16000)
                ref_events = _event_regions(models.events(reference_audio), settings, len(reference_audio) / 16000)
                detail['reference_sound_events'] = ref_events[:100]
                for row in ref_events:
                    if row['kind'] not in ('music', 'effects', 'crowd'):
                        continue
                    issue = {'music': 'background_music', 'effects': 'background_noise', 'crowd': 'crowd_voice'}[row['kind']]
                    reference_flags.append(_flag(issue, row['start'], row['end'],
                        'The reference contains possible background sound. This does not prove that generation copied it.',
                        {'model_score': row['score'], 'labels': row.get('labels', []), 'calibrated_probability': False},
                        source='model', confidence='possible', target='reference'))
            except Exception:
                _check(cancelled)
                detail['reference_sound_status'] = 'unavailable'
    recognition = tool('whisper-base', 'Transcript and language comparison', lambda excerpt: models.transcribe(excerpt, speech_language))
    if recognition is not None:
        recognition = {**recognition, 'words': [{**word, 'start': round(start + word['start'], 4), 'end': round(start + word['end'], 4)} for word in recognition.get('words', [])]}
        covers_file = start <= .001 and end >= duration - .001
        scoped_text = expected_text if covers_file or options.get('text_scope') == 'excerpt' else None
        from .fish_assets import CHECKPOINT_ID
        additions, comparison = _recognition_flags(recognition, scoped_text, start, end, speech_language,
                                                   fish=options.get('checkpoint_id') == CHECKPOINT_ID)
        if expected_text and not covers_file and options.get('text_scope') != 'excerpt':
            comparison = {'status': 'skipped', 'message': 'This range does not cover the full file. Supply its exact excerpt text before comparing missing or repeated words.'}
        detail['recognition'], detail['transcript_comparison'] = recognition, comparison
        flags.extend(additions)
    speakers = tool('sherpa-diarization', 'Speaker consistency and overlap evidence', models.speakers)
    if speakers is not None:
        detail['speaker_evidence'] = {'speaker_count': len(speakers.get('speakers', [])),
            'turns': [{**row, 'start': round(start + row['start'], 4), 'end': round(start + row['end'], 4)} for row in speakers.get('turns', [])],
            'qualification': 'Acoustic clusters are not speaker identity probabilities; expressive performances can split one voice into several groups.'}
        for row in speakers.get('overlaps', []):
            flags.append(_flag('overlap_speakers', start + row['start'], start + row['end'],
                'The existing speaker tool suggests overlapping voices. Voice effects can also trigger this; listen before accepting it.',
                {'calibrated_probability': False}, source='model', confidence='possible'))
        if len(speakers.get('speakers', [])) > 1:
            primary = speakers['speakers'][0]['id']
            for row in speakers.get('turns', []):
                if row.get('speaker_id') not in (None, primary):
                    flags.append(_flag('identity_drift', start + row['start'], start + row['end'],
                        'This passage was grouped differently by speaker embeddings. An expressive change can also explain it.',
                        {'anonymous_cluster': row['speaker_id'], 'identity_verified': False}, source='model', confidence='possible'))
    return detail, flags, reference_flags, tools


def _is_cancelled(cancelled):
    check = getattr(cancelled, 'is_set', None)
    return bool(cancelled is not None and (check() if callable(check) else cancelled()))


def _signal_report(generated_path, reference_path, progress, cancelled):
    started = time.perf_counter()
    progress('review_signal', {'progress': None})
    signal, flags, waveform, levels = _read_signal(generated_path, limit=MAX_GENERATED_SECONDS,
        target='generated', progress=progress, cancelled=cancelled)
    reference, reference_flags = None, []
    if reference_path:
        reference, reference_flags, _, _ = _read_signal(reference_path, limit=MAX_REFERENCE_SECONDS,
            target='reference', progress=progress, cancelled=cancelled)
        generated_level, reference_level = signal.get('active_median_dbfs'), reference.get('active_median_dbfs')
        if generated_level is not None and reference_level is not None and abs(generated_level - reference_level) >= 12:
            flags.append(_flag('level_mismatch', 0, signal['duration'],
                'The generated voice and reference have substantially different active levels. Intentional delivery can also explain this.',
                {'generated_active_median_dbfs': generated_level, 'reference_active_median_dbfs': reference_level,
                 'difference_db': round(generated_level - reference_level, 3)}, confidence='possible'))
    tools = [{'id': 'signal', 'label': 'Waveform, level, gaps and transient checks', 'status': 'complete',
              'message': 'Measured original WAV samples without editing, gain changes or a model download.',
              'analysed_range': {'start': 0, 'end': signal['duration']}}]
    flags.sort(key=lambda row: (row['start'], row['end'], row['issue_id']))
    reference_flags.sort(key=lambda row: (row['start'], row['end'], row['issue_id']))
    total = len(flags)
    report = {'version': VERSION, 'duration': signal['duration'], 'sample_rate': signal['sample_rate'],
        'waveform': waveform, 'signal': signal, 'levels': levels, 'reference': reference,
        'flags': flags[:MAX_FLAGS], 'reference_flags': reference_flags[:MAX_FLAGS], 'flag_count': total,
        'flags_truncated': total > MAX_FLAGS, 'tools': tools, 'detailed': None,
        'seconds': round(time.perf_counter() - started, 4), 'downloads': 0, 'audio_modified': False,
        'requires_listening': True, 'emotion_verified': False, 'identity_verified': False,
        'qualification': 'Flags are measurements or possible model evidence, not confirmed defects. Tone, emotion, expression, likeness and reaction naturalness require listening. No score certifies a voice.'}
    # Merging VAD may move an original pause in time. Preserve every such
    # pause and the earliest MAX_FLAGS other cues so the public chronology
    # and total remain exact even when the signal display was already full.
    if total > MAX_FLAGS:
        remaining = sum(row['issue_id'] == 'gap_long' for row in report['flags'])
        reserve = []
        for row in flags[MAX_FLAGS:]:
            if row['issue_id'] == 'gap_long':
                reserve.append(row)
            elif remaining:
                reserve.append(row)
                remaining -= 1
        if reserve:
            report['signal_merge_reserve'] = reserve
    return report


def analyse_audio(root, generated_path, reference_path=None, expected_text=None, language=None,
                  *, options=None, progress=lambda *args: None, cancelled=None, quick_report=None):
    """Measure original WAVs and optionally inspect up to 90 seconds with local models.

    The isolated worker may continue its caller's signal-only report for the
    same verified WAVs. Older worker requests can still run both phases here.
    """
    options = dict(options or {})
    if expected_text is not None and (not isinstance(expected_text, str) or len(expected_text) > 5000 or '\0' in expected_text):
        raise ValueError('Keep the exact spoken text within 5,000 characters.')
    if language is not None and (not isinstance(language, str) or not re.fullmatch(r'[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?', language)):
        raise ValueError('Choose a valid speech language code.')
    _check(cancelled)
    if (isinstance(quick_report, dict) and quick_report.get('version') == VERSION
            and quick_report.get('detailed') is None
            and isinstance(quick_report.get('signal'), dict) and bool(reference_path) == bool(quick_report.get('reference'))
            and all(key in quick_report for key in ('duration', 'waveform', 'levels', 'flags', 'reference_flags', 'flag_count', 'tools', 'seconds'))):
        report = dict(quick_report)
    else:
        report = _signal_report(generated_path, reference_path, progress, cancelled)
    tools = [tool for tool in report['tools'] if tool['id'] == 'signal']
    report['tools'] = tools
    if options.get('detailed'):
        started = time.perf_counter()
        flags = [*report['flags'], *report.pop('signal_merge_reserve', [])]
        omitted = report['flag_count'] - len(flags)
        detailed, additions, ref_additions, extra_tools = _detailed(root, generated_path, reference_path,
            expected_text, language, report['duration'], options, progress, cancelled)
        # A low-level interval and a VAD pause commonly describe the same gap.
        # Keep both measurements on one listening cue, including their own bounds.
        signal_pauses = [row for row in flags if row['issue_id'] == 'gap_long']
        for pause in (row for row in additions if row['issue_id'] == 'gap_long'):
            for measured in signal_pauses:
                shared = min(pause['end'], measured['end']) - max(pause['start'], measured['start'])
                span = max(pause['end'], measured['end']) - min(pause['start'], measured['start'])
                if shared >= .65 * span:
                    pause['evidence']['low_level_interval'] = {'start': measured['start'], 'end': measured['end'],
                                                               'threshold_dbfs': measured['evidence']['threshold_dbfs']}
                    flags.remove(measured)
                    signal_pauses.remove(measured)
                    break
        flags.extend(additions)
        reference_flags = list(report['reference_flags'])
        reference_flags.extend(ref_additions)
        tools.extend(extra_tools)
        flags.sort(key=lambda row: (row['start'], row['end'], row['issue_id']))
        reference_flags.sort(key=lambda row: (row['start'], row['end'], row['issue_id']))
        total = len(flags) + omitted
        report.update(flags=flags[:MAX_FLAGS], reference_flags=reference_flags[:MAX_FLAGS], flag_count=total,
                      flags_truncated=total > MAX_FLAGS, detailed=detailed,
                      seconds=round(report['seconds'] + time.perf_counter() - started, 4))
    else:
        tools.append({'id': 'detailed', 'label': 'Existing media-import AI checks', 'status': 'skipped',
            'message': 'Detailed speech, background-sound and transcript checks were not requested. No missing model is downloaded automatically.'})
    _check(cancelled)
    progress('review_complete', {'progress': 100})
    return report
