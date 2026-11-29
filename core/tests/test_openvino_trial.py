"""Exercise experiment ownership and receipts without loading a neural model."""
import asyncio
from copy import deepcopy
import json
from pathlib import Path
import struct
import sys
import threading
import time
from types import SimpleNamespace
import wave

from fastapi.testclient import TestClient
from pydantic import ValidationError
import pytest

from mymio_heart.app import create_app
from mymio_heart import openvino_trial as ov
from mymio_heart.openvino_trial_texts import PROMPTS, TEST_TEXTS
from mymio_heart.studio_cue_cache import pcm_receipt
from omni_test_helpers import bundle


ENDPOINT = '/api/speech-optimizations/openvino'


def wav(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), 'wb') as output:
        output.setnchannels(1); output.setsampwidth(2); output.setframerate(24000)
        output.writeframes(struct.pack('<h', 400)*24000)
    return pcm_receipt(path)


def fixture(client, tmp_path, monkeypatch):
    store = client.app.state.store
    model = {**bundle(tmp_path/'checkpoints/fixture'), 'status':'ready'}
    reference = {'id':'ref-test', 'name':'Polski głos', 'path':str(tmp_path/'references/ref-test.wav'),
                 'transcript':'To jest moja próbka głosu.', 'language_id':'pl', 'duration':1}
    wav(Path(reference['path']))
    profile = {'id':'voice-test','name':'Polski głos','reference_id':reference['id'],'checkpoint_id':model['id'],
               'speed':1, 'generation':{'num_step':32, 'seed':-1, 'guidance_scale':2.5}}
    store.add('checkpoints', model); store.add('references', reference); store.add('profiles', profile)
    monkeypatch.setattr(ov, 'available_memory', lambda:32*ov.GIB)
    monkeypatch.setattr(ov.shutil, 'disk_usage', lambda path:SimpleNamespace(free=100*ov.GIB))
    return ov.manager(client.app), store, model, reference, profile


def wait(client, identifier):
    for _ in range(100):
        row = client.get(f'{ENDPOINT}/trials/{identifier}').json()
        if row['status'] not in ('queued','running','cancelling'):
            return row
        time.sleep(.01)
    task=ov.manager(client.app).tasks[identifier]
    raise AssertionError(f'The fake experiment did not stop: {row}; task={task!r}; failure={task.exception() if task.done() else None}')


def test_status_is_read_only_and_resource_failure_precedes_mutation(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager, store, *_ = fixture(client,tmp_path,monkeypatch)
        before = store.path.read_bytes()
        monkeypatch.setattr(ov, 'available_memory', lambda:4*ov.GIB)
        result = client.get(ENDPOINT).json()
        assert result['resources']['ready'] is False and result['tools_ready'] is False
        assert result['production_backend'] is False
        assert result['resources']['hardware_speedup_verified'] is False
        assert set(result['languages']) == {'en','pl','sv','fr','it','es','de'}
        assert not manager.root.exists() and store.path.read_bytes() == before
        rejected = client.post(ENDPOINT+'/trials',json={'profile_id':'voice-test','install_tools':True})
        assert rejected.status_code == 409 and 'RAM' in rejected.json()['detail']
        assert not manager.root.exists() and store.path.read_bytes() == before


def test_installation_is_explicit_and_lora_is_not_silently_exported(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager, store, model, *_ = fixture(client,tmp_path,monkeypatch)
        assert client.post(ENDPOINT+'/trials',json={'profile_id':'voice-test'}).status_code == 409
        assert not manager.root.exists() and not store.data['jobs']
        model['adapter_path'] = 'adapter.safetensors'
        rejected = client.post(ENDPOINT+'/trials',json={'profile_id':'voice-test','install_tools':True})
        assert rejected.status_code == 400 and 'LoRA' in rejected.json()['detail']
        assert not manager.root.exists()


def test_local_model_readiness_does_not_require_api_computed_status_in_metadata(tmp_path,monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager,store,model,*_=fixture(client,tmp_path,monkeypatch)
        model.pop('status')
        result=client.get(ENDPOINT).json()
        assert result['resources']['ready'] is True
        assert result['resources']['model_id']=='omnivoice' and not manager.root.exists()


def test_measured_memory_admission_requires_twelve_gib_headroom(tmp_path,monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager,store,*_=fixture(client,tmp_path,monkeypatch)
        monkeypatch.setattr(ov,'available_memory',lambda:10*ov.GIB)
        result=client.get(ENDPOINT).json()['resources']
        assert result['required_ram_bytes']==12*ov.GIB and result['ready'] is False
        assert 'NNCF' in result['ram_basis'] and not manager.root.exists()


@pytest.mark.parametrize('language', PROMPTS)
def test_language_corpus_is_varied_and_fresh(language):
    request = ov.TrialRequest(profile_id='voice', language=language)
    assert len(request.calibration_prompts) == len(set(request.calibration_prompts)) == 10
    assert request.test_text == TEST_TEXTS[language] and request.test_text not in request.calibration_prompts
    assert request.calibration_steps*len(request.calibration_prompts) == 160


@pytest.mark.parametrize('extra', [
    {'language':'hi'}, {'num_step':True}, {'seed':-1}, {'install_tools':'yes'},
    {'model_url':'https://example.test/arbitrary'}, {'calibration_prompts':['Same repeated sentence.']*10},
    {'test_text':PROMPTS['pl'][0]}, {'calibration_steps':8}, {'profile_id':'../voice'},
])
def test_request_rejects_ambiguous_or_unbounded_inputs(extra):
    with pytest.raises(ValidationError):
        ov.TrialRequest.model_validate({'profile_id':'voice', **extra})


def fake_stages(manager, monkeypatch, *, incomplete=None):
    commands=[]
    monkeypatch.setattr(manager,'prepare_tools',lambda row,event:None)
    def process(command,row,stage,cancelled,**kwargs):
        commands.append((stage,str(command[0])))
        folder=manager.folder(row['id']); result={}
        if stage in ('baseline','trial'):
            name='baseline' if stage=='baseline' else 'openvino'
            receipt=wav(folder/(name+'.wav'))
            result={'mean_real_time_factor':2 if name=='baseline' else 1,
                    'mean_generation_seconds':2 if name=='baseline' else 1,
                    'reference_sha256':row['request']['reference_sha256'],
                    'expected_text':row['request']['test_text'],'language':row['language'],
                    'seed':row['request']['seed'],'num_step':row['request']['num_step'],
                    'measurements':[{'audio_sha256':receipt['sha256']}]}
        ov.atomic_json(folder/(stage+'-result.json'),{'stage':stage,'complete':stage!=incomplete,'result':result})
    monkeypatch.setattr(manager,'process',process)
    return commands


def test_staged_trial_uses_separate_interpreters_and_retains_actual_audio_report(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager, store, model, reference, profile=fixture(client,tmp_path,monkeypatch)
        memory=deepcopy(store.data.get('model_memory_settings')); original=deepcopy(profile)
        commands=fake_stages(manager,monkeypatch)
        response=client.post(ENDPOINT+'/trials',json={'profile_id':'voice-test','language':'pl','install_tools':True})
        assert response.status_code==202,response.text
        row=wait(client,response.json()['id'])
        assert row['status']=='complete',row
        assert [stage for stage,_ in commands]==['export','calibrate','quantize','baseline','trial']
        assert dict(commands)['baseline']==sys.executable
        assert all(interpreter==str(manager.python()) for stage,interpreter in commands if stage!='baseline')
        assert row['result']['rtf_speedup']==2 and row['result']['identity_verified'] is False
        assert row['result']['calibration_samples']==160 and row['production_backend_changed'] is False
        assert client.get(f'{ENDPOINT}/trials/{row["id"]}/audio?kind=baseline').content[:4]==b'RIFF'
        report=client.get(f'{ENDPOINT}/trials/{row["id"]}/report')
        assert report.status_code==200 and 'Local OpenVINO trial' in report.text
        assert 'current Mymio CPU' in row['result']['qualification'] or 'local diagnostic' in row['result']['qualification']
        assert store.find('profiles',profile['id'])==original
        assert store.data.get('model_memory_settings')==memory
        assert Path(reference['path']).is_file() and Path(model['path']).is_dir()
        assert client.delete(f'{ENDPOINT}/trials/{row["id"]}').json()['production_voices_kept'] is True
        assert Path(reference['path']).is_file() and Path(model['path']).is_dir()


def test_incomplete_stage_never_produces_a_successful_comparison(tmp_path,monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager,*_=fixture(client,tmp_path,monkeypatch)
        commands=fake_stages(manager,monkeypatch,incomplete='calibrate')
        response=client.post(ENDPOINT+'/trials',json={'profile_id':'voice-test','install_tools':True})
        row=wait(client,response.json()['id'])
        assert row['status']=='failed' and row['result'] is None
        assert [stage for stage,_ in commands]==['export','calibrate']
        assert client.get(f'{ENDPOINT}/trials/{row["id"]}/report').status_code==404


@pytest.mark.parametrize('shutdown',[False,True])
def test_cancel_and_application_shutdown_join_owned_trial_thread(tmp_path,monkeypatch,shutdown):
    stopped=threading.Event(); started=threading.Event()
    with TestClient(create_app(tmp_path)) as client:
        manager,*_=fixture(client,tmp_path,monkeypatch)
        def prepare(row,event):
            started.set()
            assert event.wait(3),'Application shutdown did not signal its owned experiment.'
            stopped.set()
            raise InterruptedError('Trial cancelled and retained.')
        monkeypatch.setattr(manager,'prepare_tools',prepare)
        response=client.post(ENDPOINT+'/trials',json={'profile_id':'voice-test','install_tools':True})
        assert response.status_code==202,response.text
        identifier=response.json()['id']; assert started.wait(2)
        if not shutdown:
            assert client.delete(f'{ENDPOINT}/trials/{identifier}').status_code==409
            assert client.post(f'{ENDPOINT}/trials/{identifier}/cancel').status_code==200
            assert wait(client,identifier)['status']=='cancelled'
    assert stopped.is_set() and all(task.done() for task in manager.tasks.values())


def test_process_cancel_closes_parent_exit_guard_without_loading_models(tmp_path,monkeypatch):
    from mymio_heart import owned_native_process
    with TestClient(create_app(tmp_path)) as client:
        manager,*_=fixture(client,tmp_path,monkeypatch)
        identifier='owned';folder=manager.folder(identifier);folder.mkdir(parents=True)
        cancelled=threading.Event(); closed=[];terminated=[]
        process=SimpleNamespace(poll=lambda:None)
        guard=SimpleNamespace(close=lambda:closed.append(True))
        calls=[]
        def spawn(command,**kwargs):
            calls.append(kwargs);cancelled.set();return process,guard
        monkeypatch.setattr(owned_native_process,'spawn_owned',spawn)
        monkeypatch.setattr(ov,'_terminate',lambda child:terminated.append(child))
        row={'id':identifier,'request':{'threads':2},'_started_monotonic':time.monotonic()}
        with pytest.raises(InterruptedError):manager.process(['fixture'],row,'export',cancelled)
        assert closed==[True] and terminated==[process]
        assert calls[0]['env']['PIP_NO_CACHE_DIR']=='1'
        assert calls[0]['env']['HF_HUB_OFFLINE']=='1' and calls[0]['env']['CUDA_VISIBLE_DEVICES']==''
        assert Path(calls[0]['env']['HF_HOME']).is_relative_to(folder)


@pytest.mark.parametrize('low_memory',[False,True])
def test_owned_stage_retains_bounded_resource_summary_and_stops_before_desktop_pressure(tmp_path,monkeypatch,low_memory):
    from mymio_heart import owned_native_process
    with TestClient(create_app(tmp_path)) as client:
        manager,*_=fixture(client,tmp_path,monkeypatch)
        folder=manager.folder('resources');folder.mkdir(parents=True)
        polls=iter([None,None,0]);memory=iter([100,250,600]);host=iter([20*ov.GIB,10*ov.GIB,12*ov.GIB])
        process=SimpleNamespace(poll=lambda:next(polls),returncode=0)
        closed=[]
        monkeypatch.setattr(owned_native_process,'spawn_owned',lambda command,**kwargs:(process,SimpleNamespace(close=lambda:closed.append(True))))
        monkeypatch.setattr(ov,'_terminate',lambda child:None)
        monkeypatch.setattr(ov,'child_memory',lambda child:{'resident_bytes':next(memory),'os_peak_bytes':1000})
        monkeypatch.setattr(ov,'available_memory',lambda:ov.GIB if low_memory else next(host))
        monkeypatch.setattr(ov.time,'sleep',lambda seconds:None)
        row={'id':'resources','request':{'threads':2},'_started_monotonic':time.monotonic()}
        if low_memory:
            with pytest.raises(RuntimeError,match='1.5 GiB'):manager.process(['fixture'],row,'export',threading.Event())
        else:manager.process(['fixture'],row,'export',threading.Event())
        receipt=json.loads((folder/'logs/export.resources.json').read_text('utf-8'))
        assert receipt['outcome']==('failed' if low_memory else 'complete') and closed==[True]
        assert receipt['minimum_host_available_bytes']==(ov.GIB if low_memory else 10*ov.GIB)
        assert receipt['sample_count']==(1 if low_memory else 3)
        assert receipt['os_reported_peak_child_resident_bytes']==1000
        if not low_memory:assert receipt['sampled_peak_child_resident_bytes']==600
        assert not any(isinstance(value,list) for value in receipt.values())


@pytest.mark.skipif(sys.platform!='win32',reason='Windows fallback uses the owned process handle.')
def test_windows_resource_counter_fallback_reads_only_its_owned_child_without_psutil(monkeypatch):
    from mymio_heart.owned_native_process import spawn_owned
    from mymio_heart.voice_import_source import _terminate
    process,guard=spawn_owned([sys.executable,'-c','import time;buffer=bytearray(1024*1024);time.sleep(1)'])
    try:
        monkeypatch.setitem(sys.modules,'psutil',None)
        receipt=ov.child_memory(process)
        assert receipt['resident_bytes'] is not None and receipt['resident_bytes']>=0
        assert receipt['os_peak_bytes']>=receipt['resident_bytes']
    finally:
        try:_terminate(process)
        finally:
            if guard is not None:guard.close()


def test_owned_paths_and_incomplete_or_changed_audio_cannot_be_published(tmp_path,monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager,*_=fixture(client,tmp_path,monkeypatch)
        with pytest.raises(ValueError):ov.owned(manager.root,tmp_path/'elsewhere')
        folder=manager.folder('receipt');folder.mkdir(parents=True)
        request={'reference_sha256':'a'*64,'test_text':'Cześć świecie.','language':'pl','seed':42,'num_step':16,
                 'calibration_prompts':PROMPTS['pl'],'calibration_steps':16}
        metrics={'mean_real_time_factor':1,'mean_generation_seconds':1,**{key:request[key] for key in ('reference_sha256','expected_text') if key in request},
                 'expected_text':request['test_text'],'language':'pl','seed':42,'num_step':16,'measurements':[{'audio_sha256':'invalid'}]}
        for name in ('baseline','trial'):ov.atomic_json(folder/(name+'-result.json'),{'result':metrics})
        wav(folder/'baseline.wav');wav(folder/'openvino.wav')
        with pytest.raises(ValueError,match='audio'):manager.write_report({'id':'receipt','request':request})
        assert not (folder/'report.html').exists() and not (folder/'comparison.json').exists()


def test_fork_input_matches_current_text_and_reference_bridge(tmp_path,monkeypatch):
    from mymio_heart import openvino_trial_worker as worker, omnivoice_runtime
    captured=[]; prompt=object(); model=object()
    def prepare(text,language,controls):
        import unicodedata
        captured.append(('text',text,language,dict(controls)))
        assert controls['normalize_text'] is True
        controls['normalize_text']=False
        return unicodedata.normalize('NFC',text).replace('\n',' ')
    def reference(owner,row,store,preprocess):
        captured.append(('reference',owner,row,store.root,preprocess))
        return prompt
    monkeypatch.setattr(omnivoice_runtime,'prepare_text',prepare)
    monkeypatch.setattr(omnivoice_runtime,'reference_prompt',reference)
    request={'trial_root':str(tmp_path),'memory_settings':{},'generation':{'num_step':16,'seed':42,'language_id':'pl',
             'normalize_text':True,'preprocess_prompt':True},'language':'pl','reference':{'transcript':'Moja\npróbka.'}}
    spoken,language,actual,controls=worker.fork_input(model,request,'Czes\u0301c\u0301\nświecie.',scope='openvino')
    assert spoken=='Cześć świecie.' and language=='pl' and actual is prompt
    assert controls['normalize_text'] is False and 'seed' not in controls and 'language_id' not in controls
    assert captured[-1][2] is request['reference'] and captured[-1][-1] is True
    assert captured[-1][3].is_relative_to(tmp_path)


def test_baseline_runtime_store_supports_native_loader_weak_references(tmp_path):
    import weakref
    from mymio_heart.openvino_trial_worker import RuntimeStore
    store=RuntimeStore(tmp_path,{'speech_cpu_mode':'auto'})
    assert weakref.ref(store)() is store and store.processing_device=='cpu'
    assert store.data['model_memory_settings']['speech_cpu_mode']=='auto'


def test_pinned_fork_prompt_adapter_is_child_local_and_loads_tensor_data_only(monkeypatch):
    from dataclasses import dataclass
    from types import ModuleType
    from mymio_heart.openvino_trial_worker import install_prompt_compatibility
    @dataclass
    class Prompt:
        ref_audio_tokens:object
        ref_text:str
        ref_rms:float
    stored={};loaded=[]
    def save(value,path):stored[path]=value
    def load(path,**kwargs):loaded.append(kwargs);return stored[path]
    fake_torch=ModuleType('torch');fake_torch.save=save;fake_torch.load=load
    package=ModuleType('omnivoice');model=ModuleType('omnivoice.models.omnivoice');model.VoiceClonePrompt=Prompt
    monkeypatch.setitem(sys.modules,'torch',fake_torch)
    monkeypatch.setitem(sys.modules,'omnivoice',package)
    monkeypatch.setitem(sys.modules,'omnivoice.models.omnivoice',model)
    install_prompt_compatibility()
    tokens=SimpleNamespace();tokens.detach=lambda:tokens;tokens.cpu=lambda:tokens
    prompt=package.VoiceClonePrompt(tokens,'Moja próbka głosu.',.1)
    prompt.save('owned-prompt.pt')
    restored=Prompt.load('owned-prompt.pt',map_location='cpu')
    assert restored.ref_audio_tokens is tokens and restored.ref_text=='Moja próbka głosu.'
    assert loaded==[{'map_location':'cpu','weights_only':True}]
    stored['owned-prompt.pt']['format']='unknown'
    with pytest.raises(ValueError,match='incompatible'):Prompt.load('owned-prompt.pt')


def test_reused_export_requires_its_own_completed_graph_receipt(tmp_path,monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager,*_=fixture(client,tmp_path,monkeypatch)
        folder=manager.folder('export');(folder/'work').mkdir(parents=True)
        graph=folder/'work/omnivoice-step.onnx';graph.write_bytes(b'checked graph')
        weights=graph.with_suffix('.onnx_data');weights.write_bytes(b'owned weights')
        value={'stage':'export','complete':True,'result':{'graph_sha256':ov.digest(graph),'weights_bytes':weights.stat().st_size}}
        ov.atomic_json(folder/'export-result.json',value)
        assert manager.valid_export({'id':'export'})
        graph.write_bytes(b'changed graph')
        assert not manager.valid_export({'id':'export'})


def test_shutdown_does_not_wait_forever_for_a_queued_speech_lock(tmp_path,monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager,*_=fixture(client,tmp_path,monkeypatch)
        async def scenario():
            row=await manager.start(ov.TrialRequest(profile_id='voice-test',install_tools=True))
            lock=client.app.state.engine_access
            await lock.acquire()
            try:
                await asyncio.wait_for(manager.close(),timeout=.5)
            finally:
                lock.release()
            assert manager.read(row['id'])['status']=='cancelled'
        client.portal.call(scenario)


def test_release_failure_leaves_an_actionable_failed_receipt(tmp_path,monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        manager,*_=fixture(client,tmp_path,monkeypatch)
        def failure():raise RuntimeError('The old model could not release its resources.')
        monkeypatch.setattr(client.app.state.engine,'release',failure)
        response=client.post(ENDPOINT+'/trials',json={'profile_id':'voice-test','install_tools':True})
        row=wait(client,response.json()['id'])
        assert row['status']=='failed' and 'could not release' in row['message']
        monkeypatch.undo()
