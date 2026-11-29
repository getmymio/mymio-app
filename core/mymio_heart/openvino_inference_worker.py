"""Owned persistent inference child, run only in the prepared isolated tools.

Dynamic OpenVINO shapes are intentional: the pinned fork's static helper fixes
only its first shape and cannot serve changing text lengths safely.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import time
import traceback

from .openvino_backend import PROTOCOL, _read, _write, _unlink


def _progress_bridge(emit):
    def report(_store, stage, **options):
        emit(stage, **options)
    return report


def serve(config):
    directory = Path(config['directory']).resolve()
    variant = config['variant']
    session = config['session']
    if config.get('protocol') != PROTOCOL or config.get('shape_policy') != 'dynamic':
        raise ValueError('The owned OpenVINO worker configuration is incompatible.')
    from .openvino_trial_worker import force_local_cpu_loader, RuntimeStore, write_audio
    from .omnivoice_runtime import checkpoint_fingerprint
    from .engine import _render_clock, generate_worker_passage
    from omnivoice.cli.infer_openvino import install_openvino_forward
    import torch
    torch.set_num_threads(config['threads'])
    store = RuntimeStore(config['cache_root'], config['memory_settings'])
    store.root.mkdir(parents=True, exist_ok=True)
    active = {'request_id': None}
    def progress(stage, *, progress=None, progress_basis='unknown', eta_seconds=None, message=None, details=None):
        _write(directory/'progress.json', {'protocol': PROTOCOL, 'session': session, 'stage': stage,
            'request_id': active['request_id'], 'progress': progress, 'progress_basis': progress_basis,
            'eta_seconds': eta_seconds, 'details': details or {}})
    import mymio_heart.omnivoice_runtime as runtime
    runtime._report_stage = _progress_bridge(progress)
    progress('Loading isolated OpenVINO CPU speech')
    OmniVoice = force_local_cpu_loader()
    model = OmniVoice.from_pretrained(config['checkpoint']['path'], attn_implementation='sdpa')
    model._mymio_checkpoint_fingerprint = (*checkpoint_fingerprint(config['checkpoint']), ('openvino', variant['variant_id']))
    install_openvino_forward(model, ir_path=Path(variant['ir_path']), threads=config['threads'], static_reshape=False)
    _write(directory/'ready.json', {'protocol': PROTOCOL, 'session': session, 'pid': os.getpid(),
        'loaded': True, 'variant_id': variant['variant_id'], 'shape_policy': 'dynamic'})
    while True:
        requests = sorted(directory.glob('*.request.json'))
        for path in requests:
            identifier = path.name[:-len('.request.json')]
            if not re.fullmatch('[a-f0-9]{32}', identifier):
                raise ValueError('An owned request filename is invalid.')
            request = _read(path)
            if request.get('session') != session or request.get('request_id') != identifier or request.get('protocol') != PROTOCOL:
                raise ValueError('An owned request identity is invalid.')
            result = {'protocol': PROTOCOL, 'session': session, 'request_id': identifier, 'complete': False}
            active['request_id'] = identifier
            handles = []
            state = {'steps': request['controls'].get('num_step', 32), 'task': 0}
            def before(owner, args, kwargs):
                inputs = kwargs.get('input_ids', args[0] if args else None)
                if inputs is not state.get('inputs'):
                    state.update(inputs=inputs, completed=0, started=time.perf_counter(), task=state['task']+1)
            def after(owner, args, output):
                if output is None or not state.get('task'):
                    return
                state['completed'] += 1
                count, steps = state['completed'], state['steps']
                bounded = count <= steps
                elapsed = time.perf_counter()-state['started']
                progress('Generating OpenVINO speech', progress=100*count/steps if bounded else None,
                    progress_basis='diffusion_steps' if bounded else 'unknown',
                    eta_seconds=elapsed*(steps-count)/count if bounded else None,
                    details={'scope': 'stage', 'task_index': state['task'], 'completed_steps': count, 'total_steps': steps,
                        'eta_estimated': True, 'request_id': identifier})
            try:
                handles.append(model.register_forward_pre_hook(before, with_kwargs=True))
                handles.append(model.register_forward_hook(after, always_call=True))
                with _render_clock() as phases:
                    audio, rate = generate_worker_passage(model, request['reference'], request['text'], request['speed'], store,
                        request['controls'], receipt=result)
                receipt = write_audio(directory/(identifier+'.wav'), audio, rate)
                result.update(complete=True, sample_rate=rate, pcm=receipt, preparation_seconds=phases['preparation_seconds'],
                    prompt_cache_entries=len(getattr(model, '_mymio_prompt_cache', {})))
            except Exception as error:
                traceback.print_exc()
                result['message'] = str(error)[:250]
            finally:
                for handle in handles:
                    handle.remove()
                _write(directory/(identifier+'.result.json'), result)
                _unlink(path)
                active['request_id'] = None
        time.sleep(.05)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    args = parser.parse_args()
    path = Path(args.config).resolve()
    config = _read(path)
    if path.parent != Path(config['directory']).resolve() or path.name != 'worker.json':
        raise ValueError('The OpenVINO worker must use its owned configuration.')
    serve(config)


if __name__ == '__main__':
    main()
