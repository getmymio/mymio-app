"""Optional offline checks of an import preview after rendering releases the engine."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from .audio_hardware import threads_for
from .live_audio import owned_render_id
from .observability import get_observer, operation
from .request_receipts import owned_thread
from .voice_import_files import atomic_json
from .voice_import_source import ImportCancelled, MediaToolError, cooperative_media_pause, run_process


def _run(manager, folder, generated, reference, text, language, checkpoint_id, cancel, progress):
    path = Path(folder)
    request_file, result_file = path / 'request.json', path / 'result.json'
    with cooperative_media_pause(path, manager.application.state.engine_access.locked) as (pause, pause_status):
        atomic_json(request_file, {'action': 'evaluate_clone', 'store_root': str(manager.store.root),
            'generated_path': str(generated), 'reference_path': str(reference), 'expected_text': text,
            'language': language, 'pause_file': pause, 'options': {
                'cpu_threads': threads_for(manager.store, import_limit=2), 'checkpoint_id': checkpoint_id}})
        run_process([str(manager.python()), '-X', 'utf8', '-m', 'mymio_heart.voice_import_worker',
                     '--request', str(request_file), '--output', str(result_file)], timeout=150, cancel=cancel,
                    progress=progress, pause_status=pause_status)
    if not result_file.is_file() or result_file.stat().st_size > 1024 * 1024:
        raise ValueError('The preview check returned an incomplete result.')
    result = json.loads(result_file.read_text('utf-8'))
    return {'status': 'complete', 'recognition': result['recognition'], 'speaker': result['speaker'],
            'signal': result['signal'], 'flags': result['flags']}


async def measure_import_preview(manager, folder, result, reference, text, language, cancel):
    from .voice_import_models import model_ready
    from .vulkan_backend import available_host_bytes
    store = manager.store
    audio_id = owned_render_id(result)
    if not audio_id:
        return {'status': 'unavailable', 'message': 'This speech engine did not return a WAV for the local check.'}
    generated = store.file('audio', audio_id, 'wav')
    stages = {'evaluate_speech': 'Measuring speech and pauses', 'evaluate_transcript': 'Checking the spoken words',
              'evaluate_speaker': 'Comparing the reference and generated audio', 'Waiting for live speech': 'Waiting for live speech'}
    try:
        with operation(store, 'analysis', 'Private clone checks') as operation_id:
            observer = get_observer(store)
            observer.update(operation_id, stage='Waiting for the local analysis worker')
            async with manager.slots:
                await manager._wait_idle(cancel)
                if cancel.is_set():
                    raise ImportCancelled()
                available = available_host_bytes()
                if available is not None and available < 1024**3:
                    return {'status': 'unavailable', 'message': 'Free about 1 GB of memory to check the generated speech.'}
                if not all(model_ready(store.root, identifier) for identifier in ('silero-vad', 'whisper-base', 'sherpa-diarization')):
                    return {'status': 'unavailable', 'message': 'Install Whisper Base and the standard CPU import tools to check generated speech.'}
                with TemporaryDirectory(prefix='measure-', dir=folder) as work:
                    return await owned_thread(_run, manager, work, generated, reference, text, language, result.get('checkpoint_id'), cancel,
                        lambda event: observer.update(operation_id, stage=stages.get(event['stage'], 'Checking generated speech')))
    except ImportCancelled:
        raise
    except MediaToolError as error:
        return {'status': 'unavailable', 'message': str(error)}
    except (KeyError, OSError, ValueError, RuntimeError):
        return {'status': 'unavailable', 'message': 'The local audio check did not finish. You can listen to the generated WAV.'}
