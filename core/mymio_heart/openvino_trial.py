"""Explicit, resource-gated OpenVINO experiments; never a production backend.

The Apache-2.0 fork is pinned to an immutable source archive. Its tools and
packages live in a separate environment, sharing production Torch read-only.
Intel community results are context only; every local speed value is measured.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import html
import json
import math
import os
from pathlib import Path
import platform
import shutil
import stat
import subprocess
import sys
import sysconfig
import threading
import time
from typing import Literal
import urllib.request
import zipfile

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .observability import get_observer, observe
from .openvino_trial_texts import PROMPTS, TEST_TEXTS
from .storage import new_id, safe_id
from .voice_import_source import _terminate


COMMIT = 'cb3cd035ed509b9ad1c1d2ef4061e412d52f72d3'
SOURCE_URL = f'https://codeload.github.com/scottyeager/OmniVoice/zip/{COMMIT}'
SOURCE_SHA256 = '890c8c561c71fe6d8e69f9ab28334d86f3124c97a429e623d8e82ae12cac627d'
DOC_URL = f'https://github.com/scottyeager/OmniVoice/blob/{COMMIT}/docs/openvino.md'
PACKAGES = ('openvino==2026.4.1', 'onnx==1.23.2', 'nncf==3.4.0', 'hatchling==1.33.0')
GIB = 1024**3
MAX_SOURCE_BYTES = 64*1024*1024
MAX_LOG_BYTES = 8*1024*1024
MAX_TRIALS = 12
MAX_SECONDS = 2*60*60
STAGES = ('tools', 'export', 'calibrate', 'quantize', 'baseline', 'trial', 'report')
router = APIRouter(prefix='/api/speech-optimizations/openvino', tags=['Experimental OpenVINO trials'])


def now():
    return datetime.now(timezone.utc).isoformat()


def owned(root, path):
    root, path = Path(root).resolve(), Path(path).resolve()
    if not path.is_relative_to(root) or path == root:
        raise ValueError('An experiment path escaped its owned directory.')
    return path


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def atomic_json(path, value):
    partial = path.with_suffix(path.suffix+'.'+new_id()+'.part')
    try:
        partial.write_text(json.dumps(value, ensure_ascii=False, allow_nan=False, indent=2), 'utf-8')
        for attempt in range(6):
            try:
                partial.replace(path)
                break
            except PermissionError:
                if attempt == 5:
                    raise
                time.sleep(.01*(attempt+1))
    finally:
        partial.unlink(missing_ok=True)


def available_memory():
    try:
        import psutil
        return int(psutil.virtual_memory().available)
    except (ImportError, OSError):
        if sys.platform == 'win32':
            import ctypes
            class Memory(ctypes.Structure):
                _fields_ = [('length', ctypes.c_ulong), ('load', ctypes.c_ulong),
                    *[(name, ctypes.c_ulonglong) for name in ('total', 'available', 'page_total', 'page_available', 'virtual_total', 'virtual_available', 'extended')]]
            value = Memory()
            value.length = ctypes.sizeof(value)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(value)):
                return int(value.available)
        try:
            return int(os.sysconf('SC_AVPHYS_PAGES')*os.sysconf('SC_PAGE_SIZE'))
        except (ValueError, OSError, AttributeError):
            return 0


def child_memory(process):
    """Read only this owned child; psutil is optional, Windows has a fallback."""
    try:
        import psutil
        info=psutil.Process(process.pid).memory_info()
        return {'resident_bytes':int(info.rss),'os_peak_bytes':int(info.peak_wset) if hasattr(info,'peak_wset') else None}
    except Exception:
        pass
    if sys.platform=='win32' and getattr(process,'_handle',None) is not None:
        import ctypes
        from ctypes import wintypes
        class Counters(ctypes.Structure):
            _fields_=[('cb',wintypes.DWORD),('faults',wintypes.DWORD),
                *[(name,ctypes.c_size_t) for name in ('peak','resident','peak_paged','paged','peak_nonpaged','nonpaged','pagefile','peak_pagefile','private')]]
        try:
            api=ctypes.WinDLL('psapi',use_last_error=True)
            api.GetProcessMemoryInfo.argtypes=[wintypes.HANDLE,ctypes.c_void_p,wintypes.DWORD]
            api.GetProcessMemoryInfo.restype=wintypes.BOOL
            value=Counters();value.cb=ctypes.sizeof(value)
            if api.GetProcessMemoryInfo(wintypes.HANDLE(int(process._handle)),ctypes.byref(value),value.cb):
                return {'resident_bytes':int(value.resident),'os_peak_bytes':int(value.peak)}
        except (OSError,ValueError,TypeError):
            pass
    return {'resident_bytes':None,'os_peak_bytes':None}


def base_checkpoint(store):
    from .omnivoice_runtime import model_files
    candidates=[row for row in store.data.get('checkpoints', [])
                if row.get('model')=='OmniVoice' and not row.get('adapter_path')]
    for row in candidates:
        try:
            model_files(row)
            return deepcopy(row)
        except (ValueError,OSError,KeyError):
            pass
    return deepcopy(candidates[0]) if candidates else None


def resources(store, checkpoint=None):
    from .omnivoice_runtime import model_files
    checkpoint = checkpoint or base_checkpoint(store)
    errors, generator_bytes = [], 0
    if checkpoint is None:
        errors.append('Install the base OmniVoice model before preparing an OpenVINO trial.')
    else:
        try:
            root = Path(checkpoint['path']).resolve()
            files = model_files(checkpoint)
            generator_bytes = sum(path.stat().st_size for path in files
                if path.suffix == '.safetensors' and not path.resolve().is_relative_to(root/'audio_tokenizer'))
            if not generator_bytes:
                raise ValueError('No supported generator SafeTensors files are available.')
        except (ValueError, OSError, KeyError):
            errors.append('The local OmniVoice bundle is incomplete or changed. Repair it in Speech models first.')
    free_ram = available_memory()
    free_disk = shutil.disk_usage(store.root).free
    required_disk = math.ceil(generator_bytes*2.5)+4*GIB
    # The real local 160-sample NNCF run exceeded 9 GiB resident. Reserve
    # headroom before another export rather than admitting an 8-GiB host.
    required_ram = max(12*GIB, math.ceil(generator_bytes*4)+2*GIB)
    if free_ram < required_ram:
        errors.append(f'Free at least {required_ram/GIB:.1f} GB of RAM before export. About {free_ram/GIB:.1f} GB is available; release idle speech models and close other apps.')
    if free_disk < required_disk:
        errors.append(f'This trial needs about {required_disk/GIB:.1f} GB of free scratch space on the active drive. About {free_disk/GIB:.1f} GB is available.')
    return {'ready': not errors, 'issues': errors, 'available_ram_bytes': free_ram,
        'required_ram_bytes': required_ram, 'free_disk_bytes': free_disk, 'required_disk_bytes': required_disk,
        'generator_weight_bytes': generator_bytes, 'cpu': platform.processor() or platform.machine(),
        'ram_basis':'12 GiB minimum, or four generator-weight copies plus 2 GiB. Includes headroom above the observed local NNCF working set.',
        'hardware_speedup_verified': False, 'model_id': checkpoint.get('id') if checkpoint else None}


class TrialRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    profile_id: str = Field(min_length=1, max_length=80, pattern=r'^[A-Za-z0-9_-]+$')
    language: Literal['en', 'pl', 'sv', 'fr', 'it', 'es', 'de'] = 'pl'
    num_step: int = Field(default=16, ge=8, le=64, strict=True)
    seed: int = Field(default=42, ge=0, le=4294967295, strict=True)
    threads: int = Field(default=8, ge=1, le=16, strict=True)
    repetitions: int = Field(default=1, ge=1, le=3, strict=True)
    calibration_steps: int = Field(default=16, ge=16, le=32, strict=True)
    calibration_prompts: list[str] | None = Field(default=None, min_length=10, max_length=20)
    test_text: str | None = Field(default=None, min_length=3, max_length=500)
    install_tools: bool = Field(default=False, strict=True)

    @model_validator(mode='after')
    def corpus(self):
        self.calibration_prompts = self.calibration_prompts or list(PROMPTS[self.language])
        cleaned = []
        for text in self.calibration_prompts:
            text = text.strip()
            if not 10 <= len(text) <= 240 or any(ord(char) < 32 for char in text):
                raise ValueError('Use 10–20 different calibration sentences, each 10–240 characters without control characters.')
            cleaned.append(text)
        if len({text.casefold() for text in cleaned}) != len(cleaned):
            raise ValueError('Calibration needs different sentences, not repeated copies of one phrase.')
        self.calibration_prompts = cleaned
        self.test_text = (self.test_text or TEST_TEXTS[self.language]).strip()
        if not self.test_text or any(ord(char) < 32 and char not in '\n\t' for char in self.test_text):
            raise ValueError('Enter a meaningful comparison sentence without control characters.')
        if self.test_text.casefold() in {text.casefold() for text in cleaned}:
            raise ValueError('Use a fresh comparison sentence that is not one of the calibration prompts.')
        return self


class OpenVinoTrials:
    def __init__(self, application):
        self.application, self.store = application, application.state.store
        self.root = (self.store.root/'openvino-trials').resolve()
        if not self.root.is_relative_to(self.store.root.resolve()):
            raise ValueError('Experiment files must remain in the local workspace.')
        self.tasks, self.cancelled = {}, {}
        self.guard = threading.RLock()
        self.closed = False

    def folder(self, identifier):
        return owned(self.root, self.root/'trials'/safe_id(identifier))

    def read(self, identifier):
        try:
            with self.guard:
                return json.loads((self.folder(identifier)/'trial.json').read_text('utf-8'))
        except FileNotFoundError as error:
            raise HTTPException(404, 'This trial is unavailable or its local files were removed.') from error

    def public(self, row):
        return {key: deepcopy(value) for key, value in row.items() if key != 'request' and not key.startswith('_')}

    def listing(self):
        rows = []
        for file in self.root.glob('trials/*/trial.json') if self.root.is_dir() else []:
            try:
                row = json.loads(file.read_text('utf-8'))
                if row.get('status') in ('queued', 'running', 'cancelling') and row['id'] not in self.tasks:
                    row.update(status='interrupted', message='Mymio restarted during this trial. Its completed files and logs are retained; start a new trial to continue.')
                rows.append(self.public(row))
            except (ValueError, OSError, KeyError):
                pass
        return sorted(rows, key=lambda row: row.get('created_at', ''), reverse=True)[:MAX_TRIALS]

    def python(self):
        return self.root/'tools/runtime'/('Scripts/python.exe' if os.name == 'nt' else 'bin/python')

    def tools_ready(self):
        path = self.root/'tools/installed.json'
        try:
            receipt = json.loads(path.read_text('utf-8'))
            return self.python().is_file() and receipt.get('source_sha256') == SOURCE_SHA256 and receipt.get('packages') == list(PACKAGES)
        except (OSError, ValueError):
            return False

    def status(self):
        return {'experimental': True, 'production_backend': False, 'tools_ready': self.tools_ready(),
            'resources': resources(self.store), 'active': [identifier for identifier, task in self.tasks.items() if not task.done()],
            'trials': self.listing(), 'languages': list(PROMPTS), 'calibration_prompts': deepcopy(PROMPTS),
            'comparison_texts': dict(TEST_TEXTS), 'source_commit': COMMIT, 'source_url': DOC_URL,
            'packages': list(PACKAGES), 'max_seconds': MAX_SECONDS,
            'qualification': 'The reported roughly 2.1× Intel result is external evidence. AMD benefit is unverified. This experiment measures your current Mymio CPU baseline separately and never selects a production backend automatically.'}

    def update(self, row, **changes):
        with self.guard:
            row.update(changes, updated_at=now())
            atomic_json(self.folder(row['id'])/'trial.json', row)
            with self.store.lock:
                job = self.store.find('jobs', row['id'])
                if job:
                    job.update(status=row['status'], progress=row.get('progress'), message=row['message'],
                        eta_seconds=None, result=row.get('result'))
                    self.store.save()
            observer = get_observer(self.store)
            if row['status'] in ('complete', 'failed', 'cancelled'):
                observer.finish(row['operation_id'], row['status'], message=row['message'])
            else:
                observer.update(row['operation_id'], status='running', stage=row['message'], progress=row.get('progress'),
                    progress_basis='items' if row.get('progress') is not None else 'unknown',
                    details={'scope': 'stage', 'stage_index': row.get('stage_index'), 'stage_count': len(STAGES)})

    def process(self, command, row, stage, cancelled, *, timeout=1800, environment=None):
        """Retain diagnostics and join the complete owned process tree."""
        if cancelled.is_set() or self.closed:
            raise InterruptedError('OpenVINO trial cancelled before the next owned process started.')
        folder = self.folder(row['id'])
        logs = folder/'logs'
        logs.mkdir(exist_ok=True)
        env = dict(os.environ, PYTHONUTF8='1', PYTHONIOENCODING='utf-8', CUDA_VISIBLE_DEVICES='',
            HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', TOKENIZERS_PARALLELISM='false',
            HF_HUB_DISABLE_TELEMETRY='1', DO_NOT_TRACK='1',
            PIP_NO_CACHE_DIR='1', PIP_DISABLE_PIP_VERSION_CHECK='1',
            HF_HOME=str(folder/'hub-cache'), XDG_CACHE_HOME=str(folder/'cache'),
            OMP_NUM_THREADS=str(row['request']['threads']), MKL_NUM_THREADS=str(row['request']['threads']),
            OPENBLAS_NUM_THREADS=str(row['request']['threads']), PYTHONPATH=str(Path(__file__).resolve().parents[1]),
            TMP=str(folder/'tmp'), TEMP=str(folder/'tmp'), TMPDIR=str(folder/'tmp'))
        if environment:
            env.update(environment)
        options = {'creationflags': subprocess.CREATE_NO_WINDOW|subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == 'nt' else {'start_new_session': True}
        (folder/'tmp').mkdir(exist_ok=True)
        output_path, errors_path = logs/(stage+'.stdout.log'), logs/(stage+'.stderr.log')
        started, offset = time.monotonic(), 0
        resource={'sample_count':0,'sampled_peak_child_resident_bytes':None,'os_reported_peak_child_resident_bytes':None,
                  'minimum_host_available_bytes':None,'minimum_free_disk_bytes':None,'outcome':'failed'}
        def sample(process):
            memory=child_memory(process);host=available_memory();disk=shutil.disk_usage(folder).free
            resource['sample_count']+=1
            for target,source in (('sampled_peak_child_resident_bytes','resident_bytes'),('os_reported_peak_child_resident_bytes','os_peak_bytes')):
                if memory.get(source) is not None:
                    resource[target]=max(resource[target] or 0,memory[source])
            if host>0:resource['minimum_host_available_bytes']=min(resource['minimum_host_available_bytes'] or host,host)
            resource['minimum_free_disk_bytes']=min(resource['minimum_free_disk_bytes'] or disk,disk)
            return host,disk
        with output_path.open('wb') as output, errors_path.open('wb') as errors:
            from .owned_native_process import spawn_owned
            process, guard = spawn_owned([str(value) for value in command], stdin=subprocess.DEVNULL, stdout=output,
                stderr=errors, cwd=folder, env=env, **options)
            try:
                while process.poll() is None:
                    free_ram,free_disk=sample(process)
                    if cancelled.is_set() or self.closed:
                        raise InterruptedError('OpenVINO trial cancelled. Completed files and logs are kept.')
                    if time.monotonic()-started > timeout or time.monotonic()-row['_started_monotonic'] > MAX_SECONDS:
                        raise TimeoutError('The bounded trial stage took too long. Its owned process was stopped; completed files and logs are kept.')
                    if output_path.stat().st_size > MAX_LOG_BYTES or errors_path.stat().st_size > MAX_LOG_BYTES:
                        raise RuntimeError('The trial stage exceeded its bounded diagnostic log size.')
                    if free_ram and free_ram < 3*GIB//2:
                        raise RuntimeError('Free RAM dropped below 1.5 GiB during the trial. The owned process was stopped to protect desktop responsiveness; completed files and logs are kept.')
                    if free_disk < GIB:
                        raise RuntimeError('Free scratch space dropped below 1 GB. The owned process was stopped; completed files and logs are retained.')
                    with output_path.open('rb') as reader:
                        reader.seek(offset)
                        for line in reader.read().splitlines(keepends=True):
                            if not line.endswith((b'\n', b'\r')):
                                break
                            offset += len(line)
                            if line.startswith(b'MYMIO_PROGRESS ') and len(line) < 16384:
                                try:
                                    event = json.loads(line[len(b'MYMIO_PROGRESS '):])
                                    progress = event.get('progress')
                                    progress = progress if type(progress) in (int, float) and math.isfinite(progress) and 0 <= progress <= 100 else None
                                    self.update(row, message=str(event.get('stage') or stage)[:180], progress=progress)
                                except (ValueError, TypeError):
                                    pass
                    time.sleep(.2)
                if cancelled.is_set() or self.closed:
                    raise InterruptedError('OpenVINO trial cancelled. Completed files and logs are kept.')
                if process.returncode:
                    raise RuntimeError(f'The {stage} stage did not finish successfully. Open its retained diagnostic log for details.')
                if output_path.stat().st_size > MAX_LOG_BYTES or errors_path.stat().st_size > MAX_LOG_BYTES:
                    raise RuntimeError('The trial stage exceeded its bounded diagnostic log size.')
                sample(process)
                resource['outcome']='complete'
            except InterruptedError:
                resource['outcome']='cancelled'
                raise
            finally:
                try:
                    _terminate(process)
                finally:
                    if guard is not None:
                        guard.close()
                resource['elapsed_seconds']=max(0,time.monotonic()-started)
                atomic_json(logs/(stage+'.resources.json'),resource)
                if 'operation_id' in row:
                    self.update(row,stage_resources={**row.get('stage_resources',{}),stage:resource})

    def prepare_tools(self, row, cancelled):
        if self.tools_ready():
            return
        if not row['request']['install_tools']:
            raise ValueError('Enable the explicit isolated-tools installation option before starting this first trial.')
        tools = owned(self.root, self.root/'tools')
        tools.mkdir(parents=True, exist_ok=True)
        archive = tools/'source.zip'
        if not archive.is_file() or digest(archive) != SOURCE_SHA256:
            partial = archive.with_suffix('.zip.part')
            try:
                request = urllib.request.Request(SOURCE_URL, headers={'User-Agent': 'Mymio-OpenVINO-trial/1'})
                with urllib.request.urlopen(request, timeout=30) as response, partial.open('wb') as output:
                    size = 0
                    while packet := response.read(262144):
                        if cancelled.is_set():
                            raise InterruptedError('OpenVINO tool preparation cancelled.')
                        size += len(packet)
                        if size > MAX_SOURCE_BYTES:
                            raise ValueError('The pinned source archive exceeded its bounded size.')
                        output.write(packet)
                if digest(partial) != SOURCE_SHA256:
                    raise ValueError('The optional fork source failed its pinned integrity check.')
                partial.replace(archive)
            finally:
                partial.unlink(missing_ok=True)
        source = tools/('source-'+COMMIT)
        source.mkdir(exist_ok=True)
        with zipfile.ZipFile(archive) as package:
            members = package.infolist()
            if len(members) > 4096 or sum(item.file_size for item in members) > MAX_SOURCE_BYTES:
                raise ValueError('The source archive has an unexpected expanded size.')
            for member in members:
                if stat.S_ISLNK(member.external_attr >> 16):
                    raise ValueError('The source archive contains a symbolic link.')
                name = Path(member.filename)
                if name.parts[:1] != (f'OmniVoice-{COMMIT}',) or any(part in ('..', '.') for part in name.parts):
                    raise ValueError('The source archive contains an unexpected path.')
                target = owned(source, source/Path(*name.parts[1:])) if len(name.parts) > 1 else source
                if member.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(package.read(member))
        python = self.python()
        if not python.is_file():
            self.process([sys.executable, '-m', 'venv', '--system-site-packages', python.parent.parent], row, 'create-tools', cancelled, timeout=180)
        # A venv created from another venv otherwise inherits only its base
        # interpreter's packages, not Mymio's installed Torch. The plain path
        # line reuses those packages read-only; child installs take precedence.
        site = python.parent.parent/('Lib/site-packages' if os.name == 'nt' else f'lib/python{sys.version_info.major}.{sys.version_info.minor}/site-packages')
        site.mkdir(parents=True, exist_ok=True)
        (site/'mymio-base-runtime.pth').write_text(sysconfig.get_path('purelib')+'\n', 'utf-8')
        import importlib.metadata
        protected = ('torch', 'torchaudio', 'transformers')
        locked = {name: importlib.metadata.version(name) for name in protected}
        constraints = tools/'production-runtime-constraints.txt'
        constraints.write_text(''.join(name+'=='+version+'\n' for name,version in locked.items()), 'utf-8')
        torch_probe = "import torch,pathlib;assert pathlib.Path(torch.__file__).resolve().is_relative_to(pathlib.Path("+repr(sysconfig.get_path('purelib'))+").resolve());print(torch.__version__)"
        self.process([python, '-X', 'utf8', '-c', torch_probe], row, 'verify-shared-torch', cancelled, timeout=90)
        self.process([python, '-m', 'pip', 'install', '--no-cache-dir', '--disable-pip-version-check', '--constraint', constraints, *PACKAGES], row, 'install-openvino-tools', cancelled, timeout=900,
                     environment={'HF_HUB_OFFLINE': '0', 'TRANSFORMERS_OFFLINE': '0'})
        self.process([python, '-m', 'pip', 'install', '--no-cache-dir', '--ignore-installed', '--no-deps', '--no-build-isolation', source],
                     row, 'install-pinned-fork', cancelled, timeout=300)
        expected = {package.split('==')[0]: package.split('==')[1] for package in PACKAGES}
        probe = "import sys,json,pathlib,importlib.metadata as m,torch,omnivoice,openvino,onnx,nncf;versions={n:m.version(n) for n in "+repr(tuple(expected))+"};assert versions=="+repr(expected)+";assert {n:m.version(n) for n in "+repr(protected)+"}=="+repr(locked)+";assert pathlib.Path(torch.__file__).resolve().is_relative_to(pathlib.Path("+repr(sysconfig.get_path('purelib'))+").resolve());assert pathlib.Path(omnivoice.__file__).resolve().is_relative_to(pathlib.Path(sys.prefix).resolve());assert 'CPU' in openvino.Core().available_devices;print(json.dumps({'fork':omnivoice.__file__,'devices':openvino.Core().available_devices,'versions':versions}))"
        self.process([python, '-X', 'utf8', '-c', probe], row, 'verify-tools', cancelled, timeout=90)
        atomic_json(tools/'installed.json', {'source_commit': COMMIT, 'source_sha256': SOURCE_SHA256,
            'packages': list(PACKAGES), 'verified_at': now(), 'production_packages_modified': False})

    def run(self, row, cancelled):
        row['_started_monotonic'] = time.monotonic()
        try:
            with self.application.state.engine._memory_operation():
                for index, stage in enumerate(STAGES):
                    if cancelled.is_set() or self.closed:
                        raise InterruptedError('OpenVINO trial cancelled. Completed files and logs are kept.')
                    self.update(row, status='running', stage=stage, stage_index=index+1, progress=None,
                        message={'tools':'Preparing isolated OpenVINO tools','export':'Exporting the generator to ONNX',
                            'calibrate':'Capturing selected-language calibration','quantize':'Quantizing the generator with protected FP32 layers',
                            'baseline':'Measuring the current Mymio PyTorch CPU baseline','trial':'Measuring the isolated OpenVINO CPU trial',
                            'report':'Writing the local comparison report'}[stage])
                    if stage == 'tools':
                        self.prepare_tools(row, cancelled)
                    elif stage == 'report':
                        self.write_report(row)
                    else:
                        folder = self.folder(row['id'])
                        if stage == 'export' and self.valid_export(row):
                            continue
                        python = Path(sys.executable) if stage == 'baseline' else self.python()
                        self.process([python, '-X', 'utf8', '-m', 'mymio_heart.openvino_trial_worker', '--stage', stage,
                            '--request', folder/'request.json', '--result', folder/(stage+'-result.json')], row, stage, cancelled)
                        result = json.loads((folder/(stage+'-result.json')).read_text('utf-8'))
                        if result.get('complete') is not True or result.get('stage') != stage:
                            raise RuntimeError('The stage did not produce its completed result receipt.')
                self.update(row, status='complete', progress=100, message='Local OpenVINO comparison complete. Listen to both outputs before drawing a quality conclusion.')
        except InterruptedError as error:
            self.update(row, status='cancelled', progress=None, message=str(error))
        except Exception as error:
            self.update(row, status='failed', progress=None, message=str(error)[:500])

    def valid_export(self,row):
        """A private retry may keep this exact completed, checked ONNX export."""
        folder=self.folder(row['id'])
        try:
            value=json.loads((folder/'export-result.json').read_text('utf-8'))
            graph=folder/'work/omnivoice-step.onnx'
            weights=graph.with_suffix('.onnx_data')
            return value.get('complete') is True and value.get('stage')=='export' and value['result']['graph_sha256']==digest(graph) and value['result']['weights_bytes']==weights.stat().st_size
        except (OSError,ValueError,KeyError):
            return False

    def write_report(self, row):
        folder = self.folder(row['id'])
        baseline = json.loads((folder/'baseline-result.json').read_text('utf-8'))['result']
        trial = json.loads((folder/'trial-result.json').read_text('utf-8'))['result']
        for result in (baseline, trial):
            for name in ('mean_real_time_factor', 'mean_generation_seconds'):
                if type(result.get(name)) not in (int, float) or not math.isfinite(result[name]) or result[name] <= 0:
                    raise ValueError('A completed trial needs finite measured timing values.')
            if result.get('reference_sha256') != row['request']['reference_sha256'] or result.get('expected_text') != row['request']['test_text']:
                raise ValueError('The two measured outputs do not use the same saved voice and comparison words.')
            if any(result.get(key) != row['request'][key] for key in ('language', 'seed', 'num_step')):
                raise ValueError('The measured outputs did not use the same language, seed and diffusion passes.')
            from .studio_cue_cache import pcm_receipt
            actual = pcm_receipt(folder/('baseline.wav' if result is baseline else 'openvino.wav'))
            measurements = result.get('measurements') or []
            if not measurements or measurements[-1].get('audio_sha256') != actual['sha256']:
                raise ValueError('The completed trial audio does not match its measured output receipt.')
        result = {'baseline': baseline, 'openvino': trial,
            'rtf_speedup': baseline['mean_real_time_factor']/trial['mean_real_time_factor'],
            'generation_seconds_ratio': baseline['mean_generation_seconds']/trial['mean_generation_seconds'],
            'source_commit': COMMIT, 'calibration_samples': len(row['request']['calibration_prompts'])*row['request']['calibration_steps'],
            'language': row['request']['language'], 'hardware': platform.processor(), 'human_listening_required': True,
            'identity_verified': False, 'argmax_disagreement_measured': False, 'production_backend_changed': False,
            'qualification': 'RTF divides measured generation time by produced audio duration. Each backend has an untimed warm-up. This is a local diagnostic comparison, not the external Intel 2.1× result or a voice-quality certification.'}
        row['result'] = result
        atomic_json(folder/'comparison.json', result)
        base = f'/api/speech-optimizations/openvino/trials/{row["id"]}'
        document = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local OpenVINO trial</title><style>body{font:16px/1.6 system-ui;max-width:900px;margin:32px auto;padding:0 18px}audio{max-width:100%}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><h1>Local OpenVINO trial</h1>'
        document += '<p>'+html.escape(row['request']['test_text'])+'</p><p>'+html.escape(result['qualification'])+'</p>'
        for name, label in (('baseline','Current Mymio CPU baseline'),('openvino','Isolated OpenVINO CPU trial')):
            value = result[name]
            document += '<h2>'+label+'</h2><p>Mean generation: '+f'{value["mean_generation_seconds"]:.3f} seconds; RTF {value["mean_real_time_factor"]:.3f}.'+'</p>'
            document += f'<audio controls preload="metadata" src="{base}/audio?kind={name}"></audio>'
        document += '<h2>Measured local comparison</h2><p>RTF ratio: '+f'{result["rtf_speedup"]:.3f}×'+'</p><p>Listen for missing words, changed pronunciation, noise and voice similarity. No human approval or production backend switch was inferred.</p><pre>'+html.escape(json.dumps(result, ensure_ascii=False, indent=2))+'</pre></html>'
        (folder/'report.html').write_text(document, 'utf-8')

    async def start(self, payload):
        if self.closed or any(not task.done() for task in self.tasks.values()):
            raise HTTPException(409, 'An OpenVINO trial is already active. Finish or cancel it before starting another.')
        if len(self.listing()) >= MAX_TRIALS:
            raise HTTPException(409, 'Remove an inactive trial’s local files before starting another experiment.')
        profile = self.store.find('profiles', payload.profile_id)
        if profile is None:
            raise HTTPException(400, 'Choose a saved voice for this local comparison.')
        checkpoint = self.store.find('checkpoints', profile['checkpoint_id'])
        if checkpoint is None or checkpoint.get('adapter_path'):
            raise HTTPException(400, 'Choose a reference-based voice using the installed base OmniVoice model. This trial does not export trained LoRA adapters.')
        evidence = resources(self.store, checkpoint)
        if not evidence['ready']:
            raise HTTPException(409, ' '.join(evidence['issues']))
        if not self.tools_ready() and not payload.install_tools:
            raise HTTPException(409, 'Enable isolated-tools installation explicitly for the first OpenVINO trial.')
        if self.application.state.engine_access.locked() or any(row.get('status') in ('queued','running') for row in self.store.data.get('jobs', [])):
            raise HTTPException(409, 'Finish the current speech or background task before starting this resource-intensive experiment.')
        if any(row.get('status') != 'disconnected' for row in self.application.state.integrations.statuses()):
            raise HTTPException(409, 'Disconnect streaming providers before running this isolated CPU experiment.')
        queue = self.application.state.live_queue.snapshot()
        if queue.get('active') or any(queue.get('counts',{}).get(key) for key in ('reviewing','queued','delivering')):
            raise HTTPException(409, 'Finish Live queue work before starting the isolated CPU experiment.')
        reference = self.store.find('references', profile['reference_id'])
        if not reference or not str(reference.get('transcript') or '').strip():
            raise HTTPException(400, 'The selected voice needs its saved reference and exact transcript before comparison.')
        source = owned(self.store.root, reference['path'])
        from .training_data import inspect_wav
        audio_info = inspect_wav(source, include_quality=True)
        if audio_info['duration'] > 30:
            raise HTTPException(400, 'Choose a non-silent saved voice reference of at most 30 seconds.')
        from .schemas import GenerationOptions
        generation = dict(profile.get('generation') or {})
        generation.pop('experimental_preset', None)
        generation.update(num_step=payload.num_step, seed=payload.seed, language_id=payload.language)
        generation = GenerationOptions.model_validate(generation).model_dump(exclude_none=True)
        identifier = new_id()
        folder = self.folder(identifier)
        folder.mkdir(parents=True)
        (folder/'work').mkdir()
        copy = folder/'reference.wav'
        expected = digest(source)
        shutil.copyfile(source, copy)
        if digest(copy) != expected or digest(source) != expected:
            raise HTTPException(409, 'The saved reference changed during preparation. Refresh the voice and try again.')
        from .omnivoice_runtime import checkpoint_fingerprint
        request = {**payload.model_dump(), 'trial_root': str(folder), 'checkpoint': deepcopy(checkpoint),
            'reference': {**deepcopy(reference), 'path': str(copy)}, 'reference_sha256': expected,
            'generation': generation, 'speed': profile.get('speed',1),
            'checkpoint_identity': checkpoint_fingerprint(checkpoint),
            'memory_settings': {**deepcopy(self.store.data.get('model_memory_settings') or {}),
                                'speech_cpu_threads': payload.threads, 'speech_backend': 'pytorch'}}
        atomic_json(folder/'request.json', request)
        operation_id = get_observer(self.store).start('model', 'Experimental OpenVINO CPU trial', status='queued',
            stage='Queued for isolated tools and CPU comparison', details={'trial_id': identifier, 'language': payload.language})
        row = {'id': identifier, 'kind': 'openvino_trial', 'status':'queued', 'stage':'queued', 'progress':None,
            'message':'Queued for isolated OpenVINO comparison.', 'eta_seconds':None, 'created_at':now(),
            'profile_id': payload.profile_id, 'profile_name': profile['name'], 'language':payload.language,
            'operation_id': operation_id, 'request':request, 'resources':evidence, 'result':None,
            'source_commit':COMMIT, 'human_reviewed':False, 'production_backend_changed':False}
        atomic_json(folder/'trial.json', row)
        self.store.add('jobs', {key:deepcopy(row[key]) for key in ('id','kind','status','progress','message','eta_seconds','result')})
        return self.launch(row)

    def launch(self,row):
        identifier=row['id']
        cancelled = self.cancelled[identifier] = threading.Event()
        async def work():
            try:
                async with self.application.state.synthesis_slots, self.application.state.engine_access:
                    if cancelled.is_set() or self.closed:
                        self.update(row, status='cancelled', progress=None, message='The queued OpenVINO trial was cancelled before its tools or model loaded.')
                        return
                    # Release Main's idle model before separate children allocate
                    # their weights; the user's residency preference is unchanged.
                    await asyncio.to_thread(self.application.state.engine.release)
                    native = asyncio.create_task(asyncio.to_thread(self.run, row, cancelled))
                    try:
                        await asyncio.shield(native)
                    except asyncio.CancelledError:
                        cancelled.set()
                        await asyncio.gather(native, return_exceptions=True)
                        raise
            except asyncio.CancelledError:
                if row['status'] not in ('complete','failed','cancelled'):
                    self.update(row, status='cancelled', progress=None, message='The queued OpenVINO experiment was stopped; completed files are kept.')
                raise
            except Exception as error:
                self.update(row, status='failed', progress=None, message=('The isolated experiment could not start: '+str(error))[:500])
        task = self.tasks[identifier] = asyncio.create_task(work())
        self.application.state.tasks.add(task)
        task.add_done_callback(self.application.state.tasks.discard)
        return self.public(row)

    async def close(self):
        self.closed = True
        for event in self.cancelled.values():
            event.set()
        for task in self.tasks.values():
            if not task.done():
                task.cancel()
        if self.tasks:
            await asyncio.gather(*self.tasks.values(), return_exceptions=True)


def manager(application):
    value = getattr(application.state, 'openvino_trials', None)
    if value is None:
        value = application.state.openvino_trials = OpenVinoTrials(application)
    return value


async def close_trials(application):
    value = getattr(application.state, 'openvino_trials', None)
    if value is not None:
        await value.close()


@router.get('')
async def status(request: Request):
    return manager(request.app).status()


@router.post('/trials', status_code=202)
async def start(payload: TrialRequest, request: Request):
    return await manager(request.app).start(payload)


@router.get('/trials/{identifier}')
async def detail(identifier: str, request: Request):
    value = manager(request.app)
    return value.public(value.read(identifier))


@router.get('/trials/{identifier}/logs')
async def logs(identifier: str, request: Request):
    value = manager(request.app)
    value.read(identifier)
    result = []
    for path in sorted((value.folder(identifier)/'logs').glob('*.log')):
        with path.open('rb') as source:
            source.seek(max(0,path.stat().st_size-65536))
            result.append({'name':path.name, 'text':source.read(65536).decode('utf-8','replace')})
    return {'logs':result, 'bounded_tail_bytes_per_file':65536}


@router.post('/trials/{identifier}/cancel')
async def cancel(identifier: str, request: Request):
    value = manager(request.app)
    row = value.read(identifier)
    event = value.cancelled.get(identifier)
    if event is not None and row['status'] in ('queued','running','cancelling'):
        event.set()
        return {'id':identifier, 'status':'cancelling', 'message':'Stopping the owned process and keeping completed trial files.'}
    return {'id':identifier, 'status':row['status'], 'message':'This trial is no longer running.'}


@router.get('/trials/{identifier}/audio')
async def audio(identifier: str, request: Request, kind: Literal['baseline','openvino']):
    value = manager(request.app)
    value.read(identifier)
    path = owned(value.folder(identifier), value.folder(identifier)/(kind+'.wav'))
    if not path.is_file():
        raise HTTPException(404, 'This measured audio is not available yet.')
    return FileResponse(path, media_type='audio/wav')


@router.get('/trials/{identifier}/report')
async def report(identifier: str, request: Request):
    value = manager(request.app)
    value.read(identifier)
    path = owned(value.folder(identifier), value.folder(identifier)/'report.html')
    if not path.is_file():
        raise HTTPException(404, 'The completed trial report is not available yet.')
    return FileResponse(path, media_type='text/html')


@router.delete('/trials/{identifier}')
async def remove(identifier: str, request: Request):
    value = manager(request.app)
    value.read(identifier)
    task = value.tasks.get(identifier)
    if task is not None and not task.done():
        raise HTTPException(409, 'Cancel this active trial before removing its files.')
    folder = owned(value.root, value.folder(identifier))
    shutil.rmtree(folder)
    return {'removed':True, 'id':identifier, 'production_voices_kept':True}
