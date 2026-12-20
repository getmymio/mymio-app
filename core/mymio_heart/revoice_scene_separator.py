"""Install and run Revoice's local soundtrack and overlapping-speaker models."""

from __future__ import annotations

from importlib.util import find_spec
from pathlib import Path
import hashlib
import json
import logging
import sys
from tempfile import NamedTemporaryFile
from urllib.error import URLError
from urllib.request import Request, urlopen

from .asset_integrity import FileVerifier
from .audio_hardware import worker_environment, worker_threads
from .voice_import_files import atomic_json
from .voice_import_source import MediaToolError, run_process

log = logging.getLogger(__name__)
_verifier = FileVerifier()
_runtime_dependencies = ('torch', 'safetensors', 'huggingface_hub', 'numpy', 'scipy', 'soundfile')

# Keep the exact upstream inference files with their licenses, excluding training
# and the other upstream model implementations. Weights load from SafeTensors.
_MODELS = {
    'scene': {
        'label': 'Soundtrack separation',
        'description': 'Separates dialogue, music and sound effects. Listen to each stem before using it.',
        'source': 'https://raw.githubusercontent.com/JusperLee/Dynamic-Band-Splitting/ff526463a58ee0278e7bd05c4b8bce112b743e34/',
        'weights': 'https://huggingface.co/JusperLee/DBS-TIGER-DnR/resolve/22da7d4cd3ea63f9365181008bff1c0d2ab6fb2b/',
        'roles': ('music', 'effects', 'dialogue'),
        'code': (
            ('LICENSE', 11358, 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'),
            ('dbs/hub.py', 550, 'b72a71a2d4502c5b3b0bb46d6c6e832c7a9dbaebb899281e17a2822389f3ec27'),
            ('dbs/models/tiger.py', 35725, '69bf7da246664dabb032378150538acaffd0c792071575f7bbd9e80567bfb04c'),
            ('dbs/modules/band_split.py', 2703, 'd403591ac872789cd8f306c77e35918a82756b65309c5795603f89e076edfbd4'),
            ('dbs/modules/dbs.py', 15949, '1423db1d953eb06f046cb2094fcd088f7f690e04aa129f4efd2bb426b964f242'),
        ),
        'assets': (
            ('config.json', 957, 'c7f7893323e78f9b99747a13090558a13c4f4b77383a38acb9979709fd04d1d8'),
            ('model.safetensors', 4111836, '3d8205743f2a6f5a6704f5d4104d7cf5bf7bf02dab2fd728da31f4c69225cadb'),
        ),
    },
    'speakers': {
        'label': 'Overlapping speaker separation',
        'description': 'Estimates two clean overlapping voices. Check their identities and listen for voice bleed.',
        'source': 'https://raw.githubusercontent.com/JusperLee/TIGER/9f18d4a10a7137e1ce8052cfb62215179f1287b6/',
        'weights': 'https://huggingface.co/JusperLee/TIGER-speech/resolve/f0340340b2d9bbf72074edf8c076dcab59a10ba2/',
        'roles': ('speaker', 'speaker'),
        'code': (
            ('LICENSE', 1072, 'edc64d62aa021be7612337d2ced140375f52e4fd064b2f9cf6e656913d01bfa6'),
            ('look2hear/models/tiger.py', 23531, 'a90ec403c5c024a1c6722a5143e0bd37bb642edec0e1506787ea212a65b287fe'),
            ('look2hear/models/base_model.py', 2905, 'bbdcdb2ba7c398f9bbbd17caffd7b9f5c3b5f2c6443ddb350b3e3162722a9945'),
            ('look2hear/layers/activations.py', 1283, 'bc3707fd81e8783007b1dfe7fd23f9cdde5fc5c087028a62e7c1415e70d3cfc1'),
            ('look2hear/layers/normalizations.py', 6228, '5d8305d3b45afde0ff635fd7ebd3fa31a92ff6047ed610a19b9090896cba73b9'),
        ),
        'assets': (
            ('config.json', 249, '1643c4e30cb97bc67024965aae13d631d44efdd304d8379cfd92143791017946'),
            ('model.safetensors', 3367352, '7e5fac7a9083c94b3a00c524f323188d4dd19ef09a54c29d1fec12ac114922db'),
        ),
    },
}


def _assets(mode):
    entry = _MODELS[mode]
    return [(name, base + name, size, sha) for base, files in
            ((entry['source'], entry['code']), (entry['weights'], entry['assets']))
            for name, size, sha in files]


def _folder(root, mode):
    return Path(root).resolve() / 'revoice' / 'audio-models' / mode


def _runtime_ready(mode):
    dependencies = _runtime_dependencies + (('einops',) if mode == 'scene' else ())
    return all(find_spec(dependency) is not None for dependency in dependencies)


def _assets_ready(folder, mode):
    assets = _assets(mode)
    try:
        receipt = json.loads((folder / 'installed.json').read_text('utf-8'))
    except (OSError, ValueError):
        return False
    return receipt == _receipt(assets) and all(
        _verifier.matches(folder / name, size, sha) for name, _url, size, sha in assets)


def _receipt(assets):
    return {'assets': {name: sha for name, _url, _size, sha in assets}}


def status(root):
    result = {}
    for mode, entry in _MODELS.items():
        runtime = _runtime_ready(mode)
        ready = runtime and _assets_ready(_folder(root, mode), mode)
        size = sum(asset[2] for asset in _assets(mode))
        if ready:
            message = entry['description']
        elif not runtime:
            message = 'Finish installing the Mymio speech runtime in Setup, then return to this tool.'
        else:
            message = f'Download this local tool ({size / 1_000_000:.1f} MB) once to use it offline.'
        result[mode] = {'ready': ready, 'installable': runtime, 'message': message, 'size_bytes': size}
    return result


def _download(url, path, size, sha, progress, stop):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        request = Request(url, headers={'User-Agent': 'Mymio-Revoice-Tools/1'})
        with urlopen(request, timeout=25) as response, NamedTemporaryFile(
                'wb', dir=path.parent, suffix='.part', delete=False) as output:
            temporary = Path(output.name)
            total, digest = 0, hashlib.sha256()
            while (packet := response.read(256 * 1024)):
                if stop.is_set():
                    raise InterruptedError('The audio tool download was cancelled.')
                total += len(packet)
                if total > size:
                    raise ValueError('The download exceeded the expected file size.')
                digest.update(packet)
                output.write(packet)
                progress(total)
        if total != size or digest.hexdigest() != sha:
            raise ValueError('The download did not pass verification. Retry the audio tool installation.')
        if stop.is_set():
            raise InterruptedError('The audio tool download was cancelled.')
        temporary.replace(path)
    except (URLError, TimeoutError) as error:
        raise ValueError('The audio tool download was interrupted. Check the connection and retry.') from error
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _worker(mode, folder, arguments, *, progress=None, stop, timeout, cpu_threads=None):
    python = Path(sys.executable)
    if python.name.lower() == 'pythonw.exe':
        python = python.with_name('python.exe')
    threads = worker_threads(cpu_threads)
    command = [python, '-I', '-B', Path(__file__).with_name('revoice_scene_worker.py').resolve(),
               mode, folder, threads, *arguments]
    try:
        run_process(command, cancel=stop, progress=progress, timeout=timeout,
                    env={**worker_environment(threads), 'HF_HUB_OFFLINE': '1', 'TOKENIZERS_PARALLELISM': 'false'})
    except MediaToolError as error:
        log.debug('Local %s worker failed: %s', mode, error.diagnostic_tail)
        raise ValueError(f'{_MODELS[mode]["label"]} could not run. Retry the tool on a shorter range or repair Mymio Setup.') from error
    except TimeoutError as error:
        raise ValueError(f'{_MODELS[mode]["label"]} timed out. Try a shorter selection.') from error


def install(root, mode, report, stop):
    if mode not in _MODELS:
        raise ValueError('Choose a listed Revoice audio tool.')
    if not _runtime_ready(mode):
        raise ValueError('Finish installing the Mymio speech runtime in Setup before downloading this tool.')
    folder = _folder(root, mode)
    assets = _assets(mode)
    if _assets_ready(folder, mode):
        report('verify', 100, 'The local audio tool is ready.')
        return status(root)[mode]
    total = sum(asset[2] for asset in assets)
    downloaded = 0
    for name, url, size, sha in assets:
        if stop.is_set():
            raise InterruptedError('The audio tool download was cancelled.')
        destination = folder / name
        if not _verifier.matches(destination, size, sha):
            _download(url, destination, size, sha,
                      lambda current: report('download', (downloaded + current) * 95 // total,
                                             f'Downloading {_MODELS[mode]["label"].lower()}.'), stop)
        downloaded += size
    report('verify', 95, 'Checking the local audio tool.')
    _worker(mode, folder, [], stop=stop, timeout=90)
    if stop.is_set():
        raise InterruptedError('The audio tool download was cancelled.')
    atomic_json(folder / 'installed.json', _receipt(assets))
    report('verify', 100, 'The local audio tool is ready.')
    return status(root)[mode]


def separate(root, mode, source, work, report, stop, *, cpu_threads=None):
    if mode not in _MODELS:
        raise ValueError('Choose a listed Revoice audio tool.')
    state = status(root)[mode]
    if not state['ready']:
        raise ValueError(state['message'])
    folder, work = _folder(root, mode), Path(work).resolve()
    work.mkdir(parents=True, exist_ok=True)
    name = _MODELS[mode]['label']
    report('separate', 0, f'Preparing {name.lower()} on this computer.')

    def progress(payload):
        if not isinstance(payload, dict):
            return
        window = payload.get('window')
        count = payload.get('count')
        if type(window) is int and type(count) is int and 0 < window <= count:
            report('separate', window * 98 // count, f'{name} ({window} of {count})')

    _worker(mode, folder, [Path(source).resolve(), work], progress=progress, stop=stop, timeout=3600,
            cpu_threads=cpu_threads)
    result = []
    for index, role in enumerate(_MODELS[mode]['roles']):
        path = work / f'native-{mode}-{index + 1}.wav'
        if not path.is_file():
            raise ValueError('The audio tool did not return all expected stems.')
        result.append((role, path))
    report('separate', 100, 'Separated audio is ready to preview.')
    return result
