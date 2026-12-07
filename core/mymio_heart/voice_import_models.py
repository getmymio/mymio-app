"""Pinned, CPU-only assets for voice import. Reading this module downloads nothing.

The YAMNet ONNX conversion retains the official TF-Hub network, with the
converter's source/provenance documented in its model card. All native inference
is isolated from OmniVoice's Torch environment.
"""
from __future__ import annotations

from pathlib import Path
from .asset_integrity import FileVerifier
from .language_codes import whisper_language_id

_verifier = FileVerifier()


def import_language(value):
    if value == 'auto':
        return value
    language = whisper_language_id(value)
    if language is None:
        raise ValueError('Choose Auto detect or a language supported by the local Whisper model.')
    return language


def _hf(repo, revision, filename, size, sha256, *, name=None):
    return {'name': name or filename, 'url': f'https://huggingface.co/{repo}/resolve/{revision}/{filename}',
            'repo': repo, 'revision': revision, 'filename': filename, 'size_bytes': size, 'sha256': sha256}


_TOKENIZER = ('tokenizer.json', 2203239, 'fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab')
_VOCAB = ('vocabulary.txt', 459861, '34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913')


def _whisper(size, revision, model_size, model_hash, config_size, config_hash):
    repo = f'Systran/faster-whisper-{size}'
    return {'id': f'whisper-{size}', 'name': f'Multilingual Whisper {size.title()}', 'role': 'transcription',
            'optional': size != 'base', 'license': 'MIT', 'source_url': f'https://huggingface.co/{repo}',
            'reason': {'tiny': 'Smallest CPU transcription option; review spelling carefully.',
                       'base': 'Larger multilingual CPU option for more reliable transcripts.',
                       'small': 'More memory and CPU time; optional accuracy comparison.'}[size],
            'assets': [_hf(repo, revision, 'model.bin', model_size, model_hash),
                       _hf(repo, revision, 'config.json', config_size, config_hash),
                       _hf(repo, revision, *_TOKENIZER), _hf(repo, revision, *_VOCAB)]}


MODELS = {
    'silero-vad': {'id': 'silero-vad', 'name': 'Silero speech and pause detection', 'role': 'speech',
        'optional': False, 'license': 'MIT', 'source_url': 'https://github.com/snakers4/silero-vad',
        'reason': 'Finds speech and pauses; does not identify music or speakers.',
        'assets': [{'name': 'silero_vad.onnx', 'filename': 'src/silero_vad/data/silero_vad.onnx',
            'url': 'https://raw.githubusercontent.com/snakers4/silero-vad/066409f3d9db45a30d21dfcbf9147826ffdd7052/src/silero_vad/data/silero_vad.onnx',
            'revision': '066409f3d9db45a30d21dfcbf9147826ffdd7052', 'size_bytes': 2327524,
            'sha256': '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3'}]},
    'yamnet': {'id': 'yamnet', 'name': 'YAMNet music and sound-event evidence', 'role': 'events',
        'optional': False, 'license': 'Apache-2.0 model; CC-BY-4.0 class labels', 'source_url': 'https://huggingface.co/audiomagic/yamnet-onnx',
        'reason': 'Local multi-label AudioSet scores; quiet or unusual background sounds may need review.',
        'assets': [_hf('audiomagic/yamnet-onnx', 'f25b741c2f0bdc6d7e6db24b5fddda23347dbafd', 'yamnet.onnx',
                      16093355, 'd3835ffbbd4a1bb3e777f0ca217b5007907f5171dd5d17c4236b95b2af8f908e'),
                   _hf('audiomagic/yamnet-onnx', 'f25b741c2f0bdc6d7e6db24b5fddda23347dbafd', 'yamnet_class_map.csv',
                      14096, 'cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2')]},
    'sherpa-diarization': {'id': 'sherpa-diarization', 'name': 'Local speaker turns and overlap evidence', 'role': 'speakers',
        'optional': False, 'license': 'MIT segmentation; Apache-2.0 speaker embeddings',
        'source_url': 'https://k2-fsa.github.io/sherpa/onnx/speaker-diarization/models.html',
        'reason': 'Stable anonymous speaker groups; unfamiliar voices and voice effects still need listening review.',
        'assets': [_hf('csukuangfj/sherpa-onnx-pyannote-segmentation-3-0', '9403a6902bb58e3d5ae8c7e77c3422de279db2e0',
                      'model.int8.onnx', 1540506, 'd582f4b4c6b48205de7e0643c57df0df5615a3c176189be3fc461e9d18827b5d', name='segmentation.int8.onnx'),
                   _hf('csukuangfj/speaker-embedding-models', '0743f301363dec56491a490f6d6cbc9d67f9a3bf',
                      'nemo_en_titanet_small.onnx', 40257283,
                      'ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e', name='embedding.onnx')]},
    'whisper-tiny': _whisper('tiny', 'd90ca5fe260221311c53c58e660288d3deb8d356', 75538270,
        'dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1', 2249,
        'a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8'),
    'whisper-base': _whisper('base', 'ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66', 145217532,
        'd01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9', 2309,
        '56a6d8110d311f19c8f0471e562832c7527f146b567275bfca59fcf7c184da9a'),
    'whisper-small': _whisper('small', '536b0662742c02347bc0e980a01041f333bce120', 483546902,
        '3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671', 2370,
        'b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828'),
    'dpdfnet': {'id': 'dpdfnet', 'name': 'DPDFNet light cleanup, 48 kHz', 'role': 'enhancement',
        'optional': True, 'license': 'Apache-2.0', 'source_url': 'https://github.com/ceva-ip/DPDFNet',
        'reason': 'Optional CPU noise suppression. Original audio is preserved; compare before accepting.',
        'assets': [_hf('Ceva-IP/DPDFNet', 'dd6818d00f50c836fed43a6243ebe49116de5964', 'onnx/dpdfnet2_48khz_hr.onnx',
                      10493337, '7f0575a5cec0ba4ffd8f8bd657e06d007e4ccdd955d76faab922b9d3291dc14b', name='dpdfnet.onnx')]},
}
BASELINE_MODELS = ('silero-vad', 'yamnet', 'sherpa-diarization', 'whisper-base')
VOCAL_REFERENCE_MIN_SECONDS, VOCAL_REFERENCE_MAX_SECONDS = 12, 25
DEFAULT_OPTIONS = {'language': 'auto', 'asr_model': 'base', 'music_sensitivity': .35,
    'contamination_margin': .2, 'reference_seconds': 8, 'sentence_seconds': 10,
    'speaker_backend': 'sherpa', 'allow_voice_effects': True, 'quality_mode': 'fast',
    'cpu_threads': 2, 'speaker_threshold': .55, 'language_confidence': .65}


def model_directory(root, identifier):
    if identifier not in MODELS:
        raise ValueError('Choose a listed local import model.')
    return Path(root) / 'voice-import' / 'models' / identifier


def asset_paths(root, identifier):
    folder = model_directory(root, identifier)
    return {asset['name']: folder / asset['name'] for asset in MODELS[identifier]['assets']}


def model_ready(root, identifier, *, verify_hash=False):
    folder = model_directory(root, identifier)
    for asset in MODELS[identifier]['assets']:
        path = folder / asset['name']
        if verify_hash:
            if not _verifier.matches(path, asset['size_bytes'], asset['sha256']):
                return False
            continue
        try:
            if not path.is_file() or path.stat().st_size != asset['size_bytes']:
                return False
        except OSError:
            return False
    return True


def catalog(root, *, verify_hash=True):
    return [{**{key: value for key, value in entry.items() if key != 'assets'},
             'size_bytes': sum(asset['size_bytes'] for asset in entry['assets']),
             'ready': model_ready(root, identifier, verify_hash=verify_hash)} for identifier, entry in MODELS.items()]


def required_models(options=None):
    options = {**DEFAULT_OPTIONS, **(options or {})}
    identifier = 'whisper-' + options['asr_model']
    if identifier not in MODELS or MODELS[identifier]['role'] != 'transcription':
        raise ValueError('Choose Tiny, Base or Small multilingual transcription.')
    return ('silero-vad', 'yamnet', 'sherpa-diarization', identifier)
