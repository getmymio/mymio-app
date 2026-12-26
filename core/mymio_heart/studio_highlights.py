"""On-demand highlight discovery from the recorded mix and picture."""
import array
import json
import math
import statistics
import sys
import tempfile
import wave
from bisect import bisect_left, bisect_right
from pathlib import Path

from .studio_video_media import AUDIO_CLOCK, LOCAL_INPUT
from .studio_voice_emotions import VOICE_CATEGORIES
from .voice_import_files import atomic_json
from .voice_import_models import model_ready
from .voice_import_runtime import runtime_installed, runtime_python
from .voice_import_source import ImportCancelled, MediaToolError, ffmpeg_tool, run_process

FRAME_BYTES = 64 * 36 * 3
CACHED_SCANS = 12
REACTIONS = {'laughter': 'Laughter', 'cheering': 'Cheering', 'applause': 'Applause',
             'projected': 'Raised voice', 'scream': 'Scream', 'chant': 'Chanting'}
PICTURE_CUES = frozenset({'Picture change', 'Sustained picture activity'})
AUDIO_CUES = frozenset({'Sound level jump', *REACTIONS.values(), *VOICE_CATEGORIES})
SENTENCE_END = tuple('.!?…。！？')


def picture_signals(path):
    def frame_delta(left, right):
        return sum(abs(a-b) for a, b in zip(left, right)) / (255 * FRAME_BYTES)

    changes = []
    reversals = set()
    with path.open('rb') as stream:
        previous = stream.read(FRAME_BYTES)
        earlier = None
        while len(frame := stream.read(FRAME_BYTES)) == FRAME_BYTES and len(previous) == FRAME_BYTES:
            delta = frame_delta(frame, previous)
            if earlier is not None and min(delta, changes[-1]) >= .09:
                if frame_delta(frame, earlier) < min(delta, changes[-1])*.25:
                    reversals.update((len(changes)-1, len(changes)))
            changes.append(delta)
            earlier, previous = previous, frame

    baseline = statistics.median(changes) if changes else 0
    hard = max(.13, baseline*1.8)
    activity = max(.045, baseline*1.65, baseline+.025)
    hits = []
    run = []

    def finish_run():
        if len(run) >= 3:
            middle = run[len(run)//2]
            magnitude = statistics.median(changes[i] for i in run)
            hits.append(((middle+1)/2, 'Sustained picture activity', min(.58, magnitude*3)))
        run.clear()

    for index, delta in enumerate(changes):
        if index not in reversals and delta >= hard:
            finish_run()
            hits.append(((index+1)/2, 'Picture change', delta))
        elif index not in reversals and delta >= activity:
            run.append(index)
        else:
            finish_run()
    finish_run()
    return hits


def audio_signals(path):
    levels = []
    with wave.open(str(path)) as stream:
        while chunk := stream.readframes(stream.getframerate()//2):
            pcm = array.array('h', chunk)
            if sys.byteorder != 'little':
                pcm.byteswap()
            samples = pcm[::4]
            rms = math.sqrt(sum(x*x for x in samples) / len(samples))
            levels.append(20*math.log10(max(1., rms)/32768))
    hits = []
    for i in range(2, len(levels)):
        before = statistics.median(levels[max(0, i-12):i])
        rise = levels[i] - before
        if levels[i] >= -32 and rise >= 9 and levels[i]-levels[i-1] >= 3:
            hits.append((i/2, 'Sound level jump', min(1., rise/35)))
    return hits


def select_moments(hits, start, end, *, full=False):
    # Keep genuine support from different cues but don't count 20 frames of
    # the same flash as 20 independent reasons to recommend a clip.
    bins = {}
    for offset, label, strength in hits:
        if not 0 <= offset < end-start:
            continue
        bucket = bins.setdefault(int(offset/2), {})
        if label not in bucket or strength > bucket[label][0]:
            bucket[label] = (strength, offset)
    ranked = []
    for index, labels in bins.items():
        strongest = max(labels, key=lambda label: labels[label][0])
        strength, peak = labels[strongest]
        nearby = {strongest}
        for neighbor in (index-1, index, index+1):
            nearby.update(key for key, (_, t) in bins.get(neighbor, {}).items() if abs(t-peak) <= 2)
        ordered = sorted(nearby, key=lambda label: (label not in REACTIONS.values(), label != strongest, label))
        ranked.append((strength + evidence_weight(nearby), peak, ordered))
    chosen = []
    for _, peak, labels in sorted(ranked, key=lambda row: (-row[0], row[1])):
        timestamp = round(min(end, start+peak), 3)
        if full or all(abs(timestamp-other['time']) >= 8 for other in chosen):
            chosen.append({'time': timestamp, 'evidence': labels})
        if not full and len(chosen) == 8:
            break
    return chosen


def evidence_weight(labels):
    labels = set(labels)
    # A volume jump, cheer and scream are all measured on the same track.
    # Corroboration comes from the picture and the audio independently.
    return (.4*bool(labels & PICTURE_CUES and labels & AUDIO_CUES)
            + .22*bool(labels.intersection(REACTIONS.values())))


def speech_boundaries(cues):
    """Return timed words (or whole untimed cues) and useful places between them."""
    protected = []
    edges = {}

    def add(time, importance):
        edges[time] = max(importance, edges.get(time, 0.))

    for cue in cues:
        words = [w for w in cue.get('words') or [] if w['end'] > w['start'] and w['text'].strip()]
        protected.extend((w['start'], w['end']) for w in words or [cue])
        add(cue['start'], .75)
        add(cue['end'], 1.1 if cue['text'].rstrip(' "\u201d\u2019)]').endswith(SENTENCE_END) else .75)
        for left, right in zip(words, words[1:]):
            gap = right['start']-left['end']
            if gap >= 0:
                add((left['end']+right['start'])/2, .6 if gap >= .16 else .14)
    merged = []
    for start, end in sorted(protected):
        if merged and start < merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    starts = [start for start, _ in merged]

    def safe(point):
        index = bisect_left(starts, point)-1
        return index < 0 or point >= merged[index][1]

    points = sorted(time for time in edges if safe(time))
    return points, edges, safe


def event_range(peak, low, high, target, boundaries):
    points, edges, safe = boundaries
    preferred = max(low, min(high-target, peak-target*.68))
    max_start = peak-min(.35, (peak-low)*.5)
    earliest_start = max(low, peak-target+.1)
    minimum = min(4., target, high-low)
    if high-low < .1 or earliest_start > max_start:
        return None
    rough = (low, preferred)
    choices = [point for point in rough if earliest_start <= point <= max_start and safe(point)]
    choices.extend(points[bisect_left(points, earliest_start):bisect_right(points, max_start)])
    best = None
    best_score = -math.inf
    for start in choices:
        deadline = min(high, start+target)
        first_end = max(peak+min(.3, (high-peak)*.5), start+minimum, deadline-2.)
        if first_end > deadline:
            continue
        ends = points[bisect_left(points, first_end):bisect_right(points, deadline)]
        if safe(deadline):
            ends.append(deadline)
        for end in ends:
            score = (edges.get(start, 0.) + edges.get(end, 0.)
                     - .36*abs(start-preferred) - .72*(min(high-low, target)-(end-start)))
            if score > best_score:
                best, best_score = (start, end), score
    return best


def spoken_passages(cues, target):
    groups = []
    for cue in cues:
        if cue['end']-cue['start'] > target:
            continue
        if groups:
            start, end, message = groups[-1]
            if (cue['start']-end < .55 and cue['end']-start <= target
                    and not message.rstrip(' "\u201d\u2019)]').endswith(SENTENCE_END)):
                groups[-1] = (start, max(end, cue['end']), message+' '+cue['text'])
                continue
        groups.append((cue['start'], cue['end'], cue['text']))
    eligible = [group for group in groups if group[1]-group[0] >= .3]
    return sorted(eligible, key=lambda group: (not group[2].rstrip(' "\u201d\u2019)]').endswith(SENTENCE_END),
                                               -min(group[1]-group[0], target*.7), group[0]))


def plan_clips(moments, cues, start, end, target, count):
    """Propose distinct cuts in recommendation order, within the selected range and duration limit."""
    if count <= 0 or target < .1 or end <= start:
        return []
    cues = [cue for cue in sorted(cues, key=lambda value: value['start'])
            if cue['end'] > start and cue['start'] < end and cue['text'].strip()]
    boundaries = speech_boundaries(cues)
    chosen = []
    ranked = sorted(enumerate(moments), key=lambda pair: (-evidence_weight(pair[1]['evidence']), pair[0]))
    for _, moment in ranked:
        peak = moment['time']
        if not start <= peak < end or any(clip['start'] <= peak < clip['end'] for clip in chosen):
            continue
        low = max((clip['end'] for clip in chosen if clip['end'] <= peak), default=start)
        high = min((clip['start'] for clip in chosen if clip['start'] > peak), default=end)
        clipped = event_range(peak, low, high, target, boundaries)
        if clipped is None:
            continue
        first, last = clipped
        evidence = moment['evidence']
        speech = any(cue['start'] < last and cue['end'] > first for cue in cues)
        reason = 'Suggested around ' + ', '.join(evidence).lower() + '.'
        if speech:
            reason += ' The cut boundaries follow the available speech timing.'
        chosen.append({'start': first, 'end': last, 'title': ' + '.join(evidence[:2])[:110],
                       'reason': reason, 'evidence': evidence})
        if len(chosen) >= count:
            break

    if not chosen:
        for first, last, message in spoken_passages(cues, target):
            if first < start or last > end or not all(boundaries[2](edge) for edge in (first, last)):
                continue
            if any(first < clip['end'] and last > clip['start'] for clip in chosen):
                continue
            title = message if len(message) <= 88 else message[:85].rsplit(' ', 1)[0] + '\u2026'
            chosen.append({'start': first, 'end': last, 'title': title,
                           'reason': 'Suggested from a spoken passage in the transcript.',
                           'evidence': ['Spoken passage']})
            if len(chosen) >= count:
                break
    return chosen


def voice_emotion_ready(store):
    return runtime_installed(store) and all(
        model_ready(store.root, name, verify_hash=True) for name in ('silero-vad', 'distilhubert-ser'))


def _voice_moments(items, start, end):
    # Keep each voice segment's own timing. Nearby picture cuts can be
    # stronger than voice evidence and would otherwise move the vocal peak.
    moments = []
    for row in items:
        label = row['label']
        left, right = row['start'], row['end']
        strength = row['strength']
        if label not in VOICE_CATEGORIES or not (0 <= left < right <= end-start+.001 and 0 <= strength <= 1):
            raise ValueError('Invalid voice expression segment.')
        marker = dict(start=round(start + left, 3), end=round(min(end, start + right), 3),
                      label=label, strength=strength)
        moments.append(dict(time=round(start + (left+right)/2, 3), evidence=[label], voice_emotions=[marker]))
    return moments


def scan(store, folder, meta, start, end, reactions, stop, report, audio_track=0, *, full=False):
    if stop.is_set():
        raise ImportCancelled()
    sound_model = reactions and meta['has_audio'] and runtime_installed(store) and model_ready(store.root, 'yamnet', verify_hash=True)
    check_voice = full and reactions and meta['has_audio']
    voice_model = check_voice and voice_emotion_ready(store)
    cache = folder / ('clip-signals.json' if full else 'highlight-scan.json')
    keep = 36 if full else CACHED_SCANS
    key = [6 if full else 4, start, end, bool(sound_model), reactions, audio_track]
    if full:
        key.append(bool(voice_model))
    entries = []
    try:
        saved = json.loads(cache.read_text('utf-8'))
        if isinstance(saved, dict) and isinstance(saved.get('entries'), list):
            entries = [entry for entry in saved['entries'][:keep]
                       if isinstance(entry, dict) and isinstance(entry.get('result'), dict)]
    except (ValueError, OSError):
        pass
    for entry in entries:
        if entry.get('key') == key:
            return entry['result']
    methods = ['Picture activity']
    notices = []
    with tempfile.TemporaryDirectory(dir=folder, prefix='highlights-') as temporary:
        work = Path(temporary)
        images, wav = work/'frames.rgb', work/'mix.wav'
        seconds = end-start
        report(2, 'Sampling the picture and sound from the selected range.')
        command = [ffmpeg_tool('ffmpeg'), '-hide_banner', '-v', 'error', '-nostdin', '-progress', 'pipe:1',
                   '-filter_threads', '1', '-threads', '2', '-ss', str(start), '-t', str(seconds), *LOCAL_INPUT, '-i', folder/'source.media',
                   '-map', '0:V:0', '-an', '-vf', 'fps=2:start_time=0,scale=64:36:flags=area', '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', images]
        if meta['has_audio']:
            command.extend(['-map', f'0:a:{audio_track}', '-vn', '-af', AUDIO_CLOCK, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav])
        run_process(command, cancel=stop, timeout=max(90, seconds*2),
                    ffmpeg_elapsed=lambda t: report(3+36*min(1, t/seconds), 'Sampling the picture and sound from the selected range.'))
        hits = picture_signals(images)
        if meta['has_audio']:
            methods.append('Sound level')
            hits.extend(audio_signals(wav))
        voice_start = 65 if sound_model else 40
        sound_end = voice_start if voice_model else 95
        if sound_model:
            report(40, 'Listening for reactions with local YAMNet.')
            result = work/'reactions.json'
            try:
                run_process([runtime_python(store), '-u', '-m', 'mymio_heart.studio_sound_worker', store.root, wav, result],
                            cancel=stop, timeout=max(120, seconds*2), progress=lambda p:
                            report(40+(sound_end-40)*min(1, p.get('completed', 0)/max(1, p.get('total', 1))), 'Listening for reactions with local YAMNet.'))
                for item in json.loads(result.read_text('utf-8')):
                    if item['kind'] in REACTIONS:
                        hits.append((item['start'], REACTIONS[item['kind']], .65 if item.get('brief') else .85))
                methods.append('YAMNet')
            except (MediaToolError, OSError, ValueError, TimeoutError):
                notices.append('YAMNet could not finish. Picture and sound-level results are available. Repair the sound-event tools in My Voices or retry.')
        elif reactions and meta['has_audio']:
            notices.append('For laughter, cheering and applause labels, install YAMNet in My Voices under Add voice → YouTube / media.')
        voices = []
        if voice_model:
            def progress(row):
                speech = row.get('stage') == 'speech'
                fraction = min(1, row.get('completed', 0) / max(1, row.get('total', 1)))
                done = fraction*.15 if speech else .15 + fraction*.85
                report(voice_start + done*(95-voice_start),
                       'Locating speech on the selected track.' if speech else 'Checking vocal tone and energy.')

            progress({'stage': 'speech'})
            voice_file = work/'expression.json'
            try:
                run_process([runtime_python(store), '-u', '-m', 'mymio_heart.studio_voice_emotions',
                             store.root, wav, voice_file], cancel=stop, timeout=max(120, seconds*2), progress=progress)
                voices = _voice_moments(json.loads(voice_file.read_text('utf-8')), start, end)
                methods.append('Voice expression')
            except (MediaToolError, OSError, ValueError, TimeoutError, KeyError, TypeError):
                notices.append('Voice expression analysis could not finish. Check the local voice tools and retry. Other signals are still available.')
        elif check_voice:
            notices.append('Install voice expression and speech detection to find happy or excited voices.')
        report(97, 'Grouping nearby cues into moments to preview.')
        result = {'start': start, 'end': end, 'moments': select_moments(hits, start, end, full=full) + voices,
                  'methods': methods, 'notice': ' '.join(notices)}
    if (not sound_model or 'YAMNet' in methods) and (not voice_model or 'Voice expression' in methods):
        atomic_json(cache, {'entries': [{'key': key, 'result': result}, *entries[:keep-1]]}, indent=None)
    return result
