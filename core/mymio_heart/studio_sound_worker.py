"""Run Studio's optional sound-event pass in the shared CPU media runtime."""
import json
from pathlib import Path
import sys
import wave


def reaction_markers(rows):
    from .voice_import_delivery import EVENT_CLASSES, SCENE_ONLY_CLASSES, source_delivery_scenes

    scenes = source_delivery_scenes(rows)
    # A half-second chuckle can be the payoff of a clip. Reference extraction
    # asks for longer sustained speech. For short reactions require a top label
    # and either strong evidence or support in the adjacent overlapping patch.
    for kind in ('laughter', 'cheering', 'applause', 'projected', 'scream'):
        classes = (EVENT_CLASSES | SCENE_ONLY_CLASSES)[kind]
        covered = [s for s in scenes if s['kind'] == kind]
        for index, row in enumerate(rows):
            score = row.get('delivery_'+kind, 0.)
            if score < .30 or not row['labels'] or row['labels'][0]['name'] not in classes:
                continue
            neighbors = rows[max(0, index-1):index] + rows[index+1:index+2]
            if score < .65 and not any(n.get('delivery_'+kind, 0.) >= .20 for n in neighbors):
                continue
            if any(s['start'] < row['end'] and row['start'] < s['end'] for s in covered):
                continue
            marker = {'kind': kind, 'start': row['start'], 'end': row['end'], 'brief': True}
            covered.append(marker)
            scenes.append(marker)
    return scenes


def main(root, wav, output):
    import numpy as np
    from .voice_import_analysis import AcousticModels
    from .voice_import_worker import background_progress

    with wave.open(wav) as audio:
        pcm = np.frombuffer(audio.readframes(audio.getnframes()), dtype='<i2').astype(np.float32) / 32768
    models = AcousticModels(root, {'cpu_threads': 2}, progress=background_progress({}))
    scenes = reaction_markers(models.events(pcm))
    Path(output).write_text(json.dumps(scenes, allow_nan=False), encoding='utf-8')


if __name__ == '__main__':
    main(*sys.argv[1:])
