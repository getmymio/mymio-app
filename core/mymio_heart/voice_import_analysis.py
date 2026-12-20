"""Measured local audio analysis and non-destructive candidate selection.

Acoustic adapters live behind a small interface so interval/quality/timestamp
policies can be regression-tested without pretending synthetic signals prove a
model's accuracy. No LLM creates timestamps or rewrites reference transcripts.
"""
from __future__ import annotations

from collections import defaultdict
import csv
from difflib import SequenceMatcher
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import time

from .language_codes import whisper_language_id
from .voice_import_models import (DEFAULT_OPTIONS, MODELS, VOCAL_REFERENCE_MAX_SECONDS, VOCAL_REFERENCE_MIN_SECONDS,
                                  asset_paths, import_language, model_directory, model_ready, required_models)
from .voice_import_quality import (candidate_evidence, check_repeated_recordings, extraction_summary, reference_preference,
                                   speaker_support, strong_language_disagreement, transcript_errors, unfinished_range_end, word_boundary)
from .voice_import_delivery import EVENT_CLASSES, SCENE_ONLY_CLASSES, measure_delivery, source_delivery_scenes, spatial_residual
from .voice_import_speaker_purity import (recovery_word_groups, segmentation_frames,
                                         sequential_boundaries, split_at_local_boundaries)
from .voice_import_files import atomic_json

RATE = 16000
YAMNET_HOP = 7680
# The final 25 ms STFT window starts at 950 ms.
YAMNET_FRAME = 15600


def _yamnet_indexes(labels):
    # The pinned AudioSet class map lists the Music branch and its musical
    # instrument subtree consecutively. Keep purely vocal styles separate.
    music = range(labels.index('Music'), labels.index('Scary music') + 1)
    instruments = range(labels.index('Musical instrument'), labels.index('Scratching (performance technique)') + 1)
    effects = ('explosion', 'gunshot', 'siren', 'alarm', 'engine', 'vehicle', 'applause', 'bell',
               'door', 'telephone', 'sound effect', 'bang', 'crash', 'static', 'white noise',
               'wind noise', 'rain', 'train', 'dog', 'bark', 'traffic', 'screech', 'beep', 'bleep')
    effect_words = re.compile(r'\b(?:' + '|'.join(re.escape(term) for term in effects) + r')s?\b')
    distinct_noise = {'Mains hum', 'Pink noise', 'Mechanical fan', 'Air conditioning', 'Doorbell', 'Fireworks',
                      'Computer keyboard', 'Typing', 'Whoosh, swoosh, swish', 'Thump, thud'}
    return {
        'music': [index for index in music if labels[index] not in ('A capella', 'Beatboxing')],
        'instruments': list(instruments),
        'effects': [i for i, label in enumerate(labels) if label in distinct_noise or effect_words.search(label.casefold())],
        'crowd': [i for i, label in enumerate(labels) if label in EVENT_CLASSES['group']],
        'voice_effects': [i for i, label in enumerate(labels) if label in ('Speech synthesizer', 'Distortion', 'Echo', 'Chorus effect')],
        'vocal_performance': [i for i, label in enumerate(labels)
                              if 'singing' in label.casefold() and label != 'Singing bowl'
                              or label in ('Chant', 'Mantra', 'Rapping', 'Humming', 'Yodeling', 'A capella', 'Beatboxing')],
        'speech': [i for i, label in enumerate(labels) if 'speech' in label.casefold() or label in ('Conversation', 'Narration, monologue')],
        **{'delivery_' + kind: [i for i, label in enumerate(labels) if label in names]
           for kind, names in {**EVENT_CLASSES, **SCENE_ONLY_CLASSES}.items()},
    }
DECODER_POLICY = 'speech-aware-language-v3'


def transcript_loop(text, seconds, words):
    """Detect sustained decoder loops with implausible acoustic timing.

    Repeated words alone are valid speech. Require a long repetition plus
    extreme word density or many collapsed timestamps before retrying.
    """
    tokens = re.findall(r'\w+', text.casefold())
    if len(tokens) < 12:
        return False
    repeating = False
    for size in range(1, 7):
        minimum = 8 if size == 1 else 4
        for start in range(len(tokens) - size * minimum + 1):
            unit = tokens[start:start + size]
            if all(tokens[start + index * size:start + (index + 1) * size] == unit for index in range(1, minimum)):
                repeating = True
                break
        if repeating:
            break
    collapsed = sum(float(word.end) - float(word.start) < .02 for word in words)
    return repeating and (len(tokens) / max(seconds, .1) > 8 or collapsed >= max(4, len(words) / 3))


def union(intervals, *, gap=0):
    result = []
    for start, end in sorted((float(a), float(b)) for a, b in intervals if b > a):
        if result and start <= result[-1][1] + gap:
            result[-1][1] = max(result[-1][1], end)
        else:
            result.append([start, end])
    return result


def _language_windows(duration, speech, words, *, balanced):
    """Bound language checks to two windows with independent speech support."""
    minimum = 4. if balanced else 6.
    if not minimum <= duration <= 30.:
        return []
    activity = speech if speech is not None else [(word['start'], word['end']) for word in words]
    voiced = union(activity)
    if not voiced:
        return []
    # Prefer a pause near the middle of the speech, then a measured word
    # boundary. Partitioning the raw file at its midpoint can cut a word or
    # ask Whisper to identify the language of a long silent introduction.
    first, last = voiced[0][0], voiced[-1][1]
    middle = (first + last) / 2
    pauses = [(left[1] + right[0]) / 2 for left, right in zip(voiced, voiced[1:])
              if right[0] - left[1] >= .2 and abs((left[1] + right[0]) / 2 - middle) <= .24 * (last - first)]
    boundaries = [(left['end'] + right['start']) / 2 for left, right in zip(words, words[1:])
                  if right['start'] >= left['end']]
    cut = min(pauses or boundaries or [middle], key=lambda value: abs(value - middle))
    windows = []
    for start, end in ((first, cut), (cut, last)):
        present = [(max(start, left), min(end, right)) for left, right in voiced if left < end and right > start]
        if sum(right - left for left, right in present) < 1.45:
            return []
        windows.append((round(max(start, present[0][0] - .08) * RATE),
                        round(min(end, present[-1][1] + .08, duration) * RATE)))
    return windows


def _credible_language(confidence, distributions, *, minimum=.8, lead=.2):
    """Use the runner-up as an uncertainty check, never as calibrated odds."""
    runner_up = max((score for _, score in distributions[1:]), default=0.)
    return confidence >= minimum and confidence - runner_up >= lead


def _recognized_language_conflict(requested, sample):
    detected, confidence = sample.get('detected_language'), float(sample.get('language_confidence') or 0)
    if not requested or not detected or whisper_language_id(detected) == whisper_language_id(requested):
        return False
    if strong_language_disagreement(requested, detected, confidence):
        return True
    alternatives = [row['probability'] for row in sample.get('language_probabilities', [])
                    if row.get('language') != detected and isinstance(row.get('probability'), (int, float))]
    return bool(alternatives and confidence >= .75 and confidence - max(alternatives) >= .2)


def subtract(start, end, blocked):
    result, cursor = [], start
    for left, right in union(blocked):
        if right <= cursor or left >= end:
            continue
        if left > cursor:
            result.append([cursor, min(end, left)])
        cursor = max(cursor, right)
        if cursor >= end:
            break
    if cursor < end:
        result.append([cursor, end])
    return result


def intersects(start, end, intervals):
    return any(row['start'] < end - 1e-7 and row['end'] > start + 1e-7 for row in intervals)


def threshold_intervals(scores, frame_seconds, threshold, duration, *, min_on=.1, min_off=.2, padding=0):
    """Convert measured frame decisions, preserving their known resolution."""
    raw, start = [], None
    for index, score in enumerate([*scores, -1]):
        if score >= threshold and start is None:
            start = index * frame_seconds
        elif score < threshold and start is not None:
            end = min(duration, index * frame_seconds)
            if end - start >= min_on:
                raw.append([max(0., start - padding), min(duration, end + padding)])
            start = None
    return union(raw, gap=min_off)


def silero_intervals(scores, duration):
    # Silero supplies 32 ms frames. A lower exit threshold keeps quiet
    # syllables and a sustained quiet run marks the start of an actual pause.
    seconds = 512 / RATE
    active, below, regions = None, None, []
    for index, score in enumerate(scores):
        point = index * seconds
        if score >= .5:
            if active is None:
                active = point
            below = None
        elif score < .35 and active is not None:
            if below is None:
                below = point
            if (index + 1) * seconds - below >= .20:
                if below - active >= .16:
                    regions.append((active, below))
                active, below = None, None
    if active is not None and duration - active >= .16:
        regions.append((active, duration))
    return union((max(0., start - .06), min(duration, end + .06)) for start, end in regions)


def quality(samples):
    import numpy as np
    samples = np.asarray(samples, dtype=np.float32)
    if not samples.size:
        return {'rms_dbfs': -120., 'peak': 0., 'clipped_fraction': 0., 'dc_offset': 0., 'warnings': ['No audio samples.']}
    rms = float(np.sqrt(np.mean(samples.astype(np.float64) ** 2)))
    peak, clipped, dc = float(np.max(np.abs(samples))), float(np.mean(np.abs(samples) >= .999)), float(np.mean(samples))
    return _quality_summary(rms, peak, clipped, dc)


def _quality_summary(rms, peak, clipped, dc):
    warnings = []
    if clipped > .001:
        warnings.append('Some recorded samples are clipped; normalization cannot restore them.')
    if rms < .004:
        warnings.append('Speech is very quiet. Check the original before using this recording.')
    if abs(dc) > .025:
        warnings.append('A large DC offset was measured.')
    return {'rms_dbfs': max(-120., 20 * math.log10(max(rms, 1e-6))), 'peak': peak,
            'clipped_fraction': clipped, 'dc_offset': dc, 'warnings': warnings}


def _local_phase_loss(stereo, rate):
    """Detect audible, sustained downmix cancellation even if the rest is in phase."""
    import numpy as np
    width = max(1, round(rate * .25))
    count = len(stereo) // width
    if not count:
        return False
    pairs = stereo[:count*width].reshape(count, width, 2)[:, ::max(1, rate//8000)]
    power = np.mean(pairs*pairs, axis=(1, 2))
    mixed = np.mean(((pairs[:, :, 0] + pairs[:, :, 1])*.5)**2, axis=1)
    return bool(np.any((power > 1e-5) & (mixed < .03*power)))


def mono_audio(samples, rate=None):
    """Preserve the original elsewhere; avoid cancellation in analysis copies."""
    import numpy as np
    if samples.ndim == 1 or samples.shape[1] == 1:
        return np.ascontiguousarray(samples.reshape(-1)), {'method': 'mono', 'channel': 0}
    channels = [quality(samples[:, index]) for index in range(samples.shape[1])]
    probe = samples[::max(1, len(samples) // 16000)]
    correlation = float(np.corrcoef(probe[:, 0], probe[:, 1])[0, 1]) if np.std(probe[:, 0]) > 1e-7 and np.std(probe[:, 1]) > 1e-7 else 0.
    choice = _stereo_choice(channels, correlation, bool(rate and samples.shape[1] == 2 and _local_phase_loss(samples, rate)))
    if choice['method'] == 'single-channel':
        return np.ascontiguousarray(samples[:, choice['channel']]), choice
    return np.ascontiguousarray(samples.mean(axis=1)), choice


def _stereo_choice(channels, correlation, local_loss=False):
    if correlation < -.4 or local_loss:
        index = max(range(len(channels)), key=lambda item: channels[item]['rms_dbfs'] - 100 * channels[item]['clipped_fraction'])
        return {'method': 'single-channel', 'channel': index,
            'correlation': correlation, 'local_phase_loss': local_loss,
            'warning': 'Opposing stereo channels could cancel speech. One channel was used for analysis and references.'}
    return {'method': 'average', 'channel': None, 'correlation': correlation}


def resample(samples, source_rate, target_rate):
    import numpy as np
    from scipy.signal import resample_poly
    if source_rate == target_rate:
        return np.ascontiguousarray(samples, dtype=np.float32)
    common = math.gcd(int(source_rate), int(target_rate))
    return np.ascontiguousarray(resample_poly(samples, target_rate // common, source_rate // common), dtype=np.float32)


def waveform(samples, count=1000):
    import numpy as np
    if not len(samples):
        return []
    return [round(float(np.max(np.abs(part))), 5) for part in np.array_split(samples, min(count, len(samples))) if len(part)]


def sentence_groups(words, target, maximum, *, minimum=3.):
    """Choose measured word ends, preferring punctuation and actual pauses."""
    result, offset = [], 0
    words = [word for word in words if word.get('word', '').strip() and word['end'] > word['start']]
    while offset < len(words):
        start = words[offset]['start']
        allowed = []
        for index in range(offset, len(words)):
            elapsed = words[index]['end'] - start
            if elapsed > maximum - .08:
                break
            if elapsed >= minimum - .16:
                pause = words[index + 1]['start'] - words[index]['end'] if index + 1 < len(words) else 1.
                punctuation = bool(re.search(r'''[.!?…][\s"'”’»]*$''', words[index]['word']))
                # Prefer an actual sentence ending over fitting the requested
                # length. Otherwise an eight-second target can split a phrase
                # while a complete ending still fits the ten-second limit.
                # If ASR supplies no punctuation, use a measured pause before
                # falling back to a word boundary; no words are discarded.
                score = abs(elapsed - target) - (.7 if punctuation else 0) - min(.8, max(0, pause))
                natural = 0 if punctuation else 1 if pause >= .28 else 2
                allowed.append((natural, score, index))
        if allowed:
            _, _, stop = min(allowed)
        else:
            stop = offset
            while stop + 1 < len(words) and words[stop + 1]['end'] - start <= maximum - .08:
                stop += 1
            if words[stop]['end'] - start > maximum:
                # A malformed or abnormally long aligned word stays a review
                # passage, not an invented cut through the word.
                offset = stop + 1
                continue
        result.append(words[offset:stop + 1])
        offset = stop + 1
    return result


def text_from_words(words):
    text = ''.join(word['word'] for word in words)
    return text.strip() if any(word['word'].startswith(' ') for word in words) else ' '.join(word['word'].strip() for word in words).strip()


def vocal_reference_group(words, target):
    """One continuous, fully bounded passage near the requested duration."""
    if not words:
        return None
    boundaries = [0, *(i for i in range(1, len(words)) if word_boundary(words[i-1], words[i]) != 'duration_cut'), len(words)]
    closest = None
    for offset, start in enumerate(boundaries[:-1]):
        for position in range(offset + 1, len(boundaries)):
            stop = boundaries[position]
            seconds = words[stop-1]['end'] - words[start]['start']
            if seconds > VOCAL_REFERENCE_MAX_SECONDS - .08:
                break
            if seconds >= VOCAL_REFERENCE_MIN_SECONDS:
                key = (abs(seconds - target), start)
                if closest is None or key < closest[0]:
                    closest = key, start, stop
    return words[closest[1]:closest[2]] if closest else None


def _emit(callback, stage, **values):
    callback(stage, values)


class AcousticModels:
    def __init__(self, root, options, progress=lambda *args: None, cancelled=lambda: False):
        self.root, self.options, self.progress, self.cancelled = Path(root), options, progress, cancelled
        self.threads = max(1, min(8, int(options.get('cpu_threads', 2))))
        self._sessions = {}

    def check(self):
        if self.cancelled():
            raise InterruptedError('The import was cancelled.')

    def speaker_tools(self):
        """Share the already installed CPU models across reference checks."""
        if not hasattr(self, '_speaker_tools'):
            import sherpa_onnx as sherpa
            paths = asset_paths(self.root, 'sherpa-diarization')
            config = sherpa.SpeakerEmbeddingExtractorConfig(model=str(paths['embedding.onnx']),
                num_threads=self.threads, provider='cpu')
            if not config.validate():
                raise RuntimeError('The local speaker embedding configuration could not be validated.')
            self._speaker_tools = (self.session(paths['segmentation.int8.onnx']),
                                   sherpa.SpeakerEmbeddingExtractor(config))
        return self._speaker_tools

    def reference_speakers(self, audio, speech_intervals=None):
        from .voice_import_speaker_purity import profile_embedding, verify_reference_speaker
        session, extractor = self.speaker_tools()
        result = verify_reference_speaker(audio, session, embedding_extractor=extractor,
            speech_intervals=speech_intervals, check=self.check)
        if speech_intervals and result['status'] != 'multiple_speakers':
            self.check()
            result.update(profile_embedding(extractor, audio, speech_intervals))
        return result

    def session(self, path):
        if path in self._sessions:
            return self._sessions[path]
        import onnxruntime as ort
        settings = ort.SessionOptions()
        settings.intra_op_num_threads = self.threads
        settings.inter_op_num_threads = 1
        # Idle workers must not compete with speech generation or the stream.
        settings.add_session_config_entry('session.intra_op.allow_spinning', '0')
        session = ort.InferenceSession(str(path), sess_options=settings, providers=['CPUExecutionProvider'])
        self._sessions[path] = session
        return session

    def speech(self, audio):
        import numpy as np
        session = self.session(asset_paths(self.root, 'silero-vad')['silero_vad.onnx'])
        state, context = np.zeros((2, 1, 128), np.float32), np.zeros((1, 64), np.float32)
        probabilities, total = [], math.ceil(len(audio) / 512)
        for index in range(total):
            self.check()
            chunk = audio[index * 512:(index + 1) * 512]
            if len(chunk) < 512:
                chunk = np.pad(chunk, (0, 512 - len(chunk)))
            incoming = np.concatenate([context, chunk.reshape(1, -1)], axis=1).astype(np.float32)
            output, state = session.run(None, {'input': incoming, 'state': state, 'sr': np.array(RATE, np.int64)})
            probabilities.append(float(output.reshape(-1)[0]))
            context = incoming[:, -64:]
            if index % 64 == 0:
                _emit(self.progress, 'speech', completed=index + 1, total=total)
        return {'intervals': silero_intervals(probabilities, len(audio) / RATE),
                'probabilities': probabilities, 'resolution_seconds': 512 / RATE}

    def events(self, audio, *, stereo=None, source_rate=None):
        import numpy as np
        paths = asset_paths(self.root, 'yamnet')
        session = self.session(paths['yamnet.onnx'])
        with paths['yamnet_class_map.csv'].open(encoding='utf-8', newline='') as stream:
            labels = [row['display_name'] for row in csv.DictReader(stream)]
        indexes = _yamnet_indexes(labels)
        input_name = session.get_inputs()[0].name
        scores_name = session.get_outputs()[0].name

        def score_windows(clip, expected):
            pcm = np.clip(clip.astype(np.float32, copy=False), -1., 1.)
            scores = session.run([scores_name], {input_name: pcm})[0]
            if scores.ndim != 2 or scores.shape[0] < expected or scores.shape[1] != len(labels) or not np.isfinite(scores).all():
                raise RuntimeError('The sound-event model returned unreadable scores. Repair the local YAMNet tools and try again.')
            return scores[:expected]

        rows, duration = [], len(audio) / RATE
        count = 1 + math.ceil(max(0, len(audio) - YAMNET_FRAME) / YAMNET_HOP) if len(audio) else 0
        batch_frames = 20
        for base in range(0, count, batch_frames):
            self.check()
            start = base * YAMNET_HOP
            frames = min(batch_frames, count - base)
            size = (frames - 1) * YAMNET_HOP + YAMNET_FRAME
            clip = audio[start:start + size]
            scores = score_windows(clip, frames)
            spatial_scores = None
            if stereo is not None and source_rate:
                first = round(start * source_rate / RATE)
                last = round((start + len(clip)) * source_rate / RATE)
                window = stereo(first, last) if callable(stereo) else stereo[first:last]
                residual = spatial_residual(window, source_rate)
                if residual is not None:
                    self.check()
                    residual = resample(residual, source_rate, RATE)
                    gain = min(8., .95 / max(float(np.max(np.abs(residual))), 1e-6))
                    needed = max(0, len(clip) - len(residual))
                    if needed:
                        residual = np.pad(residual, (0, needed))
                    spatial_scores = score_windows(residual[:len(clip)] * gain, frames)
            for index, score in enumerate(scores):
                left = (base + index) * YAMNET_HOP / RATE
                top = np.argsort(score)[-4:][::-1]
                rows.append({'start': left, 'end': min(duration, left + YAMNET_FRAME / RATE),
                    **{group: float(max((score[i] for i in selected), default=0)) for group, selected in indexes.items()},
                    'labels': [{'name': labels[int(i)], 'score': float(score[i])} for i in top]})
                if spatial_scores is not None:
                    audience = {kind: float(max(spatial_scores[index, indexes['delivery_' + kind]], default=0))
                                for kind in ('chant', 'group', 'cheering')}
                    if max(audience.values()) >= .20:
                        rows[-1]['spatial_group_cues'] = audience
            _emit(self.progress, 'events', completed=min(len(audio), start + size), total=len(audio))
        return rows

    def speakers(self, audio, *, speech_intervals=None):
        import numpy as np
        session, extractor = self.speaker_tools()
        meta = session.get_modelmeta().custom_metadata_map
        window = int(meta.get('window_size', 160000))
        stride = int(meta.get('receptive_field_shift', 270))
        # Accumulate overlap probabilities across 50%-overlapping windows.
        # Local speaker indexes can permute between windows. Only pass times
        # of within-window changes to the global embedding stage.
        count = math.ceil(len(audio) / stride) + 2
        overlaps, weights = np.zeros(count, np.float64), np.zeros(count, np.float64)
        shift = window // 2
        total = max(1, math.ceil(max(0, len(audio) - window) / shift) + 1)
        boundaries = []
        for index in range(total):
            self.check()
            start = index * shift
            real_count = min(window, len(audio) - start)
            chunk = np.pad(audio[start:start + window], (0, window - real_count))
            logits = session.run([session.get_outputs()[0].name], {session.get_inputs()[0].name: chunk.reshape(1, 1, -1).astype(np.float32)})[0][0]
            centers, local_start, local_end, labels, overlap, _ = segmentation_frames(logits, meta, real_count)
            boundaries.extend(start / RATE + point
                for point in sequential_boundaries(labels, local_start, local_end, real_count / RATE))
            bins = np.rint((start + centers * RATE) / stride).astype(np.intp)
            real = bins * stride < len(audio)
            np.add.at(overlaps, bins[real], overlap[real])
            np.add.at(weights, bins[real], 1)
            _emit(self.progress, 'overlap', completed=index + 1, total=total)
        values = overlaps / np.maximum(weights, 1)
        overlap_regions = [{'start': a, 'end': b, 'source': 'segmentation-powerset', 'resolution_seconds': stride / RATE}
                           for a, b in threshold_intervals(values.tolist(), stride / RATE, .45, len(audio) / RATE, min_on=.12, min_off=.12, padding=.04)]
        # Whole-window embeddings can blend two alternating speakers into one.
        # Instead embed measured speech passages and cluster their normalized
        # vectors globally. The clustering threshold is cosine similarity,
        # not sherpa's unrelated spectral-clustering threshold.
        from scipy.cluster.hierarchy import fcluster, linkage
        from scipy.spatial.distance import pdist
        speech = speech_intervals if speech_intervals is not None else getattr(self, '_speech_intervals', None)
        if speech is None:
            speech = self.speech(audio)['intervals']
        regions = []
        blocked = [(row['start'], row['end']) for row in overlap_regions]
        for start, end in union(speech, gap=.35):
            clean_regions = subtract(start, end, blocked)
            for left, right in (part for bounds in clean_regions for part in split_at_local_boundaries(*bounds, boundaries)):
                # Long continuous turns use short overlapping measurements;
                # final boundaries lie between their centres, not at each
                # overlapping window edge. Same-cluster neighbours merge.
                if right - left <= 6.:
                    regions.append({'start': left, 'end': right, 'centre': (left + right) / 2})
                else:
                    count = max(2, math.ceil((right - left - 3.5) / 1.75) + 1)
                    for position in np.linspace(left, right - 3.5, count):
                        regions.append({'start': float(position), 'end': float(position + 3.5), 'centre': float(position + 1.75)})
        usable, vectors, uncertain = [], [], []
        for index, region in enumerate(regions):
            self.check()
            signal = audio[round(region['start'] * RATE):round(region['end'] * RATE)]
            if len(signal) < RATE:
                uncertain.append({**region, 'speaker_id': None, 'confidence': None})
                continue
            stream = extractor.create_stream()
            stream.accept_waveform(sample_rate=RATE, waveform=np.ascontiguousarray(signal))
            stream.input_finished()
            if not extractor.is_ready(stream):
                uncertain.append({**region, 'speaker_id': None, 'confidence': None})
                continue
            vector = np.asarray(extractor.compute(stream), dtype=np.float64)
            norm = float(np.linalg.norm(vector))
            if not np.isfinite(vector).all() or norm < 1e-8:
                uncertain.append({**region, 'speaker_id': None, 'confidence': None})
                continue
            usable.append(region)
            vectors.append(vector / norm)
            _emit(self.progress, 'speakers', completed=index + 1, total=len(regions))
        if len(vectors) > 1:
            matrix = np.stack(vectors)
            distances = np.clip(pdist(matrix, metric='cosine'), 0., 2.)
            labels = fcluster(linkage(distances, method='average'), t=1 - float(self.options.get('speaker_threshold', .65)), criterion='distance')
        else:
            matrix, labels = np.asarray(vectors), [1] * len(vectors)
        order, turns, measurements = {}, [], []
        for index, (region, label) in enumerate(zip(usable, labels)):
            label = int(label)
            if label not in order:
                order[label] = f'persona-{len(order) + 1}'
            cluster = matrix[np.asarray(labels) == label]
            centroid = cluster.mean(axis=0)
            confidence = float(np.dot(matrix[index], centroid) / max(float(np.linalg.norm(centroid)), 1e-8))
            measurements.append({'start': region['start'], 'end': region['end'], 'speaker_id': order[label],
                                 'cosine_to_centroid': confidence, 'similarity_is_calibrated': False})
            left, right = region['start'], region['end']
            if index and usable[index - 1]['end'] > left:
                left = (usable[index - 1]['centre'] + region['centre']) / 2
            if index + 1 < len(usable) and usable[index + 1]['start'] < right:
                right = (region['centre'] + usable[index + 1]['centre']) / 2
            if turns and turns[-1]['speaker_id'] == order[label] and left - turns[-1]['end'] <= .4:
                turns[-1]['end'] = right
                turns[-1]['confidence'] = min(turns[-1]['confidence'], confidence)
            else:
                turns.append({'start': left, 'end': right, 'speaker_id': order[label], 'confidence': max(0., min(1., confidence))})
        turns.extend({key: value for key, value in row.items() if key != 'centre'} for row in uncertain)
        turns.sort(key=lambda row: row['start'])
        speakers = [{'id': value, 'name': f'Persona {index + 1}'} for index, value in enumerate(order.values())]
        return {'turns': turns, 'speakers': speakers, 'measurements': measurements, 'overlaps': overlap_regions, 'overlap_available': True,
                'resolution_seconds': stride / RATE, 'assignment_method': 'global-cosine-speech-window-clustering',
                'local_turn_boundaries': sorted({round(point, 3) for point in boundaries}),
                'note': 'Speaker groups are acoustic suggestions. Similar or strongly performed voices may need manual merge/split.'}

    def transcriber(self):
        if not hasattr(self, '_transcriber'):
            from faster_whisper import WhisperModel
            self._transcriber = WhisperModel(str(model_directory(self.root, 'whisper-' + self.options['asr_model'])),
                device='cpu', compute_type='int8', cpu_threads=self.threads, num_workers=1, local_files_only=True)
        return self._transcriber

    def transcribe(self, audio, language=None, *, speech_intervals=None, allow_missing_word_recovery=False,
                   detect_language_spans=True):
        language = whisper_language_id(language)
        model = self.transcriber()
        seconds = len(audio) / RATE
        balanced = self.options.get('quality_mode', 'fast') != 'fast'
        measured_language = model.detect_language(audio=audio, vad_filter=False) if language else None
        decode_language = language
        if measured_language and strong_language_disagreement(language, measured_language[0], float(measured_language[1])):
            decode_language = measured_language[0]

        def decode(recovery_reason=None):
            segments, info = model.transcribe(audio, language=decode_language, task='transcribe', word_timestamps=True,
                beam_size=3 if recovery_reason or balanced else 1,
                temperature=0, condition_on_previous_text=False, vad_filter=False,
                multilingual=language is None and seconds >= 30., hallucination_silence_threshold=1.,
                no_speech_threshold=.8 if recovery_reason == 'missing_timed_words' else .6,
                **({'repetition_penalty': 1.05, 'no_repeat_ngram_size': 6} if recovery_reason == 'repeated_words' else {}))
            collected = []
            for segment in segments:
                self.check()
                collected.append(segment)
            return collected, info

        segments, info = decode()
        def looping(values):
            return transcript_loop(''.join(segment.text for segment in values), seconds,
                                   [word for segment in values for word in segment.words or []])

        def usable_words(values):
            return [word for segment in values for word in segment.words or []
                    if word.word.strip() and min(seconds, word.end) - max(0., word.start) >= .02]

        supported = sum(end - start for start, end in union(speech_intervals or [])) if allow_missing_word_recovery else 0.
        reason = ('repeated_words' if looping(segments) else 'missing_timed_words'
                  if 1.5 <= seconds <= 18 and supported >= max(1.5, .45 * seconds) and not usable_words(segments) else None)
        recovery = None
        if reason:
            self.check()
            _emit(self.progress, 'transcription_recovery', reason=reason)
            recovery = {'attempted': True, 'reason': reason, 'improved': False, 'requires_listening': True}
            try:
                candidate, candidate_info = decode(reason)
                timed = usable_words(candidate)
                if timed and not looping(candidate) and (reason == 'repeated_words' or
                        len(timed) >= 2 and sum(word.probability for word in timed) >= .45 * len(timed)):
                    segments, info = candidate, candidate_info
                    recovery['improved'] = True
            except (RuntimeError, ValueError):
                # A failed retry cannot erase the first evidence or disguise it
                # as a corrected transcript. Cancellation propagates normally.
                self.check()
                recovery['failed'] = True
        words, texts, probabilities = [], [], []
        for segment in segments:
            self.check()
            texts.append(segment.text)
            probabilities.append(float(segment.avg_logprob))
            for word in segment.words or []:
                left, right = max(0., float(word.start)), min(seconds, float(word.end))
                if right > left:
                    words.append({'start': left, 'end': right,
                                  'word': word.word, 'probability': float(word.probability)})
        if allow_missing_word_recovery and words and not recovery:
            decoded_end = max(word['end'] for word in words)
            speech_tail = [(max(left, decoded_end + .12), right) for left, right in union(speech_intervals or [])
                           if right > decoded_end + .12]
            if speech_tail:
                tail_start = max(decoded_end + .02, speech_tail[0][0] - .1)
                tail_end = min(seconds, speech_tail[-1][1] + .08)
                voiced_tail = sum(right - left for left, right in speech_tail)
                # An omitted speaking turn or later language can be invisible
                # to whole-passage decoding. Retry a bounded, independently
                # voiced tail with its own language and preserve its times.
                if 1.5 <= tail_end - tail_start <= 12. and voiced_tail >= max(1.5, .55 * (tail_end - tail_start)):
                    first, last = round(tail_start * RATE), round(tail_end * RATE)
                    origin = first / RATE
                    self.check()
                    _emit(self.progress, 'transcription_recovery', reason='uncovered_tail')
                    recovery = {'attempted': True, 'reason': 'uncovered_tail', 'improved': False,
                                'requires_listening': True, 'start': origin, 'end': last / RATE}
                    try:
                        tail = self.transcribe(audio[first:last], speech_intervals=[
                            (left - origin, right - origin) for left, right in speech_tail],
                            detect_language_spans=detect_language_spans)
                        tokens = [word for word in tail['words'] if word['word'].strip()
                                  and word['end'] - word['start'] >= .02]
                        if (len(tokens) >= 2 and not tail.get('transcription_recovery') and
                                sum(word['probability'] for word in tokens) >= .45 * len(tokens)):
                            texts.extend([' ', tail['text']])
                            words.extend({**word, 'start': origin + word['start'], 'end': origin + word['end']}
                                         for word in tail['words'])
                            recovery.update(improved=True, language=tail['detected_language'])
                    except (RuntimeError, ValueError):
                        self.check()
                        recovery['failed'] = True
        detected, confidence, distributions = info.language, info.language_probability, info.all_language_probs or []
        if measured_language:
            # A manual transcription language is not a measured LID result.
            detected, confidence, distributions = measured_language
        language_spans = []
        credible_codes, possible_codes = set(), set()
        windows = _language_windows(seconds, speech_intervals, words, balanced=balanced) if detect_language_spans else ()
        for start, end in windows:
            self.check()
            code, probability, distribution = model.detect_language(audio=audio[start:end], vad_filter=False)
            language_spans.append({'start': start / RATE, 'end': end / RATE, 'language_id': code,
                                   'confidence': float(probability), 'resolution': 'speech-supported window'})
            if _credible_language(probability, distribution):
                credible_codes.add(code)
            if _credible_language(probability, distribution, minimum=.65):
                possible_codes.add(code)
        mixed = len(credible_codes) > 1
        return {'text': ''.join(texts).strip(), 'words': words, 'detected_language': detected,
                'recognition_language': decode_language or info.language,
                'language_confidence': float(confidence), 'language_spans': language_spans, 'language_mixed': mixed,
                'language_possible_switch': not mixed and bool(credible_codes) and len(possible_codes) > 1,
                'language_probabilities': [{'language': language, 'probability': float(value)} for language, value in distributions[:5]],
                'average_log_probability': sum(probabilities) / len(probabilities) if probabilities else None,
                **({'transcription_recovery': recovery} if recovery else {})}


def _cache(folder, stage, signature, build):
    filename = folder / (stage + '-' + sha256(json.dumps(signature, sort_keys=True).encode()).hexdigest()[:24] + '.json')
    if filename.is_file():
        try:
            return json.loads(filename.read_text('utf-8'))
        except (OSError, ValueError):
            pass
    value = build()
    try:
        atomic_json(filename, value, indent=None)
    except OSError:
        # The audio and measured result already exist. A disposable cache
        # write should not make an import fail or force the user to retry it.
        pass
    return value


def _verify_finalist_transcripts(root, cache, signature, audio, candidates, models, options, progress, cancelled):
    """Spend the optional second decode on a few promising references."""
    if options['quality_mode'] != 'balanced' or options['asr_model'] == 'small':
        return {'status': 'not_requested', 'checked': 0}
    finalists = {}
    for candidate in candidates:
        evidence = candidate['analysis_evidence']
        failures = {flag['code'] for flag in evidence['flags']}
        if (candidate['status'] not in ('suggested_clean', 'needs_review') or not candidate.get('text')
                or not candidate.get('language_id') or not candidate.get('speaker_id')
                or failures - {'transcript_agreement'} or candidate.get('event_evidence')
                or (candidate.get('speaker_purity') or {}).get('status') == 'multiple_speakers'):
            continue
        key = candidate['speaker_id'], candidate['language_id']
        previous = finalists.get(key)
        if previous is None or reference_preference(candidate) > reference_preference(previous):
            finalists[key] = candidate
    selected = sorted(finalists.values(), key=reference_preference, reverse=True)[:3]
    if not selected:
        return {'status': 'no_finalists', 'checked': 0}
    model_id = 'whisper-small'
    if not model_ready(root, model_id, verify_hash=True):
        return {'status': 'optional_model_unavailable', 'checked': 0}
    # Base/Tiny is finished. Release its native memory before a larger model
    # is initialized. A cache hit never instantiates the second recognizer.
    if hasattr(models, '_transcriber'):
        del models._transcriber
    from .vulkan_backend import available_host_bytes
    available = available_host_bytes()
    if available is not None and available < 1536 * 1024**2:
        return {'status': 'optional_memory_unavailable', 'checked': 0}
    verifier = AcousticModels(root, {**options, 'asr_model': 'small'}, progress, cancelled)
    assets = [row['sha256'] for row in MODELS[model_id]['assets']]
    checked = 0
    for index, candidate in enumerate(selected, 1):
        verifier.check()
        _emit(progress, 'Verifying finalist transcripts', completed=index - 1, total=len(selected))
        left, right = round(candidate['start'] * RATE), round(candidate['end'] * RATE)
        language = candidate['language_id']
        key = {**signature, 'assets': assets, 'decoder_policy': DECODER_POLICY, 'frames': [left, right], 'language': language}
        evidence = candidate['analysis_evidence']
        try:
            second = _cache(cache, 'finalist-transcription', key, lambda: verifier.transcribe(audio[left:right], language))
            score = transcript_errors(candidate['text'], second['text'])
        except (OSError, RuntimeError, ValueError, KeyError):
            verifier.check()
            evidence['independent_recognition'] = {'model': model_id, 'status': 'unavailable'}
            continue
        recovery = second.get('transcription_recovery') or {}
        agrees = (not recovery.get('requires_listening') and not second.get('language_mixed')
                  and not strong_language_disagreement(language, second.get('detected_language'), second.get('language_confidence'))
                  and bool(score['recognized_word_count']) and (score['exact_normalized_match'] or
                       (score['expected_word_count'] >= 4 and score['word_error_rate'] <= .2
                        and not score['missing_expected_head_words'] and not score['missing_expected_tail_words'])))
        evidence['independent_recognition'] = {'model': model_id, 'status': 'agrees' if agrees else 'disagrees',
                                              'comparison': score, 'audio_frames_at_16khz': [left, right]}
        evidence['checks']['independent_transcript_agreement'] = agrees
        checked += 1
        if not agrees:
            reason = 'Two local recognizers heard different words in this excerpt. Listen before using its transcript.'
            evidence['flags'].append({'code': 'independent_transcript_agreement', 'reason': reason})
            evidence.update(requires_review=True, only_voice_effects_review=False)
            candidate['reasons'] = list(dict.fromkeys([*candidate.get('reasons', []), reason]))
            candidate['status'] = 'needs_review'
    _emit(progress, 'Verifying finalist transcripts', completed=len(selected), total=len(selected))
    return {'status': 'complete' if checked == len(selected) else 'partially_available',
            'model': model_id, 'checked': checked, 'attempted': len(selected)}


def _event_regions(rows, options, duration):
    # The public API exposes 0..1. Honour that range; a tiny positive floor
    # makes zero maximally sensitive without turning an all-zero result into
    # invented music/crowd evidence.
    threshold = max(1e-6, min(1., float(options.get('music_sensitivity', .35))))
    margin = max(0, min(1., float(options.get('contamination_margin', .2))))
    crowd_scores = [
        max(float(row.get('crowd', 0)), float(row.get('delivery_group', 0)),
            max((item['score'] for item in row.get('labels', []) if item['name'] in EVENT_CLASSES['group']), default=0.))
        for row in rows
    ]
    # A single high scoring event window can be one excited voice. Require
    # sustained group evidence before removing the source from segmentation.
    crowd_threshold = max(.55, threshold)
    sustained_crowd = set()
    for index, (first, second) in enumerate(zip(rows, rows[1:])):
        if (min(crowd_scores[index:index + 2]) >= crowd_threshold
                and .46 <= second['start'] - first['start'] <= .50
                and second['end'] - first['start'] >= 1.1):
            sustained_crowd.update((index, index + 1))
    result = []
    for index, row in enumerate(rows):
        evidence = {kind: float(row.get(kind, 0)) for kind in ('music', 'effects', 'crowd', 'voice_effects')}
        evidence['crowd'] = crowd_scores[index]
        # A lone performed/processed vocal can be retained for review. This
        # never cancels independent music, noise or simultaneous-voice scores.
        evidence['voice_effects'] = max(evidence['voice_effects'], float(row.get('vocal_performance', 0)))
        for kind, score in evidence.items():
            if score <= 0 or score < threshold * .3:
                continue
            state = 'contaminated' if score >= threshold else 'needs_review'
            if kind == 'crowd':
                state = 'mixed' if index in sustained_crowd else 'needs_review'
            if kind == 'voice_effects' and options.get('allow_voice_effects', True):
                state = 'needs_review'
            result.append({'start': max(0., row['start'] - margin), 'end': min(duration, row['end'] + margin),
                           'kind': kind, 'status': state, 'score': score, 'labels': row.get('labels', []),
                           'reason': {'music': 'Possible music or instruments under the speech.', 'effects': 'Possible background sound or noise.',
                                      'crowd': 'Possible crowd or simultaneous voices.', 'voice_effects': 'Possible performed or processed vocal delivery; listen before accepting.'}[kind],
                           'resolution_seconds': YAMNET_FRAME / RATE})
    return result


def build_passages(duration, speech, turns, events, overlaps):
    """One timeline policy: no candidate crosses speaker/contamination boundaries."""
    blocks = [(row['start'], row['end']) for row in events if row['status'] in ('contaminated', 'mixed')]
    blocks += [(row['start'], row['end']) for row in overlaps]
    clean_regions = [{'start': a, 'end': b} for a, b in subtract(0., duration, blocks)]
    passages, merged_turns = [], []
    for turn in sorted(turns, key=lambda row: row['start']):
        if (merged_turns and turn['speaker_id'] == merged_turns[-1]['speaker_id']
                and -.001 <= turn['start'] - merged_turns[-1]['end'] <= 1.2
                and not any(a < turn['start'] and b > merged_turns[-1]['end'] for a, b in blocks)):
            merged_turns[-1]['end'] = max(merged_turns[-1]['end'], turn['end'])
            values = [value for value in (merged_turns[-1].get('confidence'), turn.get('confidence')) if value is not None]
            merged_turns[-1]['confidence'] = min(values) if values else None
        else:
            merged_turns.append(dict(turn))
    for turn in merged_turns:
        for start, end in subtract(turn['start'], turn['end'], blocks):
            active = [[max(start, left), min(end, right)] for left, right in speech if min(end, right) > max(start, left)]
            if not active:
                continue
            # Keep natural internal pauses, but trim empty outside edges.
            start, end = active[0][0], active[-1][1]
            state = 'needs_review' if intersects(start, end, [row for row in events if row['status'] == 'needs_review']) else 'suggested_clean'
            passages.append({'id': f'passage-{len(passages) + 1}', 'start': start, 'end': end,
                             'speaker_id': turn['speaker_id'], 'speaker_confidence': turn.get('confidence'), 'status': state})
    return clean_regions, passages


def analyse(root, source_path, work_dir, options=None, *, source_offset=0., source_duration=None, progress=lambda *args: None,
            cancelled=lambda: False, adapters=None):
    import soundfile as sf
    overall_started = time.perf_counter()
    options = {**DEFAULT_OPTIONS, **(options or {})}
    options['language'] = import_language(options['language'])
    if options.get('speaker_backend') != 'sherpa':
        raise ValueError('Choose the installed local speaker analyser. The optional gated pyannote backend is not installed.')
    root, source_path, work_dir = Path(root), Path(source_path), Path(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    if adapters is None:
        missing = [identifier for identifier in required_models(options) if not model_ready(root, identifier, verify_hash=True)]
        if missing:
            raise RuntimeError('Install the selected local import models before analysing: ' + ', '.join(missing))
    from .voice_import_pcm import prepare_analysis_signal
    audio, native_rate, channels, duration, channel, source_quality, peaks = prepare_analysis_signal(source_path, cancelled)
    hasher = sha256()
    with source_path.open('rb') as stream:
        while packet := stream.read(1024 * 1024):
            hasher.update(packet)
    digest = hasher.hexdigest()
    cache = root / 'voice-import' / 'cache' / digest
    models = adapters or AcousticModels(root, options, progress, cancelled)
    signature = {'source': digest, 'version': 6}
    if channel.get('local_phase_loss') and channel.get('correlation', -1.) >= -.4:
        signature['phase_preserving_channel'] = channel['channel']
    def stage_signature(identifier):
        return {**signature, 'model': identifier, 'assets': [asset['sha256'] for asset in MODELS[identifier]['assets']]}
    timings = {}
    def measured(stage, function):
        models.check() if hasattr(models, 'check') else None
        _emit(progress, stage, progress=None)
        started = time.perf_counter()
        result = function()
        timings[stage] = time.perf_counter() - started
        _emit(progress, stage, progress=100)
        return result
    vad = measured('speech', lambda: _cache(cache, 'speech', {**stage_signature('silero-vad'), 'boundary_policy': 2},
                lambda: models.speech(audio)))
    event_signature = {**stage_signature('yamnet'), 'delivery_classes': 3, 'score_window_samples': YAMNET_FRAME}
    def events_with_source():
        if isinstance(models, AcousticModels):
            def stereo_window(first, last):
                return sf.read(source_path, start=first, stop=last, dtype='float32', always_2d=True)[0]
            return models.events(audio, stereo=stereo_window if channels == 2 else None, source_rate=native_rate)
        return models.events(audio)
    raw_events = measured('events', lambda: _cache(cache, 'events', event_signature, events_with_source))
    events = _event_regions(raw_events, options, duration)
    speech = vad['intervals']
    if isinstance(models, AcousticModels):
        models._speech_intervals = speech
    gaps = [{'start': a, 'end': b} for a, b in subtract(0., duration, speech)]
    empty_speakers = {'turns': [], 'speakers': [], 'overlaps': [], 'overlap_available': False}
    vad_context = sha256(json.dumps(speech, separators=(',', ':')).encode('utf-8')).hexdigest()
    transcription_signature = {**stage_signature('whisper-' + options['asr_model']), 'quality_mode': options['quality_mode'],
                               'decoder_policy': DECODER_POLICY, 'vad_context': vad_context}

    def recognize(first, last, language, *, recover=False):
        signal = audio[first:last]
        if isinstance(models, AcousticModels):
            first_time, last_time = first / RATE, last / RATE
            local_speech = [(max(left, first_time) - first_time, min(last_time, right) - first_time)
                            for left, right in speech if min(last_time, right) > max(left, first_time)]
            return models.transcribe(signal, language, speech_intervals=local_speech,
                                     allow_missing_word_recovery=recover)
        return models.transcribe(signal, language)

    def note_recovery(receipt):
        recovery = receipt.get('transcription_recovery')
        if recovery:
            message = {'repeated_words': 'Repeated recognizer words triggered one recovery attempt.',
                'uncovered_tail': 'The recognizer retried a later speaking turn that had no timed words.',
                'missing_timed_words': 'Detected speech with missing word timings triggered one recovery attempt.'}[recovery['reason']]
            warnings.append(message + ' Compare the transcript with the recording before creating a voice.')

    speaker_signature = {**stage_signature('sherpa-diarization'), 'vad_context': vad_context}
    speakers = measured('speakers', lambda: _cache(cache, 'speakers', {**speaker_signature, 'threshold': options['speaker_threshold'], 'support_receipt_version': 2},
                lambda: models.speakers(audio))) if speech else empty_speakers
    overlaps = list(speakers['overlaps'])
    # Native clustered turns are another independent overlap signal. Preserve
    # these intersections even when the raw powerset vote is less confident.
    for index, turn in enumerate(speakers['turns']):
        for other in speakers['turns'][index + 1:]:
            if turn['speaker_id'] != other['speaker_id']:
                left, right = max(turn['start'], other['start']), min(turn['end'], other['end'])
                if right - left > .08:
                    overlaps.append({'start': left, 'end': right, 'source': 'overlapping-speaker-turns'})
    if speech and not speakers['turns']:
        speakers['turns'] = [{'start': a, 'end': b, 'speaker_id': None, 'confidence': None} for a, b in speech]
        warnings_unassigned = True
    else:
        warnings_unassigned = False
    overlap_bounds = [(row['start'], row['end']) for row in overlaps]
    exclusive_speech = [part for start, end in speech for part in subtract(start, end, overlap_bounds)] if overlaps else None
    support = speaker_support(speakers, speech, exclusive_speech=exclusive_speech)
    speakers['speakers'] = [{**row, **support.get(row['id'], {}), 'provisional': True} for row in speakers['speakers']]
    clean_regions, passages = build_passages(duration, speech, speakers['turns'], events, overlaps)
    candidates, vocal_references, recovered_candidates, sentences, unreferenced_fragments = [], [], [], [], []
    warnings = list(source_quality['warnings'])
    target_seconds = options['reference_seconds']
    include_vocal = target_seconds > 10
    short_target = DEFAULT_OPTIONS['reference_seconds'] if include_vocal else target_seconds
    if channel.get('warning'):
        warnings.append(channel['warning'])
    if not speech:
        warnings.append('No usable speech was detected. Choose another range or recording.')
    if warnings_unassigned:
        warnings.append('Speaker identity could not be assigned confidently. Assign the voice after listening.')
    if any(not row['adequate_support'] for row in support.values()):
        warnings.append('Some provisional speaker groups have very little speech. Compare and merge matching voices; group counts do not prove how many people are present.')
    transcription_started = time.perf_counter()
    delivery_seconds = purity_seconds = 0.
    purity_code = sha256(Path(__file__).with_name('voice_import_speaker_purity.py').read_bytes()).hexdigest()
    recovery_attempts = 0
    for index, passage in enumerate(passages):
        if cancelled():
            raise InterruptedError('The import was cancelled.')
        _emit(progress, 'transcription', completed=index, total=len(passages))
        left, right = int(round(passage['start'] * RATE)), int(round(passage['end'] * RATE))
        forced = options['language'] if options['language'] != 'auto' else None
        transcript = _cache(cache, 'transcript', {**transcription_signature, 'start': left, 'end': right, 'language': forced},
                            lambda: recognize(left, right, forced, recover=True))
        note_recovery(transcript)
        words = [{**word, 'start': word['start'] + left / RATE, 'end': word['end'] + left / RATE}
                 for word in transcript['words'] if word['end'] > word['start'] and word['word'].strip()]
        passage.update(transcript=transcript['text'], words=words)
        positions = {id(word): i for i, word in enumerate(words)}
        for group in sentence_groups(words, float(options['sentence_seconds']), 15., minimum=3.):
            sentences.append({'id': f'sentence-{len(sentences) + 1}', 'passage_id': passage['id'],
                'start': group[0]['start'], 'end': group[-1]['end'], 'speaker_id': passage['speaker_id'], 'text': text_from_words(group)})
        groups = sentence_groups(words, float(short_target), 10., minimum=3.)
        if not groups and not words and passage['end'] - passage['start'] > 10:
            warnings.append('Speech was retained without word timings. Choose an excerpt from the passage to retry transcription or enter its words.')
        if not groups and 0.3 <= passage['end'] - passage['start'] <= 10:
            groups = [[]]
        vocal_group = None
        if (include_vocal and passage['status'] == 'suggested_clean' and passage['speaker_id']
                and speakers['overlap_available'] and callable(getattr(models, 'reference_speakers', None))):
            vocal_group = vocal_reference_group(words, target_seconds)
            if vocal_group:
                groups.append(vocal_group)
        group_queue = [(group, None) for group in groups]
        for group, recovered_from in group_queue:
            vocal_reference = group is vocal_group
            boundaries = {}
            if group:
                first, last = positions[id(group[0])], positions[id(group[-1])]
                boundaries = {'start': word_boundary(words[first-1] if first else None, group[0]),
                              'end': word_boundary(group[-1], words[last+1] if last+1 < len(words) else None)}
            start = max(passage['start'], group[0]['start'] - .04) if group else passage['start']
            end = min(passage['end'], group[-1]['end'] + .04) if group else passage['end']
            if end <= start:
                continue
            if end - start < .3 - 1e-9:
                # Keep the measured word and source map, but never submit a
                # sub-minimum clip as a cloning candidate. A tiny leftover
                # must not make an otherwise usable import fail validation.
                unreferenced_fragments.append({'id': f'fragment-{len(unreferenced_fragments) + 1}',
                    'passage_id': passage['id'], 'parent_start': passage['start'], 'parent_end': passage['end'],
                    'start': start, 'end': end, 'duration': end - start,
                    'source_start': source_offset + start, 'source_end': source_offset + end,
                    'speaker_id': passage['speaker_id'], 'text': text_from_words(group), 'words': group,
                    'language_id': None, 'language_detection': 'not_attempted_insufficient_duration',
                    'transcript_source': 'parent-aligned words', 'exact_transcript_verified': False,
                    'reason_code': 'reference_too_short',
                    'reason': 'This speech fragment is too short for an individual reference; it remains in the source and parent recording.'})
                continue
            sample_left, sample_right = round(start * RATE), round(end * RATE)
            section = audio[sample_left:sample_right]
            # Each final sample has its own ASR/LID receipt, rather than copying
            # the first 30 seconds' language onto an entire video.
            if end - start < 3:
                # A short leftover remains reviewable, but an isolated "tak"
                # or one-second syllable cannot yield trustworthy LID. Reuse
                # the parent word evidence instead of encouraging hallucination
                # with a second ASR pass on too little acoustic context.
                sample = {'text': text_from_words(group), 'words': [{**word, 'start': word['start'] - start, 'end': word['end'] - start} for word in group],
                          'detected_language': None, 'language_confidence': 0., 'language_probabilities': []}
            elif (sample_left, sample_right) == (left, right):
                sample = {**transcript, 'transcript_source': 'same passage audio'}
            else:
                sample = _cache(cache, 'sample', {**transcription_signature, 'start': sample_left, 'end': sample_right, 'language': forced},
                                lambda: recognize(sample_left, sample_right, forced))
                note_recovery(sample)
            language_conflict = (not forced and 3 <= end - start <= 10 and not sample.get('language_mixed')
                and transcript.get('detected_language') and sample.get('detected_language')
                and transcript['detected_language'] != sample['detected_language']
                and float(transcript.get('language_confidence', 0)) >= .9
                and float(sample.get('language_confidence', 0)) < .8)
            hypothesis = None
            if language_conflict:
                # Short performed voices can resemble a related language. A
                # bounded recognition retry may improve the displayed words,
                # but independent child LID is retained and still needs review.
                hypothesis_language = transcript['detected_language']
                hypothesis = _cache(cache, 'sample-hypothesis', {**transcription_signature,
                    'start': sample_left, 'end': sample_right, 'language': hypothesis_language},
                    lambda: recognize(sample_left, sample_right, hypothesis_language))
                tokens = lambda value: re.findall(r'\w+', value.casefold())
                parent_tokens = tokens(text_from_words(group))
                agreement = lambda value: SequenceMatcher(a=parent_tokens, b=tokens(value), autojunk=False).ratio()
                original = sample
                if (not hypothesis.get('transcription_recovery') and not hypothesis.get('language_mixed')
                        and not _recognized_language_conflict(hypothesis_language, hypothesis)
                        and agreement(hypothesis['text']) > agreement(original['text'])):
                    sample = {**original, 'text': hypothesis['text'], 'words': hypothesis['words'],
                              'transcript_source': 'surrounding-language hypothesis'}
                sample = {**sample, 'original_recognition': original,
                          'recognition_hypothesis': {**hypothesis, 'transcription_language': hypothesis_language}}
            measured_origin = start if end - start < 3 else sample_left / RATE
            measured_words = [{**word, 'start': measured_origin + word['start'], 'end': measured_origin + word['end']}
                              for word in sample['words']]
            text = sample['text']
            reasons = []
            recovery = sample.get('transcription_recovery') or transcript.get('transcription_recovery')
            if recovery and recovery['reason'] == 'uncovered_tail' and end <= left / RATE + recovery['start']:
                recovery = None
            if recovery:
                description = {'repeated_words': 'retried repeated words',
                    'uncovered_tail': 'retried the later speech in this sample',
                    'missing_timed_words': 'retried after finding speech without timed words'}[recovery['reason']]
                reasons.append(f'The recognizer {description}. Check the exact transcript against playback before accepting this sample.')
            if passage['speaker_id'] is None:
                reasons.append('Assign this sample to a persona after listening; speaker identity is unknown.')
            if recovered_from:
                reasons.append('This shorter phrase passed a new single-speaker check after a possible speaker change. Listen and assign the correct persona.')
            if passage.get('speaker_confidence') is not None and passage['speaker_confidence'] < .45:
                reasons.append('Speaker assignment is uncertain. Compare this sample with the other persona recordings.')
            clip_quality = quality(section)
            reasons.extend(clip_quality['warnings'])
            clip_events = [row for row in events if row['start'] < end and row['end'] > start]
            reasons.extend(row['reason'] for row in clip_events)
            if not text.strip():
                reasons.append('No reliable transcript was produced. Enter the exact spoken words before saving.')
            probability = float(sample.get('language_confidence', 0))
            language = forced or sample.get('detected_language')
            requested_conflict = _recognized_language_conflict(forced, sample)
            if requested_conflict:
                language = None
                reasons.append('The detected language differs from the selected language. Listen and confirm the spoken language and exact words.')
            if not forced and (end - start < 2.5 or len(re.findall(r'\w+', text)) < 3 or probability < float(options['language_confidence'])):
                language = None
                reasons.append('The sample language is uncertain or too short. Choose its language after listening.')
            if sample.get('language_mixed'):
                language = None
                reasons.append('Different languages may be present within this sample. Review or split at the actual language change.')
            elif sample.get('language_possible_switch'):
                language = None
                reasons.append('The speech ranges suggest a possible language change. Listen and confirm a single-language phrase.')
            if language_conflict:
                language = None
                reasons.append('This excerpt\'s language recognition conflicts with the surrounding passage. Compare the recognition hypotheses and confirm its words and language after listening.')
            if measured_words and sum(word.get('probability', 0) for word in measured_words) / len(measured_words) < .55:
                reasons.append('Some recognized words are uncertain. Compare the transcript with playback.')
            tokens = re.findall(r'\w+', text.casefold())
            if len(tokens) >= 8 and len(set(tokens)) <= len(tokens) / 4:
                reasons.append('Repeated transcription may be a recognition error. Check the exact words.')
            if end - start < 3:
                reasons.append('This excerpt is shorter than the recommended 3–10 second cloning reference.')
            if not speakers['overlap_available']:
                reasons.append('Overlapping voices could not be checked. Listen before accepting this sample.')
            if vocal_reference:
                reasons.append('Longer vocal take for music. Listen to the full passage before saving.')
            # Review evidence belongs to the actual excerpt. An uncertain
            # sound at the start of a long master must not demote every later
            # clean child; intersecting event reasons were collected above.
            state = 'needs_review' if reasons else 'suggested_clean'
            if intersects(start, end, overlaps):
                state = 'mixed'
                reasons.append('Simultaneous voices remain mixed and cannot be used as one voice.')
            if recovered_from:
                item_id = f'recovered-{len(recovered_candidates) + 1}'
            elif vocal_reference:
                item_id = f'vocal-reference-{len(vocal_references) + 1}'
            else:
                item_id = f'sample-{len(candidates) + 1}'
            item = {'id': item_id, 'passage_id': passage['id'],
                'parent_start': passage['start'], 'parent_end': passage['end'], 'start': start, 'end': end,
                'source_start': source_offset + start, 'source_end': source_offset + end,
                'speaker_id': None if recovered_from else passage['speaker_id'], 'text': text, 'words': measured_words,
                'speaker_support': None if recovered_from else support.get(passage['speaker_id']),
                'language_id': language, 'detected_language': sample.get('detected_language'),
                'language_confidence': probability, 'language_probabilities': sample.get('language_probabilities', []),
                'language_spans': [{**span, 'start': measured_origin + span['start'], 'end': measured_origin + span['end']}
                                   for span in sample.get('language_spans', [])],
                'language_mixed': bool(sample.get('language_mixed')),
                'language_possible_switch': bool(sample.get('language_possible_switch')),
                'phrase_boundaries': boundaries, 'requested_language': forced,
                'requested_language_conflict': requested_conflict, 'recognition_language': sample.get('recognition_language'),
                'language_context_conflict': bool(language_conflict),
                'voice_effects': any(row['kind'] == 'voice_effects' for row in clip_events),
                'event_evidence': [{key: row[key] for key in ('start', 'end', 'kind', 'status', 'score')} for row in clip_events],
                'transcript_source': sample.get('transcript_source', 'excerpt recognition'),
                **({'transcription_recovery': dict(recovery)} if recovery else {}),
                **({'original_recognition': sample['original_recognition'], 'recognition_hypothesis': sample['recognition_hypothesis']}
                   if hypothesis is not None else {}),
                'status': state, 'reasons': list(dict.fromkeys(reasons)), 'quality': clip_quality,
                'recommended': False, 'variant': 'original', 'selected': False,
                **({'recovered_from_candidate_id': recovered_from} if recovered_from else {}),
                **({'vocal_reference': True} if vocal_reference else {})}
            check_speakers = getattr(models, 'reference_speakers', None)
            if callable(check_speakers):
                # Global persona clustering and no-overlap are insufficient:
                # two people can alternate inside a single short VAD passage.
                local_speech = [(max(start, left) - start, min(end, right) - start)
                    for left, right in speech if min(end, right) > max(start, left)]
                purity_signature = {**speaker_signature,
                    'start': round(start * RATE), 'end': round(end * RATE),
                    'purity_code': purity_code}
                purity_started = time.perf_counter()
                _emit(progress, 'Checking reference speakers', completed=len(candidates), total=None)
                purity = _cache(cache, 'reference-speakers', purity_signature,
                    lambda: models.reference_speakers(section, local_speech))
                purity_seconds += time.perf_counter() - purity_started
                item['speaker_purity'] = purity
                if purity['status'] != 'single_speaker':
                    if recovered_from or vocal_reference:
                        continue
                    # Retain the clip and source timestamps for review, but do
                    # not recommend a mixed or unverified cloning reference.
                    if item['status'] != 'mixed':
                        item['status'] = 'needs_review'
                    item['reasons'] = list(dict.fromkeys([*item['reasons'],
                        ('Different voices were detected inside this excerpt. Choose one uninterrupted speaker phrase.'
                         if purity['status'] == 'multiple_speakers' else
                         'The single-speaker check is uncertain. Listen to every phrase before accepting this excerpt.')]))
                    if item['status'] != 'mixed' and recovery_attempts < 16:
                        proposals = recovery_word_groups(group, start, purity)[:16 - recovery_attempts]
                        group_queue.extend((proposal, item_id) for proposal in proposals)
                        recovery_attempts += len(proposals)
            evidence = candidate_evidence(item, group, speech)
            if unfinished_range_end(item, speech, duration, source_offset, source_duration):
                evidence['checks']['range_end_complete'] = False
                evidence['flags'].append({'code':'range_end_complete', 'reason':'The selected range ends during an uncertain final word. Extend the range or choose an earlier complete phrase.'})
                evidence['requires_review'] = True
            evidence['allow_voice_effects'] = bool(options.get('allow_voice_effects'))
            evidence['only_voice_effects_review'] = bool(options.get('allow_voice_effects') and clip_events
                and all(row['kind'] == 'voice_effects' and row['status'] == 'needs_review' for row in clip_events)
                and not evidence['requires_review']
                and set(item['reasons']).issubset({row['reason'] for row in clip_events}))
            item['analysis_evidence'] = evidence
            delivery_started = time.perf_counter()
            item['delivery_measurements'] = measure_delivery(item, passage, audio, RATE, speech, raw_events)
            delivery_seconds += time.perf_counter() - delivery_started
            if evidence['requires_review']:
                item['reasons'] = list(dict.fromkeys([*item['reasons'], *(flag['reason'] for flag in evidence['flags'])]))
                if item['status'] == 'suggested_clean':
                    item['status'] = 'needs_review'
            target = target_seconds if vocal_reference else short_target
            item['rank'] = round((100 if item['status'] == 'suggested_clean' else 20) + 10 * probability
                                 - abs(end - start - target) - 100 * clip_quality['clipped_fraction'], 3)
            if recovered_from:
                recovered_candidates.append(item)
            elif vocal_reference:
                if item['status'] != 'mixed' and clip_quality['clipped_fraction'] < .005 and evidence['checks']['phrase_boundary']:
                    vocal_references.append(item)
            else:
                candidates.append(item)
    candidates.extend(vocal_references[:max(0, 256 - len(candidates))])
    candidates.extend(recovered_candidates[:max(0, 256 - len(candidates))])
    if include_vocal and not any(item.get('vocal_reference') for item in candidates):
        warnings.append('No longer clean single-speaker take was found. Shorter samples are still available when detected. Try a longer uninterrupted passage from one person.')
    check_repeated_recordings(candidates, audio, RATE, cancelled)
    verification_started = time.perf_counter()
    verification = (_verify_finalist_transcripts(root, cache, signature, audio, candidates, models, options, progress, cancelled)
                    if adapters is None else {'status': 'not_requested', 'checked': 0})
    timings['finalist_transcription'] = time.perf_counter() - verification_started
    by_voice_language = defaultdict(list)
    for candidate in candidates:
        if candidate['status'] == 'suggested_clean':
            by_voice_language[(candidate['speaker_id'], candidate['language_id'])].append(candidate)
    for group in by_voice_language.values():
        max(group, key=reference_preference)['recommended'] = True
    _emit(progress, 'transcription', completed=len(passages), total=len(passages))
    timings['transcription'] = time.perf_counter() - transcription_started - delivery_seconds - purity_seconds - timings['finalist_transcription']
    timings['speaker_purity'] = purity_seconds
    delivery_started = time.perf_counter()
    scenes = source_delivery_scenes(raw_events, overlaps, source_offset)
    timings['delivery'] = delivery_seconds + time.perf_counter() - delivery_started
    timings['total'] = time.perf_counter() - overall_started
    return {'version': 1, 'duration': duration, 'sample_rate': native_rate, 'channels': channels,
        'source_offset': source_offset, 'source_sha256': digest, 'channel_analysis': channel, 'quality': source_quality,
        'waveform': peaks, 'speech_intervals': [{'start': a, 'end': b} for a, b in speech], 'gaps': gaps,
        'events': events, 'speakers': speakers['speakers'], 'speaker_turns': speakers['turns'], 'overlaps': overlaps,
        'delivery_scenes': scenes,
        'clean_regions': clean_regions, 'passages': passages, 'candidates': candidates, 'sentences': sentences,
        'unreferenced_fragments': unreferenced_fragments,
        'whole_source_clean': bool(speech) and not events and not overlaps,
        'extraction_summary': extraction_summary(duration, speech, passages, candidates, events, overlaps, unreferenced_fragments),
        'warnings': list(dict.fromkeys(warnings)), 'timings': timings, 'finalist_transcription': verification,
        'capabilities': {'speech': True, 'events': True, 'speakers': bool(speech), 'overlap': speakers['overlap_available'],
                         'delivery_context': True, 'repeated_transcript_check': True,
                         'speaker_purity': callable(getattr(models, 'reference_speakers', None)),
                         'transcription': True, 'per_sample_language': True, 'music_separation': False},
        'models': [{'id': identifier, 'assets': [{'sha256': item['sha256'], 'revision': item.get('revision')} for item in MODELS[identifier]['assets']]}
                   for identifier in (*required_models(options), *([verification['model']] if verification['checked'] else []))]}


def _cleanup_alignment(original, cleaned, probe_rate):
    """Check residual delay in independent windows after native compensation."""
    import numpy as np
    from scipy.signal import correlate, correlation_lags

    # Differencing suppresses slow hum and prevents its phase from choosing
    # the alignment when cleanup has substantially changed the noise floor.
    original, cleaned = np.diff(original), np.diff(cleaned)
    size = min(len(original), len(cleaned))
    width = min(size, max(probe_rate // 3, min(probe_rate, size // 3)))
    if width < probe_rate // 4 or abs(len(original) - len(cleaned)) > .08 * probe_rate:
        return 0, 0., False
    offsets = np.linspace(0, size - width, min(9, size // width), dtype=int)
    lags = correlation_lags(width, width, mode='full')
    search = np.abs(lags) <= round(.08 * probe_rate)
    evidence, confident = [], []
    for left in offsets:
        first, second = original[left:left+width], cleaned[left:left+width]
        amplitude = float(np.linalg.norm(first) * np.linalg.norm(second))
        if amplitude <= 1e-6:
            continue
        values = correlate(second, first, mode='full', method='fft')[search] / amplitude
        possible = lags[search]
        index = int(np.argmax(values))
        peak, lag = float(values[index]), int(possible[index])
        runner_up = float(np.max(values[np.abs(possible - lag) > round(.009 * probe_rate)]))
        evidence.append(peak)
        if peak >= .3 and peak - runner_up >= .03:
            confident.append((lag, peak))
    best = max(evidence, default=0.)
    if not confident:
        return 0, best, False
    offsets, reliability = zip(*confident)
    supported = len(confident) >= 2 or best >= .60 and len(evidence) == 1
    consistent = max(offsets) - min(offsets) <= round(.008 * probe_rate)
    return round(float(np.median(offsets))), float(np.median(reliability)), bool(supported and consistent)


def enhance(root, source_path, output_path, *, attenuation_limit_db=12., cpu_threads=2, asr_model='base', channel_policy=None,
            language=None, reviewed_text=None, progress=lambda *args: None, compare=True):
    import numpy as np
    import sherpa_onnx as sherpa
    import soundfile as sf
    if not model_ready(root, 'dpdfnet', verify_hash=True):
        raise RuntimeError('Install the optional DPDFNet cleanup model before enhancing a sample.')
    data, rate = sf.read(source_path, dtype='float32', always_2d=True)
    if not .3 <= len(data) / rate <= 30.01:
        raise ValueError('Light cleanup works on one selected sample of at most 30 seconds.')
    if channel_policy is None:
        mono, channel = mono_audio(data, rate)
    else:
        from .voice_import_pcm import apply_channel_policy
        mono, channel = apply_channel_policy(data, channel_policy), channel_policy
    config = sherpa.OfflineSpeechDenoiserConfig(model=sherpa.OfflineSpeechDenoiserModelConfig(
        dpdfnet=sherpa.OfflineSpeechDenoiserDpdfNetModelConfig(model=str(asset_paths(root, 'dpdfnet')['dpdfnet.onnx']),
                                                            attenuation_limit_db=max(1., min(30., float(attenuation_limit_db)))),
        num_threads=max(1, min(8, int(cpu_threads))), provider='cpu'))
    if not config.validate():
        raise RuntimeError('The installed CPU runtime does not support this cleanup model.')
    _emit(progress, 'enhance', progress=None)
    denoiser = sherpa.OfflineSpeechDenoiser(config)
    result = denoiser(mono, rate)
    enhanced = np.asarray(result.samples, dtype=np.float32)
    enhanced_rate = int(result.sample_rate)
    if enhanced_rate != 48000 or enhanced.ndim != 1 or not len(enhanced) or not np.isfinite(enhanced).all():
        raise RuntimeError('The local cleanup model returned invalid audio. Repair the cleanup tool and try again.')
    probe_rate = 2000
    original_low, enhanced_low = resample(mono, rate, probe_rate), resample(enhanced, enhanced_rate, probe_rate)
    lag, correlation, trustworthy = _cleanup_alignment(original_low, enhanced_low, probe_rate)
    offset = round(lag * enhanced_rate / probe_rate) if trustworthy else 0
    if offset > 0:
        enhanced = enhanced[offset:]
    elif offset < 0:
        enhanced = np.pad(enhanced, (-offset, 0))
    target_length = round(len(mono) * enhanced_rate / rate)
    enhanced = np.pad(enhanced[:target_length], (0, max(0, target_length - len(enhanced))))
    # One uniform digital gain preserves relative speech levels and avoids
    # hard saturation when the native model output overshoots full scale.
    peak = float(np.max(np.abs(enhanced)))
    gain = min(1., 10**(-1/20) / max(peak, 1e-8))
    pcm = np.rint(enhanced * gain * 32768.).astype(np.int16)
    enhanced = pcm.astype(np.float32) / 32768.
    before_rms, after_rms = float(np.sqrt(np.mean(mono ** 2))), float(np.sqrt(np.mean(enhanced ** 2)))
    comparison_gain = min(4., max(.25, before_rms / max(after_rms, 1e-8)))
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    if output_path.resolve() == Path(source_path).resolve():
        raise ValueError('Cleanup must create a new derivative and preserve the original.')
    sf.write(output_path, pcm, enhanced_rate, subtype='PCM_16')
    evidence, extra_warnings = {}, []
    if gain < 1.:
        evidence['clipping_prevention_gain_db'] = round(20. * math.log10(gain), 2)
    if compare and model_ready(root, 'yamnet', verify_hash=True):
        comparer = AcousticModels(root, {**DEFAULT_OPTIONS, 'cpu_threads': cpu_threads}, progress)
        previous_events, following_events = comparer.events(resample(mono, rate, RATE)), comparer.events(resample(enhanced, enhanced_rate, RATE))
        evidence['background_event_scores'] = {
            'before': {kind: max((row[kind] for row in previous_events), default=0) for kind in ('music', 'effects', 'crowd')},
            'after': {kind: max((row[kind] for row in following_events), default=0) for kind in ('music', 'effects', 'crowd')},
            'note': 'Acoustic evidence only. A lower score does not prove the reference is clean.'}
    if compare and model_ready(root, 'sherpa-diarization', verify_hash=True):
        paths = asset_paths(root, 'sherpa-diarization')
        config = sherpa.SpeakerEmbeddingExtractorConfig(model=str(paths['embedding.onnx']), provider='cpu', num_threads=max(1, min(8, cpu_threads)))
        extractor = sherpa.SpeakerEmbeddingExtractor(config)
        vectors = []
        for signal, source_rate in ((mono, rate), (enhanced, enhanced_rate)):
            stream = extractor.create_stream()
            stream.accept_waveform(sample_rate=RATE, waveform=resample(signal, source_rate, RATE))
            stream.input_finished()
            if not extractor.is_ready(stream):
                break
            vectors.append(np.asarray(extractor.compute(stream)))
        if len(vectors) == 2:
            denominator = float(np.linalg.norm(vectors[0]) * np.linalg.norm(vectors[1]))
            if denominator > 1e-8:
                similarity = float(np.dot(vectors[0], vectors[1]) / denominator)
                evidence['speaker_similarity'] = similarity
                if similarity < .6:
                    extra_warnings.append('Speaker embeddings changed after cleanup. Compare voice identity carefully.')
    if compare and asr_model in ('tiny','base','small') and model_ready(root, 'whisper-' + asr_model, verify_hash=True):
        comparer = AcousticModels(root, {**DEFAULT_OPTIONS, 'asr_model': asr_model, 'cpu_threads': cpu_threads}, progress)
        previous_text = comparer.transcribe(resample(mono, rate, RATE), language)
        following_text = comparer.transcribe(resample(enhanced, enhanced_rate, RATE), language)
        def canonical(text):
            return re.findall(r'\w+', text.casefold())
        before_words, after_words = canonical(previous_text['text']), canonical(following_text['text'])
        agrees = bool(before_words) and before_words == after_words
        evidence['transcript_comparison'] = {'before': previous_text['text'], 'after': following_text['text'],
                                              'same_words': agrees, 'model_id': 'whisper-' + asr_model}
        if reviewed_text:
            evidence['transcript_comparison'].update(reviewed_text=reviewed_text,
                before_matches_review=before_words == canonical(reviewed_text),
                after_matches_review=after_words == canonical(reviewed_text))
        if not agrees:
            extra_warnings.append('Recognition differs before and after cleanup. Check the exact spoken words; neither transcript is guaranteed correct.')
    elif compare:
        extra_warnings.append('Install the transcription model used for this import to compare words after cleanup.')
    _emit(progress, 'enhance', progress=100)
    return {'variant': 'enhanced', 'path': str(output_path), 'duration': len(enhanced) / enhanced_rate,
        'sample_rate': enhanced_rate, 'quality_before': quality(mono), 'quality_after': quality(enhanced),
        'comparison_gain': comparison_gain, 'delay_compensation_seconds': lag / probe_rate if trustworthy else None,
        'alignment_confidence': max(0., min(1., correlation)), 'timestamp_mapping_verified': trustworthy,
        'attenuation_limit_db': attenuation_limit_db, 'channel_analysis': channel,
        'evidence': evidence,
        'warnings': ['Cleanup can change the voice. Compare with the original before accepting.'] + extra_warnings +
                    ([] if trustworthy else ['The enhancement delay could not be measured confidently. Adjust boundaries against the original.'])}
