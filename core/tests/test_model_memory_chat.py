"""Real small worker lifetimes for AI Hot/Auto/Cold policy and CPU limits."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
from pathlib import Path
import sys
import time
from types import SimpleNamespace

import pytest

from mymio_heart import chat_runtime, chat_worker
from mymio_heart.storage import Store


WORKER = r'''
import json, os, pathlib, sys, time
print(json.dumps({'type':'ready','protocol':1,'pid':os.getpid()}),flush=True)
previous=None
for raw in sys.stdin.buffer:
    payload=json.loads(raw)
    text=payload['messages'][-1]['content']
    signature=(payload['model_path'],payload['device'],payload['chat_format'],payload.get('cpu_threads',0))
    reused=signature==previous
    previous=signature
    if text=='gate':
        pathlib.Path(payload['started_file']).write_text('started')
        deadline=time.monotonic()+5
        while not pathlib.Path(payload['release_file']).exists():
            if time.monotonic()>deadline: raise RuntimeError('fixture gate timed out')
            time.sleep(.005)
    result={'id':payload['id'],'ok':True,'text':'Fixture answer.','device':'cpu','reused_model':reused,
            'configured_threads':payload.get('cpu_threads'),
            'usage':{'prompt_tokens':3,'completion_tokens':2,'total_tokens':5},
            'timings':{'load_seconds':0 if reused else .01,'generation_seconds':.001}}
    if text=='context': result={'id':payload['id'],'ok':False,'code':'context_budget'}
    print(json.dumps(result),flush=True)
'''


def wait_until(predicate, timeout=4):
    deadline=time.monotonic()+timeout
    while not predicate():
        if time.monotonic()>deadline:
            raise AssertionError('The small worker fixture did not finish.')
        time.sleep(.005)


@pytest.fixture
def worker(tmp_path):
    script=tmp_path/'memory_worker.py'
    script.write_text(WORKER,encoding='utf-8')
    weights=tmp_path/'memory.gguf'
    weights.write_bytes(b'GGUF fixture, never loaded as model weights')
    runtime=chat_runtime.LocalChatRuntime(tmp_path,command=[sys.executable,'-u',str(script)])
    started=[]
    original=runtime._start
    def start(*args):
        original(*args)
        started.append(runtime.process)
    runtime._start=start
    payload={'model_path':str(weights),'device':'cpu','chat_format':'chatml','context_length':4096,
             'messages':[{'role':'user','content':'Hello'}],'mode':'reply','max_tokens':32,'temperature':0}
    yield runtime, {'id':'memory-fixture'}, payload, started, script
    runtime.close()


def memory(mode='auto',threads=0,minutes=5):
    return {'speech_mode':'auto','ai_mode':mode,'idle_minutes':minutes,'ai_cpu_threads':threads}


def test_hot_reuses_the_current_worker_beyond_the_configured_idle_timeout(worker):
    runtime,entry,payload,started,_=worker
    assert runtime.configure_memory('hot',.05,2)
    first=runtime.run(entry,payload,3)
    time.sleep(.12)
    assert runtime.process is started[0] and started[0].poll() is None
    second=runtime.run(entry,{**payload,'mode':'expression'},3)
    assert first['worker_pid']==second['worker_pid'] and second['reused_model']
    assert runtime.timer is None and runtime.status()['release_in_seconds'] is None


def test_cold_reaps_after_result_metrics_are_complete_and_next_request_reloads(worker):
    runtime,entry,payload,started,_=worker
    assert runtime.configure_memory('cold',300,1)
    first=runtime.run(entry,payload,3)
    assert first['text']=='Fixture answer.' and first['worker_pid']==started[0].pid
    assert first['usage']['total_tokens']==5 and first['timings']['request_seconds']>=0
    assert started[0].poll() is not None and started[0].stdin.closed and started[0].stdout.closed
    assert runtime.process is None and runtime.status()['worker_running'] is False
    second=runtime.run(entry,{**payload,'mode':'classify'},3)
    assert second['worker_pid']!=first['worker_pid'] and not second['reused_model']
    assert all(process.poll() is not None for process in started)


def test_auto_releases_on_its_idle_deadline_and_can_load_again(worker):
    runtime,entry,payload,started,_=worker
    assert runtime.configure_memory('auto',.15,1)
    first=runtime.run(entry,payload,3)
    status=runtime.status()
    assert 0<=status['release_in_seconds']<=.15
    wait_until(lambda: runtime.process is None)
    assert started[0].poll() is not None
    assert runtime.run(entry,payload,3)['worker_pid']!=first['worker_pid']


def test_switching_a_cached_hot_model_to_cold_releases_without_reloading(worker):
    runtime,entry,payload,started,_=worker
    runtime.configure_memory('hot',300,1)
    runtime.run(entry,payload,3)
    assert runtime.configure_memory('cold',60,1)
    assert started[0].poll() is not None and runtime.process is None
    assert len(started)==1 and runtime.timer is None


def test_a_busy_policy_change_is_rejected_without_interrupting_or_deferring_it(worker,tmp_path):
    runtime,entry,payload,started,_=worker
    runtime.configure_memory('hot',300,2)
    gate={**payload,'messages':[{'role':'user','content':'gate'}],
          'started_file':str(tmp_path/'started'),'release_file':str(tmp_path/'release')}
    with ThreadPoolExecutor(max_workers=1) as pool:
        future=pool.submit(runtime.run,entry,gate,3)
        wait_until(lambda: Path(gate['started_file']).exists())
        assert runtime.configure_memory('cold',60,1) is False
        assert runtime.status()['memory_mode']=='hot' and runtime.cpu_threads==2
        assert started[0].poll() is None
        Path(gate['release_file']).write_text('continue')
        assert future.result(timeout=4)['worker_pid']==started[0].pid
    assert runtime.process is started[0] and runtime.timer is None


def test_cancelled_idle_callback_cannot_evict_a_recent_or_active_request(worker,tmp_path):
    runtime,entry,payload,started,_=worker
    runtime.configure_memory('auto',.2,1)
    runtime.run(entry,payload,3)
    stale=runtime.timer
    gate={**payload,'messages':[{'role':'user','content':'gate'}],
          'started_file':str(tmp_path/'started'),'release_file':str(tmp_path/'release')}
    with ThreadPoolExecutor(max_workers=1) as pool:
        future=pool.submit(runtime.run,entry,gate,3)
        wait_until(lambda: Path(gate['started_file']).exists())
        stale.function(*stale.args,**stale.kwargs)
        assert started[0].poll() is None
        Path(gate['release_file']).write_text('continue')
        future.result(timeout=4)
    stale.function(*stale.args,**stale.kwargs)
    assert runtime.process is started[0] and started[0].poll() is None
    runtime.configure_memory('hot',.2,1)


def test_auto_callback_retries_when_a_short_policy_operation_owns_the_lock(worker):
    runtime,entry,payload,started,_=worker
    runtime.configure_memory('auto',.05,1)
    runtime.run(entry,payload,3)
    runtime.operation.acquire()
    try:
        time.sleep(.13)
        assert started[0].poll() is None
    finally:
        runtime.operation.release()
    wait_until(lambda: runtime.process is None)
    assert started[0].poll() is not None


def test_hot_change_invalidates_an_already_dispatched_auto_callback(worker):
    runtime,entry,payload,started,_=worker
    runtime.configure_memory('auto',.05,1)
    runtime.run(entry,payload,3)
    stale=runtime.timer
    runtime.configure_memory('hot',.05,1)
    stale.function(*stale.args,**stale.kwargs)
    time.sleep(.1)
    assert runtime.process is started[0] and started[0].poll() is None


def test_cold_releases_even_a_context_rejection(worker):
    runtime,entry,payload,started,_=worker
    runtime.configure_memory('cold',300,1)
    with pytest.raises(chat_runtime.ContextBudgetError):
        runtime.run(entry,{**payload,'messages':[{'role':'user','content':'context'}]},3)
    assert started[0].poll() is not None and runtime.process is None


def test_thread_policy_reloads_on_next_task_and_keeps_one_worker(worker):
    runtime,entry,payload,started,_=worker
    runtime.configure_memory('hot',300,1)
    first=runtime.run(entry,payload,3)
    assert first['configured_threads']==1
    assert runtime.configure_memory('hot',300,2)
    assert len(started)==1 and started[0].poll() is None
    second=runtime.run(entry,payload,3)
    assert started[0].poll() is not None and second['worker_pid']!=first['worker_pid']
    assert second['configured_threads']==2 and runtime.status()['loaded_cpu_threads']==2


def test_explicit_memory_application_never_creates_a_runtime_or_loads_weights(tmp_path,monkeypatch):
    store=Store(tmp_path)
    before=deepcopy(store.data)
    monkeypatch.setattr(chat_runtime.subprocess,'Popen',lambda *a,**kw:pytest.fail('Memory settings must not preload a model'))
    assert chat_runtime.apply_runtime_memory(store,memory('hot',2))
    assert chat_runtime._registry.get(store) is None and store.data==before
    store.data['model_memory_settings']=memory('cold',3,2)
    status=chat_runtime.runtime_status(store)
    assert not status['worker_running'] and status['memory_mode']=='cold'
    assert status['cpu_threads']==3 and status['idle_timeout_seconds']==120


def test_run_local_uses_saved_memory_policy_and_later_idle_overrides(tmp_path,monkeypatch):
    script=tmp_path/'worker.py';script.write_text(WORKER,encoding='utf-8')
    monkeypatch.setattr(chat_runtime,'worker_command',lambda:[sys.executable,'-u',str(script)])
    store=Store(tmp_path/'data')
    entry={'id':'fixture','filename':'weights.gguf','chat_format':'chatml'}
    path=store.root/'chat/models/fixture/weights.gguf';path.parent.mkdir(parents=True);path.write_bytes(b'GGUF fixture')
    try:
        store.data['model_memory_settings']=memory('cold',1)
        first=chat_runtime.run_local(store,entry,[{'role':'user','content':'Hello'}],'reply',32,0,3)
        assert not chat_runtime.runtime_status(store)['worker_running']
        store.data['model_memory_settings']=memory('hot',2)
        second=chat_runtime.run_local(store,entry,[{'role':'user','content':'Hello'}],'reply',32,0,3)
        third=chat_runtime.run_local(store,entry,[{'role':'user','content':'Hello'}],'expression',32,0,3)
        assert second['worker_pid']!=first['worker_pid'] and second['worker_pid']==third['worker_pid']
        assert chat_runtime.apply_runtime_memory(store,memory('auto',2,2))
        status=chat_runtime.runtime_status(store)
        assert status['memory_mode']=='auto' and status['idle_timeout_seconds']==120
        assert 0<=status['release_in_seconds']<=120
        assert store.data['model_memory_settings']['ai_mode']=='hot'
    finally:
        chat_runtime.close_runtime(store)


@pytest.mark.parametrize('mode,idle,threads',[('invalid',60,1),('hot',0,1),('auto',float('inf'),1),('cold',60,65),('hot',60,True)])
def test_invalid_memory_settings_leave_the_previous_policy_unchanged(worker,mode,idle,threads):
    runtime,*_=worker
    before=(runtime.memory_mode,runtime.idle_seconds,runtime.cpu_threads)
    with pytest.raises(ValueError):
        runtime.configure_memory(mode,idle,threads)
    assert (runtime.memory_mode,runtime.idle_seconds,runtime.cpu_threads)==before


def fake_library():
    models=[]
    class Model:
        def __init__(self,**kwargs):
            self.values=kwargs;self.closed=False
            self._model=SimpleNamespace(add_bos_token=lambda:True)
            models.append(self)
        def tokenize(self,*args,**kwargs): return [1,2,3]
        def n_ctx(self): return 4096
        def create_completion(self,**kwargs): return {'choices':[{'text':'Fixture reply.'}],'usage':{}}
        def close(self): self.closed=True
    return SimpleNamespace(Llama=Model,llama_supports_gpu_offload=lambda:False),models


def native_payload(threads=0):
    return {'model_path':'fixture.gguf','device':'cpu','chat_format':'chatml','context_length':4096,
            'messages':[{'role':'user','content':'Hello'}],'mode':'reply','max_tokens':32,'temperature':0,'cpu_threads':threads}


def test_explicit_cpu_limit_caps_decode_and_prompt_batch_and_reloads_both(monkeypatch):
    monkeypatch.setattr(chat_worker.os,'cpu_count',lambda:16)
    worker=chat_worker.Worker();worker.library,models=fake_library()
    try:
        worker.run(native_payload(0))
        assert models[0].values['n_threads']==8 and models[0].values['n_threads_batch']==16
        worker.run(native_payload(8))
        assert models[0].closed and len(models)==2
        assert models[1].values['n_threads']==models[1].values['n_threads_batch']==8
        assert worker.run(native_payload(8))['reused_model'] and len(models)==2
    finally:
        worker.close()


def test_effective_cpu_limit_clamps_to_hardware_without_unnecessary_reload(monkeypatch):
    monkeypatch.setattr(chat_worker.os,'cpu_count',lambda:4)
    worker=chat_worker.Worker();worker.library,models=fake_library()
    try:
        result=worker.run(native_payload(64))
        assert result['cpu_threads']==result['cpu_threads_batch']==4
        assert models[0].values['n_threads']==models[0].values['n_threads_batch']==4
        assert worker.run(native_payload(4))['reused_model'] and len(models)==1
    finally:
        worker.close()


@pytest.mark.parametrize('threads',[-1,65,1.5,'4',True])
def test_worker_rejects_invalid_cpu_limits_before_loading(threads):
    worker=chat_worker.Worker();worker.library,models=fake_library()
    with pytest.raises(ValueError,match='CPU thread'):
        worker.run(native_payload(threads))
    assert models==[]
