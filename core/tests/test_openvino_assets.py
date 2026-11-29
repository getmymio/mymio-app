"""Prepared variants retain their own verified files and never change defaults."""
from copy import deepcopy
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
from types import SimpleNamespace
import sysconfig

import pytest

from mymio_heart import openvino_assets as assets
from mymio_heart.openvino_trial import COMMIT,SOURCE_SHA256,PACKAGES,atomic_json
from mymio_heart.omnivoice_runtime import checkpoint_fingerprint
from mymio_heart.storage import Store
from omni_test_helpers import bundle
from test_openvino_trial import wav


def graph(path,*,fp32=True):
    layers=[]
    for index,(name,kind) in enumerate((('input_ids','i64'),('audio_mask','boolean'),('attention_mask','boolean'),('position_ids','i64'))):
        layers.append(f'<layer id="{index}" name="{name}" type="Parameter"><data element_type="{kind}"/></layer>')
    for index,(name,kind,port) in enumerate((('/embed_tokens/Gather','Gather',0),('/audio_embeddings/Gather','Gather',0),('/audio_heads/MatMul','MatMul',1))):
        number=4+index*2
        layers.append(f'<layer id="{number}" name="weight{number}" type="Const"><data element_type="{"f32" if fp32 else "f16"}" offset="{index*32}" size="32"/></layer>')
        layers.append(f'<layer id="{number+1}" name="{name}" type="{kind}"/>')
    layers.append('<layer id="10" name="quantizer" type="FakeQuantize"/>')
    edges=''.join(f'<edge from-layer="{4+i*2}" to-layer="{5+i*2}" to-port="{port}"/>' for i,port in enumerate((0,0,1)))
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text('<net version="11"><layers>'+''.join(layers)+'</layers><edges>'+edges+'</edges></net>','utf-8')
    path.with_suffix('.bin').write_bytes(b'weights!'*16)


@pytest.fixture
def fixture(tmp_path,monkeypatch):
    monkeypatch.setattr(assets,'WORKSPACE_ROOT',tmp_path)
    source=Store(tmp_path/'source');target=Store(tmp_path/'target')
    checkpoint=bundle(tmp_path/'active-models')
    folder=source.root/'openvino-trials/trials/trial-one';folder.mkdir(parents=True)
    xml=folder/'work/openvino/omnivoice-step-int8.xml';graph(xml)
    corpus=[f'Zdanie kalibracyjne numer {i} jest wyraźne.' for i in range(10)]
    request={'trial_root':str(folder),'checkpoint':checkpoint,'checkpoint_identity':checkpoint_fingerprint(checkpoint),
        'test_text':'Cześć, to jest nowe zdanie.','reference_sha256':'a'*64,'calibration_prompts':corpus,
        'calibration_steps':16,'language':'pl','seed':42,'num_step':16}
    atomic_json(folder/'request.json',request)
    atomic_json(folder/'trial.json',{'id':'trial-one','status':'complete','source_commit':COMMIT,'profile_name':'Polski głos','language':'pl'})
    quant={'ir_sha256':assets._sha(xml),'ir_weights_sha256':assets._sha(xml.with_suffix('.bin')),
           'ir_weights_bytes':128,'embedding_gather_fp32':True,'audio_heads_fp32':True,'codec_fp32':True}
    atomic_json(folder/'quantize-result.json',{'stage':'quantize','complete':True,'result':quant})
    atomic_json(folder/'calibrate-result.json',{'stage':'calibrate','complete':True,'result':{'samples':160,'language':'pl',
        'prompt_sha256':hashlib.sha256(json.dumps(corpus,ensure_ascii=False).encode()).hexdigest()}})
    for stage,name in (('baseline','baseline'),('trial','openvino')):
        pcm=wav(folder/(name+'.wav'))
        result={key:request[key] for key in ('language','seed','num_step','reference_sha256')}
        result.update(expected_text=request['test_text'],measurements=[{'audio_sha256':pcm['sha256']}])
        atomic_json(folder/(stage+'-result.json'),{'stage':stage,'complete':True,'result':result})
    managed=tmp_path/'.runtime/native/openvino/tools';managed.mkdir(parents=True)
    python=managed/'runtime/Scripts/python.exe';python.parent.mkdir(parents=True);python.write_bytes(b'python fixture')
    atomic_json(managed/'published.json',{'fixture':True})
    atomic_json(managed/'installed.json',{'source_commit':COMMIT,'source_sha256':SOURCE_SHA256,'packages':list(PACKAGES),'managed':True})
    constraint=managed/'production-runtime-constraints.txt'
    constraint.write_text(''.join(name+'=='+importlib.metadata.version(name)+'\n' for name in ('torch','torchaudio','transformers')),'utf-8')
    tools={'tools_root':str(managed),'tools_python':str(python),'source_commit':COMMIT,'source_sha256':SOURCE_SHA256,
        'runtime_versions':dict(item.split('==') for item in PACKAGES),
        'tool_files':[{'path':str(path),'sha256':assets._sha(path),'identity':list(assets._identity(path))}
                      for path in (python,managed/'installed.json',constraint)]}
    monkeypatch.setattr(assets,'_tools',lambda root:deepcopy(tools))
    monkeypatch.setattr(assets,'_managed_tools',lambda value:value)
    return source,target,checkpoint,folder,xml,tools


def test_readiness_is_read_only_before_explicit_preparation(fixture):
    source,target,*_=fixture;before=target.path.read_bytes()
    assert assets.readiness(target)=={'prepared':False,'available':False,'selected_variant_id':None,'variants':[],'candidates':[],
        'message':'Prepare a completed OpenVINO trial before choosing this CPU backend.'}
    assert not (target.root/'openvino').exists() and target.path.read_bytes()==before


def test_trusted_preparation_hardlinks_and_survives_original_research_archival(fixture,tmp_path):
    source,target,checkpoint,folder,xml,*_=fixture;before=target.path.read_bytes()
    artifact=assets.prepare_trusted_trial(target,source.root,'trial-one')
    assert Path(artifact['xml_path']).samefile(xml) and Path(artifact['bin_path']).samefile(xml.with_suffix('.bin'))
    assert artifact['bin_hash_provenance']=='producer_sha256'
    assert artifact['recipe']['static_reshape'] is False and artifact['profile_name']=='Polski głos'
    assert assets.readiness(target)['available'] and assets.resolve_variant(target,checkpoint)
    assert target.path.read_bytes()==before
    source.root.rename(tmp_path/'archived-research')
    assert assets.resolve_variant(target,checkpoint)['variant_id']==artifact['variant_id']
    assert assets.readiness(target)['available']
    provenance=Path(artifact['ir_path']).parent/'provenance'
    assert (provenance/'request.json').is_file() and (provenance/'quantize-result.json').is_file()


def test_normal_api_can_only_prepare_its_own_completed_trial(fixture):
    source,target,checkpoint,*_=fixture
    with pytest.raises(FileNotFoundError):assets.prepare_trial_variant(target,'trial-one')
    before=source.path.read_bytes();artifact=assets.prepare_trial_variant(source,'trial-one')
    assert artifact['source_trial_id']=='trial-one' and source.path.read_bytes()==before


def test_producer_bin_hash_is_required_and_legacy_trusted_adoption_is_labelled(fixture):
    source,target,checkpoint,folder,*_=fixture
    path=folder/'quantize-result.json';row=json.loads(path.read_text('utf-8'));row['result'].pop('ir_weights_sha256');atomic_json(path,row)
    with pytest.raises(ValueError,match='producer SHA256'):assets.prepare_trial_variant(source,'trial-one')
    artifact=assets.prepare_trusted_trial(target,source.root,'trial-one')
    assert artifact['producer_bin_sha256'] is None
    assert artifact['bin_hash_provenance']=='legacy_trusted_adoption_sha256'


@pytest.mark.parametrize('change',['binary','graph','tools','model','manifest'])
def test_changed_assets_cannot_be_resolved_or_reused(fixture,change):
    source,target,checkpoint,folder,xml,tools=fixture
    artifact=assets.prepare_trusted_trial(target,source.root,'trial-one')
    paths={'binary':Path(artifact['bin_path']),'graph':Path(artifact['ir_path']),
           'tools':Path(tools['tools_python']),'model':Path(checkpoint['path'])/'model.safetensors',
           'manifest':Path(artifact['ir_path']).parent/'manifest.json'}
    path=paths[change]
    if change=='manifest':
        value=json.loads(path.read_text('utf-8'));value['recipe']['static_reshape']=True;atomic_json(path,value)
    else:path.write_bytes(b'changed asset bytes')
    assert assets.resolve_variant(target,checkpoint) is None
    if change!='model':assert assets.readiness(target)['available'] is False


def test_prepare_preserves_prior_selection_and_explicit_select_changes_only_registry(fixture):
    source,target,checkpoint,folder,xml,*_=fixture
    first=assets.prepare_trusted_trial(target,source.root,'trial-one');before=target.path.read_bytes()
    row=json.loads((folder/'request.json').read_text('utf-8'));row['calibration_prompts'][0]='Inne poprawne zdanie kalibracyjne.';atomic_json(folder/'request.json',row)
    calibration=json.loads((folder/'calibrate-result.json').read_text('utf-8'));calibration['result']['prompt_sha256']=hashlib.sha256(json.dumps(row['calibration_prompts'],ensure_ascii=False).encode()).hexdigest();atomic_json(folder/'calibrate-result.json',calibration)
    second=assets.prepare_trusted_trial(target,source.root,'trial-one')
    assert first['variant_id']!=second['variant_id']
    assert assets.readiness(target)['selected_variant_id']==first['variant_id']
    assets.select_variant(target,second['variant_id'])
    assert assets.readiness(target)['selected_variant_id']==second['variant_id'] and target.path.read_bytes()==before


def test_matching_checkpoint_respects_only_the_selected_variant(fixture):
    source,target,checkpoint,*_=fixture;assets.prepare_trusted_trial(target,source.root,'trial-one')
    changed={**checkpoint,'revision':'b'*40}
    assert assets.resolve_variant(target,changed) is None
    assert assets.resolve_variant(target,{**checkpoint,'adapter_path':'adapter.safetensors'}) is None


@pytest.mark.parametrize('bad',['fp16','incomplete','truncated','prompt','audio','producer_hash'])
def test_invalid_or_incomplete_trials_never_publish(fixture,bad):
    source,target,checkpoint,folder,xml,*_=fixture
    if bad=='fp16':
        graph(xml,fp32=False);row=json.loads((folder/'quantize-result.json').read_text('utf-8'));row['result']['ir_sha256']=assets._sha(xml);atomic_json(folder/'quantize-result.json',row)
    elif bad=='incomplete':
        row=json.loads((folder/'trial.json').read_text('utf-8'));row['status']='failed';atomic_json(folder/'trial.json',row)
    elif bad=='truncated':xml.with_suffix('.bin').write_bytes(b'short')
    elif bad=='prompt':
        row=json.loads((folder/'request.json').read_text('utf-8'));row['calibration_prompts'][0]='A changed phrase after calibration.';atomic_json(folder/'request.json',row)
    elif bad=='audio':(folder/'openvino.wav').write_bytes(b'RIFF incomplete')
    else:
        row=json.loads((folder/'quantize-result.json').read_text('utf-8'));row['result']['ir_weights_sha256']='0'*64;atomic_json(folder/'quantize-result.json',row)
    with pytest.raises((ValueError,EOFError)):assets.prepare_trusted_trial(target,source.root,'trial-one')
    assert not assets.readiness(target)['prepared'] and not (target.root/'openvino/registry.json').exists()


def test_readiness_does_not_rehash_large_assets_or_create_files(fixture,monkeypatch):
    source,target,*_=fixture;assets.prepare_trusted_trial(target,source.root,'trial-one')
    def forbidden(*args):raise AssertionError('UI readiness must not hash package/model gigabytes.')
    monkeypatch.setattr(assets,'_sha',forbidden)
    assert assets.readiness(target)['available'] is True


@pytest.mark.parametrize('bad',[None,'unknown','checksum','escape'])
def test_managed_publication_accepts_only_recorded_verified_package_payloads(tmp_path,monkeypatch,bad):
    import base64
    runtime=tmp_path/'runtime';site=runtime/'Lib/site-packages';site.mkdir(parents=True)
    file=site/'package.py';file.write_bytes(b'verified package code')
    (site/'mymio-base-runtime.pth').write_text(sysconfig.get_path('purelib')+'\n','utf-8')
    digest=bytes.fromhex(assets._sha(file)) if bad!='checksum' else b'0'*32
    entry=SimpleNamespace(hash=SimpleNamespace(mode='sha256',value=base64.urlsafe_b64encode(digest).decode().rstrip('=')))
    target=tmp_path/'escaped.py' if bad=='escape' else file
    if bad=='escape':target.write_bytes(b'external payload')
    distribution=SimpleNamespace(files=[entry],locate_file=lambda item:target)
    monkeypatch.setattr(assets.importlib.metadata,'distributions',lambda **kwargs:[distribution])
    if bad=='unknown':(site/'unregistered.pth').write_text('import unknown_code','utf-8')
    if bad is None:
        payload=assets._package_payload(site,runtime)
        assert list(payload)==['package.py'] and payload['package.py']['sha256']==assets._sha(file)
    else:
        with pytest.raises(ValueError):assets._package_payload(site,runtime)


def test_future_quantization_receipt_records_producer_binary_sha256(tmp_path,monkeypatch):
    import sys
    from types import ModuleType
    from mymio_heart import openvino_trial_worker
    xml=tmp_path/'work/openvino/omnivoice-step-int8.xml'
    def publish():xml.parent.mkdir(parents=True);xml.write_bytes(b'graph');xml.with_suffix('.bin').write_bytes(b'quantized binary')
    scripts=ModuleType('omnivoice.scripts');scripts.quantize_openvino=SimpleNamespace(main=publish)
    monkeypatch.setitem(sys.modules,'omnivoice.scripts',scripts)
    result=openvino_trial_worker.quantize({'trial_root':str(tmp_path),'calibration_prompts':['sentence']*10,'calibration_steps':16})
    assert result['ir_weights_sha256']==assets._sha(xml.with_suffix('.bin'))
    assert result['ir_sha256']==assets._sha(xml) and result['codec_fp32'] is True
