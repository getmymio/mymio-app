"""Owned CPU-only stages for the explicitly requested OpenVINO experiment.

The baseline runs in Mymio's interpreter; export/calibration/quantization/trial
run in the separate tool interpreter containing the pinned Apache-2.0 fork.
No stage imports or replaces packages in the production environment.
"""
from __future__ import annotations

import argparse
from contextlib import nullcontext
import hashlib
import json
import os
from pathlib import Path
import random
import sys
import threading
import time
import wave


class RuntimeStore:
    """Small private store bridge; native loader retains a weak reference."""
    def __init__(self, root, memory_settings):
        self.root = Path(root)
        self.data = {'model_memory_settings':memory_settings}
        self.lock = threading.RLock()
        self.processing_device = 'cpu'


def emit(stage, **details):
    print('MYMIO_PROGRESS ' + json.dumps({'stage': stage, **details}, ensure_ascii=True), flush=True)


def save(path, value):
    temporary = path.with_suffix(path.suffix + '.part')
    temporary.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2), 'utf-8')
    temporary.replace(path)


def sha(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def seed(value):
    import numpy as np
    import torch
    value = value % (2**32)
    torch.manual_seed(value)
    np.random.seed(value)
    random.seed(value)


def force_local_cpu_loader():
    """The fork scripts otherwise leave device/dtype/ASR choice implicit."""
    import torch
    from omnivoice import OmniVoice
    original = OmniVoice.from_pretrained
    def local(cls, model, *args, **kwargs):
        kwargs.update(device_map='cpu', dtype=torch.float32, load_asr=False, local_files_only=True)
        loaded = original(model, *args, **kwargs).to('cpu').eval()
        if getattr(loaded, 'llm', None) is not None:
            loaded.llm.config.use_cache = False
        return loaded
    OmniVoice.from_pretrained = classmethod(local)
    install_prompt_compatibility()
    return OmniVoice


def install_prompt_compatibility():
    """Adapt the pinned fork's older prompt API in this child process only."""
    import omnivoice
    import torch
    if hasattr(omnivoice, 'VoiceClonePrompt'):
        return
    from omnivoice.models.omnivoice import VoiceClonePrompt
    if set(VoiceClonePrompt.__dataclass_fields__) != {'ref_audio_tokens','ref_text','ref_rms'}:
        raise ValueError('The isolated fork prompt layout is not compatible with Mymio.')
    def save(self,path):
        torch.save({'format':'mymio-openvino-prompt-v1','ref_audio_tokens':self.ref_audio_tokens.detach().cpu(),
                    'ref_text':self.ref_text,'ref_rms':float(self.ref_rms)},path)
    def load(cls,path,map_location='cpu'):
        value=torch.load(path,map_location=map_location,weights_only=True)
        if not isinstance(value,dict) or set(value)!={'format','ref_audio_tokens','ref_text','ref_rms'} or value['format']!='mymio-openvino-prompt-v1':
            raise ValueError('This isolated reference cache has an incompatible format.')
        return cls(ref_audio_tokens=value['ref_audio_tokens'],ref_text=value['ref_text'],ref_rms=value['ref_rms'])
    VoiceClonePrompt.save=save
    VoiceClonePrompt.load=classmethod(load)
    omnivoice.VoiceClonePrompt=VoiceClonePrompt


def write_audio(path, wav, rate):
    from .engine import pcm_bytes
    from .studio_cue_cache import pcm_receipt
    partial = path.with_suffix('.wav.part')
    try:
        with wave.open(str(partial), 'wb') as output:
            output.setnchannels(1)
            output.setsampwidth(2)
            output.setframerate(int(rate))
            output.writeframes(pcm_bytes(wav))
        receipt = pcm_receipt(partial)
        partial.replace(path)
        return receipt
    finally:
        partial.unlink(missing_ok=True)


def measure(request, stage, generate, rate):
    """One untimed warm-up, then identical-seed measured calls on each backend."""
    root = Path(request['trial_root'])
    emit('Warming '+stage+' speech', progress=None)
    seed(request['seed'])
    started = time.perf_counter()
    generate()
    warmup = time.perf_counter()-started
    measurements = []
    audio = None
    for index in range(request['repetitions']):
        emit('Measuring '+stage+' speech', completed_items=index, total_items=request['repetitions'], progress=100*index/request['repetitions'])
        seed(request['seed'])
        started = time.perf_counter()
        audio = generate()
        elapsed = time.perf_counter()-started
        receipt = write_audio(root/(stage+'.wav'), audio, rate)
        measurements.append({'generation_seconds': elapsed, 'audio_seconds': receipt['duration'],
            'real_time_factor': elapsed/receipt['duration'], 'audio_sha256': receipt['sha256']})
    emit('Finished '+stage+' speech', completed_items=len(measurements), total_items=len(measurements), progress=100)
    return {'backend': stage, 'warmup_seconds': warmup, 'measurements': measurements,
        'mean_generation_seconds': sum(row['generation_seconds'] for row in measurements)/len(measurements),
        'mean_real_time_factor': sum(row['real_time_factor'] for row in measurements)/len(measurements),
        'audio': stage+'.wav', 'sample_rate': int(rate), 'warmup_excluded': True,
        'reference_sha256': request['reference_sha256'], 'expected_text': request['test_text'],
        'language': request['language'], 'seed': request['seed'], 'num_step': request['num_step'],
        'human_listening_required': True, 'identity_verified': False}


def baseline(request):
    from .omnivoice_runtime import load_model, generate_audio
    from .engine import native_generation_options
    root = Path(request['trial_root'])/'baseline-runtime'
    root.mkdir(exist_ok=True)
    store = RuntimeStore(root, request['memory_settings'])
    emit('Loading current Mymio PyTorch CPU baseline', progress=None)
    model = load_model(request['checkpoint'], 'cpu', store)
    controls = native_generation_options(request['generation'])
    def generate():
        wav, rate = generate_audio(model, request['reference'], request['test_text'], request['speed'], store, controls)
        if rate != int(model.sampling_rate):
            raise ValueError('The baseline changed its expected audio rate.')
        return wav
    return measure(request, 'baseline', generate, model.sampling_rate)


def fork_input(model, request, text, *, scope):
    """Use the same NFC, linebreak, language and prompt bridge as Mymio."""
    from .engine import native_generation_options
    from .omnivoice_runtime import prepare_text, reference_prompt
    root = Path(request['trial_root'])/(scope+'-runtime')
    root.mkdir(exist_ok=True)
    store = RuntimeStore(root, request['memory_settings'])
    controls = native_generation_options(request['generation'])
    controls.pop('seed', None)
    language = controls.pop('language_id', None) or request['language']
    spoken = prepare_text(text, language, controls)
    prompt = reference_prompt(model, request['reference'], store, controls.get('preprocess_prompt',True))
    return spoken, language, prompt, controls


def export(request):
    force_local_cpu_loader()
    from omnivoice.scripts import export_onnx
    output = Path(request['trial_root'])/'work/omnivoice-step.onnx'
    sys.argv = ['export_onnx', '--model', request['checkpoint']['path'], '--output', str(output), '--attn', 'sdpa']
    export_onnx.main()
    sidecar = output.with_suffix('.onnx_data')
    if not output.is_file() or not sidecar.is_file():
        raise ValueError('The ONNX graph or its required external weights are missing.')
    return {'graph': str(output.name), 'graph_sha256': sha(output), 'weights_bytes': sidecar.stat().st_size}


def calibrate(request):
    import torch
    from omnivoice.scripts.capture_calibration import install_capture_hook, restore_forward
    OmniVoice = force_local_cpu_loader()
    model = OmniVoice.from_pretrained(request['checkpoint']['path'], attn_implementation='sdpa')
    root = Path(request['trial_root'])
    destination = root/'work/calibration'
    destination.mkdir(parents=True, exist_ok=True)
    count = 0
    for index, text in enumerate(request['calibration_prompts']):
        emit('Capturing selected-language calibration', completed_items=index, total_items=len(request['calibration_prompts']),
             progress=100*index/len(request['calibration_prompts']))
        directory = root/'work/raw-calibration'/f'{index:02d}'
        directory.mkdir(parents=True, exist_ok=True)
        tag = request['language']+f'-{index:02d}'
        install_capture_hook(model, out_dir=directory, tag=tag)
        seed(request['seed']+index)
        spoken,language,prompt,controls = fork_input(model, request, text, scope='calibration')
        controls['num_step'] = request['calibration_steps']
        try:
            with torch.inference_mode():
                model.generate(text=spoken, language=language, voice_clone_prompt=prompt,
                    speed=request['speed'], **controls)
        finally:
            restore_forward(model)
        files = sorted(directory.glob('*.npz'))
        needed = request['calibration_steps']
        if len(files) < needed:
            raise ValueError('Calibration did not capture every requested diffusion pass for this prompt.')
        # A long prompt can produce several native chunks. Select evenly from
        # each prompt rather than letting early long prompts consume all slots.
        for number in range(needed):
            selected = files[min(len(files)-1, int((number+.5)*len(files)/needed))]
            os.link(selected, destination/f'{tag}_{number:04d}.npz')
            count += 1
    expected = len(request['calibration_prompts'])*request['calibration_steps']
    if count != expected or count < 160:
        raise ValueError('At least 160 balanced selected-language calibration samples are required.')
    emit('Calibration captured', completed_items=len(request['calibration_prompts']), total_items=len(request['calibration_prompts']), progress=100)
    return {'samples': count, 'prompts': len(request['calibration_prompts']), 'passes_per_prompt': request['calibration_steps'],
        'language': request['language'], 'prompt_sha256': hashlib.sha256(json.dumps(request['calibration_prompts'],ensure_ascii=False).encode('utf-8')).hexdigest()}


def quantize(request):
    from omnivoice.scripts import quantize_openvino
    root = Path(request['trial_root'])
    output = root/'work/openvino/omnivoice-step-int8.xml'
    sys.argv = ['quantize_openvino', '--onnx', str(root/'work/omnivoice-step.onnx'), '--calibration_dir', str(root/'work/calibration'),
        '--output', str(output), '--max_samples', str(len(request['calibration_prompts'])*request['calibration_steps']),
        '--exclude', '/audio_heads/MatMul', '--exclude_types', 'Gather']
    quantize_openvino.main()
    if not output.is_file() or not output.with_suffix('.bin').is_file():
        raise ValueError('OpenVINO did not publish a complete XML/BIN model pair.')
    return {'ir': str(output.name), 'ir_sha256': sha(output), 'ir_weights_sha256': sha(output.with_suffix('.bin')), 'ir_weights_bytes': output.with_suffix('.bin').stat().st_size,
        'embedding_gather_fp32': True, 'audio_heads_fp32': True, 'codec_fp32': True}


def trial(request):
    from omnivoice.cli.infer_openvino import install_openvino_forward
    OmniVoice = force_local_cpu_loader()
    emit('Loading isolated OpenVINO CPU trial', progress=None)
    model = OmniVoice.from_pretrained(request['checkpoint']['path'], attn_implementation='sdpa')
    install_openvino_forward(model, ir_path=Path(request['trial_root'])/'work/openvino/omnivoice-step-int8.xml',
        threads=request['threads'], static_reshape=True)
    spoken,language,prompt,controls = fork_input(model, request, request['test_text'], scope='openvino')
    def generate():
        import torch
        with torch.inference_mode():
            return model.generate(text=spoken, language=language, voice_clone_prompt=prompt,
                speed=request['speed'], **controls)[0]
    return measure(request, 'openvino', generate, model.sampling_rate)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--request', required=True)
    parser.add_argument('--result', required=True)
    parser.add_argument('--stage', choices=('baseline', 'export', 'calibrate', 'quantize', 'trial'), required=True)
    args = parser.parse_args()
    source, result = Path(args.request).resolve(), Path(args.result).resolve()
    request = json.loads(source.read_text('utf-8'))
    root = Path(request['trial_root']).resolve()
    if source.parent != root or not result.is_relative_to(root) or not (root/'request.json').is_file():
        raise ValueError('The trial worker must use its owned request and result files.')
    if sha(request['reference']['path']) != request['reference_sha256']:
        raise ValueError('The saved voice reference changed before the trial stage.')
    from .omnivoice_runtime import checkpoint_fingerprint
    if json.dumps(checkpoint_fingerprint(request['checkpoint'])) != json.dumps(request['checkpoint_identity']):
        raise ValueError('The local model assets changed during this trial. Start a new comparison after the model update finishes.')
    import torch
    torch.set_num_threads(request['threads'])
    result.parent.mkdir(parents=True, exist_ok=True)
    measured = globals()[args.stage](request)
    save(result, {'stage': args.stage, 'complete': True, 'result': measured})


if __name__ == '__main__':
    main()
