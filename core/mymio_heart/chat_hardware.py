"""GGUF device detection and policy shared by the isolated chat worker and Settings."""
from __future__ import annotations

import ctypes
from pathlib import Path

GPU_BACKENDS = {
    'cuda': ('NVIDIA CUDA', 'a CUDA-enabled GGUF runtime and a compatible NVIDIA driver'),
    'vulkan': ('Vulkan', 'a Vulkan-enabled GGUF runtime and a compatible AMD, Intel or NVIDIA graphics driver'),
    'hip': ('AMD HIP / ROCm', 'a HIP-enabled GGUF runtime and supported AMD hardware and drivers'),
    'sycl': ('Intel SYCL', 'a SYCL-enabled GGUF runtime and supported Intel graphics drivers'),
    'metal': ('Apple Metal', 'a Metal-enabled GGUF runtime and a compatible Apple device'),
}
DEVICES = ('auto', 'cpu', *GPU_BACKENDS)
_REGISTRY_BACKENDS = {'cuda': 'cuda', 'vulkan': 'vulkan', 'rocm': 'hip', 'hip': 'hip', 'sycl': 'sycl', 'metal': 'metal'}
_GGML_LIBRARIES = ('ggml.dll', 'ggml-base.dll', 'libggml.so', 'libggml-base.so', 'libggml.dylib', 'libggml-base.dylib')
# Public ggml_backend_dev_type values for dedicated and integrated GPUs.
_GPU_TYPES = (1, 2)


def gpu_layer_limit(value):
    if type(value) is not int or not -1 <= value <= 128:
        raise ValueError('Choose all GPU layers, no GPU layers or a count from 1 to 128.')
    return value


def requested_device(preference, global_device):
    return 'cpu' if preference == 'auto' and global_device == 'cpu' else preference


def _device_functions(library):
    """Use the GGML C registry rather than guessing from the installed GPU."""
    native = library.llama_cpp._lib
    handles = [native]
    folder = Path(native._name).resolve().parent
    for name in _GGML_LIBRARIES:
        path = folder / name
        if path.is_file():
            try:
                handles.append(ctypes.CDLL(str(path)))
            except OSError:
                continue

    def find(name, result, *arguments):
        symbol = 'ggml_backend_' + name
        for handle in handles:
            function = getattr(handle, symbol, None)
            if function is not None:
                function.argtypes, function.restype = list(arguments), result
                return function
        raise AttributeError(symbol)

    pointer, string = ctypes.c_void_p, ctypes.c_char_p
    return (
        find('dev_count', ctypes.c_size_t), find('dev_get', pointer, ctypes.c_size_t),
        find('dev_type', ctypes.c_int, pointer), find('dev_name', string, pointer),
        find('dev_description', string, pointer), find('dev_backend_reg', pointer, pointer),
        find('reg_name', string, pointer),
    )


def native_devices(library):
    """Inspect the driver-visible devices without loading any model weights."""
    # llama.cpp can register the installed backends when queried for offload.
    offload = library.llama_supports_gpu_offload()
    try:
        count, get, kind, name, description, registry, registry_name = _device_functions(library)
    except (AttributeError, OSError, TypeError):
        return {'cpu_name': None, 'gpus': [], 'registry_available': False, 'offload': bool(offload)}

    def decode(value):
        return (value or b'').decode('utf-8', 'replace').strip()[:160]

    cpu_name, gpus = None, []
    for index in range(min(count(), 32)):
        device = get(index)
        if not device:
            continue
        device_type = kind(device)
        if device_type == 0:
            cpu_name = cpu_name or decode(description(device))
        if device_type in _GPU_TYPES:
            registration = registry(device)
            backend = _REGISTRY_BACKENDS.get(decode(registry_name(registration)).lower()) if registration else None
            gpus.append({'id': backend, 'name': decode(name(device)), 'description': decode(description(device))})
    return {'cpu_name': cpu_name, 'gpus': gpus, 'registry_available': True, 'offload': bool(offload)}


def available_backend_ids(detected):
    """The high-level loader can select a layer count, but cannot filter backend families."""
    families = {item['id'] for item in detected['gpus']}
    return families if detected['offload'] and len(families) == 1 and None not in families else set()


def unavailable_reason(device, detected):
    if not detected['registry_available'] and detected['offload']:
        return 'The installed GGUF runtime cannot identify its GPU backend. Use CPU or a runtime that exposes the local graphics device.'
    families = {item['id'] for item in detected['gpus']}
    if len(families) > 1 and device in families | {'auto'}:
        return 'The installed GGUF runtime reports multiple GPU backend families. Use CPU or a build with one GPU backend to control where models run.'
    if device == 'auto':
        return 'The installed GGUF runtime has no supported local GPU available. CPU is ready for local AI.'
    label, requirements = GPU_BACKENDS[device]
    return f'{label} is unavailable. Use CPU or install {requirements}.'


def resolve_device(device, layers, detected):
    if layers == 0:
        return 'cpu', 'GPU layers are set to zero. Local AI uses CPU.'
    if device == 'cpu':
        return 'cpu', None
    supported = available_backend_ids(detected)
    backend = next(iter(supported), None) if device == 'auto' else device if device in supported else None
    return (backend, None) if backend else ('cpu', unavailable_reason(device, detected))
