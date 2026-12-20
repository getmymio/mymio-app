"""Read the local Fish installation and current ability to start speech."""
from . import fish_assets, vulkan_backend
from .fish_backend import LOW_MEMORY_MESSAGE, MINIMUM_FREE_HOST_BYTES


def runtime_readiness(store, engine=None, *, refresh_devices=False):
    status = fish_assets.status(store, refresh_devices=True) if refresh_devices else fish_assets.status(store)
    if not status['available']:
        return {**status, 'installed': False, 'resident': False, 'can_start': False,
                'readiness_state': 'unavailable', 'memory_message': None, 'available_memory_bytes': None,
                'minimum_free_memory_bytes': MINIMUM_FREE_HOST_BYTES}

    snapshot = getattr(engine, 'memory_status', None)
    memory = snapshot() if callable(snapshot) else {}
    worker = memory.get('native_worker') or {}
    fish_loaded = memory.get('checkpoint_id') == fish_assets.CHECKPOINT_ID
    fish_running = memory.get('backend_requested') == 'fish_drama3' and worker.get('running')
    same_backend = worker.get('backend') in (None, status.get('backend'))
    same_device = worker.get('device_index') in (None, status.get('device_index'))
    resident = bool(fish_loaded and same_backend and same_device)
    free = vulkan_backend.available_host_bytes()
    message = None
    if resident or (free is not None and free >= MINIMUM_FREE_HOST_BYTES):
        state, can_start = 'ready', True
    elif fish_running and same_backend and same_device:
        # The owned worker passed its cold-start guard before loading assets.
        state, can_start = 'starting', True
    elif free is None:
        state, can_start = 'memory_unknown', None
    elif memory.get('checkpoint_id') or worker.get('running'):
        state, can_start = 'release_other_model', None
        message = ('Fish Audio Drama 3 needs about 6 GB of free system memory to start. Mymio will release '
                   'the current speech worker and check again when you render.')
    else:
        state, can_start = 'low_memory', False
        message = LOW_MEMORY_MESSAGE

    return {**status, 'installed': True, 'resident': resident, 'can_start': can_start,
            'readiness_state': state, 'memory_message': message, 'available_memory_bytes': free,
            'minimum_free_memory_bytes': MINIMUM_FREE_HOST_BYTES}
