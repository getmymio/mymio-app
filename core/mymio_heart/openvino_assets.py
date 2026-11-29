"""Verified OpenVINO variants, independent of production settings and metadata.

Publishing links the completed trial's IR files on the active volume; it never
duplicates generator weights, relocates a Windows virtual environment, installs
packages, loads a native model, or switches the requested speech backend.
"""
from __future__ import annotations

from collections import OrderedDict
from copy import deepcopy
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import threading
import wave
import xml.etree.ElementTree as ET
import zipfile

from .openvino_trial import COMMIT, SOURCE_SHA256, PACKAGES, atomic_json, now, owned
from .storage import safe_id, new_id


WORKSPACE_ROOT=Path(__file__).resolve().parents[2]
FORMAT=1
MAX_VARIANTS=12
MAX_JSON=2*1024*1024
MAX_XML=32*1024*1024
_LOCK=threading.RLock()
_DIGESTS=OrderedDict()


def _json(path):
    path=Path(path)
    if path.stat().st_size>MAX_JSON:raise ValueError('An OpenVINO receipt is unexpectedly large.')
    value=json.loads(path.read_text('utf-8'))
    if not isinstance(value,dict):raise ValueError('The OpenVINO receipt is not an object.')
    return value


def _canonical(value):
    return json.dumps(value,sort_keys=True,ensure_ascii=False,separators=(',',':'),allow_nan=False)


def _identity(path):
    info=Path(path).stat()
    if not Path(path).is_file():raise ValueError('A required OpenVINO asset is unavailable.')
    return (info.st_size,info.st_mtime_ns,info.st_ctime_ns,info.st_ino)


def _sha(path):
    path=Path(path).resolve();before=_identity(path);key=(str(path),*before)
    with _LOCK:
        if key in _DIGESTS:
            value=_DIGESTS[key];_DIGESTS.move_to_end(key);return value
    with path.open('rb') as stream:value=hashlib.file_digest(stream,'sha256').hexdigest()
    if _identity(path)!=before:raise ValueError('An OpenVINO asset changed while its contents were being verified.')
    with _LOCK:
        _DIGESTS[key]=value
        while len(_DIGESTS)>512:_DIGESTS.popitem(last=False)
    return value


def _verified_file(path,expected,identity,*,hashes):
    current=_identity(path)
    if current[0]!=identity[0]:raise ValueError('A prepared OpenVINO asset has changed size.')
    if hashes:
        if _sha(path)!=expected:raise ValueError('A prepared OpenVINO asset no longer matches its verified contents.')
    elif list(current)!=identity:
        # Link-count or timestamp changes can be harmless. Only a prior full
        # check under the new complete stat identity can clear that state.
        with _LOCK:cached=_DIGESTS.get((str(Path(path).resolve()),*current))
        if cached!=expected:raise ValueError('A prepared OpenVINO asset changed since validation. Recheck it before use.')


def _fingerprint(xml_hash,bin_hash,identity,recipe,tools):
    return hashlib.sha256(_canonical({'xml':xml_hash,'bin':bin_hash,'model':identity,'recipe':recipe,
        'source':COMMIT,'runtime':tools['runtime_versions'],'tools':tools['tool_files']}).encode()).hexdigest()


def _root(store):return owned(store.root,store.root/'openvino')


def _registry(store):
    try:
        value=_json(_root(store)/'registry.json')
        if value.get('format')!=FORMAT or not isinstance(value.get('variants'),list) or len(value['variants'])>MAX_VARIANTS:
            raise ValueError('The prepared OpenVINO registry is invalid.')
        return value
    except FileNotFoundError:return {'format':FORMAT,'selected_variant_id':None,'variants':[]}


def selected_render_stamp(store):
    """Cheap cache invalidation for selected assets. Worker admission verifies hashes."""
    try:
        identifier = _registry(store).get('selected_variant_id')
        if not identifier:
            return None
        root = _root(store)
        folder = owned(root, root / 'variants' / safe_id(identifier))
        files = []
        for name in ('manifest.json', 'model.xml', 'model.bin'):
            path = folder / name
            files.append(_identity(path) if path.is_file() else None)
        return identifier, tuple(files)
    except (OSError, ValueError, TypeError):
        return None


def checkpoint_identity(checkpoint):
    """Verify actual local generator, tokenizer and codec contents once per stat."""
    from .omnivoice_runtime import model_files
    if checkpoint.get('adapter_path'):raise ValueError('Prepared OpenVINO variants do not support LoRA adapters. Use PyTorch for this voice.')
    root=Path(checkpoint.get('path') or '').resolve()
    expected={item['filename']:item for item in checkpoint.get('files',[]) if isinstance(item,dict) and 'filename' in item}
    files=[]
    for path in sorted(model_files(checkpoint)):
        if path.stat().st_size<=0:raise ValueError('The local OmniVoice bundle contains an empty model asset.')
        path=owned(root,path);name=path.relative_to(root).as_posix();digest=_sha(path)
        registered=expected.get(name)
        if registered and (registered.get('sha256') and registered['sha256']!=digest or registered.get('size_bytes') and registered['size_bytes']!=path.stat().st_size):
            raise ValueError('The local OmniVoice model changed. Repair it before preparing or using OpenVINO.')
        files.append({'name':name,'size_bytes':path.stat().st_size,'sha256':digest})
    return {'engine':'omnivoice','model':'OmniVoice','revision':checkpoint.get('revision'),'files':files}


def _ir_protections(xml,bin_path):
    if xml.stat().st_size>MAX_XML:raise ValueError('The OpenVINO graph exceeds its bounded size.')
    data=xml.read_bytes()
    if b'<!DOCTYPE' in data.upper() or b'<!ENTITY' in data.upper():raise ValueError('External or expanded XML entities are not supported in prepared graphs.')
    try:root=ET.fromstring(data)
    except ET.ParseError as error:raise ValueError('The completed OpenVINO graph is not valid XML.') from error
    layers=root.find('layers');edges=root.find('edges')
    if root.tag!='net' or root.get('version')!='11' or layers is None or edges is None:raise ValueError('This is not the supported OpenVINO IR graph format.')
    by_id={node.get('id'):node for node in layers};by_name={node.get('name'):node for node in layers}
    parameters={node.get('name'):(node.find('data').get('element_type') if node.find('data') is not None else None)
                for node in layers if node.get('type')=='Parameter'}
    if parameters!={'input_ids':'i64','audio_mask':'boolean','attention_mask':'boolean','position_ids':'i64'}:
        raise ValueError('This graph does not expose the expected OmniVoice diffusion inputs.')
    if not any(node.get('type')=='FakeQuantize' for node in layers):raise ValueError('This completed graph does not contain the expected calibrated INT8 generator.')
    for name,port,kind in (('/embed_tokens/Gather','0','Gather'),('/audio_embeddings/Gather','0','Gather'),('/audio_heads/MatMul','1','MatMul')):
        node=by_name.get(name)
        if node is None or node.get('type')!=kind:raise ValueError('The graph is missing a required protected embedding or audio-head operation.')
        link=next((edge for edge in edges if edge.get('to-layer')==node.get('id') and edge.get('to-port')==port),None)
        source=by_id.get(link.get('from-layer')) if link is not None else None
        attributes=source.find('data') if source is not None else None
        if source is None or source.get('type')!='Const' or attributes is None or attributes.get('element_type')!='f32':
            raise ValueError('The graph does not preserve FP32 embedding lookups and audio heads.')
    size=bin_path.stat().st_size
    for node in layers:
        if node.get('type')=='Const':
            attrs=node.find('data')
            if attrs is None:raise ValueError('An OpenVINO constant has no data bounds.')
            try:offset,length=int(attrs.get('offset','-1')),int(attrs.get('size','-1'))
            except ValueError as error:raise ValueError('An OpenVINO constant has invalid data bounds.') from error
            if offset<0 or length<0 or offset+length>size:raise ValueError('The OpenVINO binary weights are truncated or mismatched.')
    return {'embedding_gather_fp32':True,'audio_heads_fp32':True,'codec_fp32':True,'quantization':'int8',
            'dynamic_shapes_required':True,'static_reshape':False}


def _tools(root):
    return _inspect_tools(owned(root,root/'openvino-trials/tools'))


def _inspect_tools(tools):
    receipt=_json(tools/'installed.json')
    if receipt.get('source_commit')!=COMMIT or receipt.get('source_sha256')!=SOURCE_SHA256 or receipt.get('packages')!=list(PACKAGES) or receipt.get('production_packages_modified') is not False:
        raise ValueError('The isolated OpenVINO tools have not passed the pinned source and package checks.')
    runtime=owned(tools,tools/'runtime');python=owned(runtime,runtime/('Scripts/python.exe' if os.name=='nt' else 'bin/python'))
    if python.stat().st_size<=0:raise ValueError('The isolated OpenVINO Python runtime is empty.')
    site=owned(runtime,runtime/('Lib/site-packages' if os.name=='nt' else f'lib/python{sysconfig.get_python_version()}/site-packages'))
    archive=owned(tools,tools/'source.zip')
    if _sha(archive)!=SOURCE_SHA256:raise ValueError('The isolated fork source archive changed after installation.')
    metadata={distribution.metadata['Name'].casefold().replace('_','-'):distribution.version
              for distribution in importlib.metadata.distributions(path=[str(site)])}
    for package in PACKAGES:
        name,version=package.split('==')
        if metadata.get(name)!=version:raise ValueError('The prepared OpenVINO tools no longer match their pinned package versions.')
    paths=[python,runtime/'pyvenv.cfg',site/'mymio-base-runtime.pth',tools/'installed.json',tools/'production-runtime-constraints.txt']
    with zipfile.ZipFile(archive) as source:
        members=[item for item in source.infolist() if '/omnivoice/' in item.filename and item.filename.endswith('.py')]
        if not members or len(members)>512:raise ValueError('The pinned fork package layout is invalid.')
        for item in members:
            name=Path(*Path(item.filename).parts[1:]);target=owned(site,site/name)
            if _sha(target)!=hashlib.sha256(source.read(item)).hexdigest():raise ValueError('The installed isolated fork source changed. Repair the OpenVINO trial tools.')
            paths.append(target)
    # The compiled runtime and plugin binaries form part of the cache identity.
    for package in ('openvino',):
        directory=owned(site,site/package)
        paths.extend(path for path in directory.rglob('*') if path.is_file() and path.suffix.lower() in ('.dll','.pyd','.so','.dylib'))
    if len(paths)>1024:raise ValueError('The isolated tool runtime contains an unexpected number of native files.')
    files=[{'path':str(path.resolve()),'sha256':_sha(path),'identity':list(_identity(path))} for path in sorted(set(paths))]
    return {'tools_root':str(tools),'tools_python':str(python),'source_commit':COMMIT,'source_sha256':SOURCE_SHA256,
            'runtime_versions':dict(package.split('==') for package in PACKAGES),'tool_files':files}


def _site(runtime):
    return runtime/('Lib/site-packages' if os.name=='nt' else f'lib/python{sysconfig.get_python_version()}/site-packages')


def _package_payload(site,runtime):
    """Only installed wheel RECORD payloads and our plain Main path are linked."""
    import base64
    expected={}
    for distribution in importlib.metadata.distributions(path=[str(site)]):
        files=distribution.files
        if files is None:raise ValueError('An isolated package has no installation record; repair the optional tools first.')
        for entry in files:
            path=Path(distribution.locate_file(entry)).resolve()
            if not path.is_relative_to(site.resolve()):
                if path.is_relative_to((runtime/'Scripts').resolve()) or path.is_relative_to((runtime/'bin').resolve()):continue
                raise ValueError('An isolated package record points outside its own runtime.')
            if '__pycache__' in path.parts or path.suffix=='.pyc':continue
            name=path.relative_to(site.resolve()).as_posix()
            value=_sha(path)
            if entry.hash:
                if entry.hash.mode!='sha256':raise ValueError('An isolated package uses an unsupported payload checksum.')
                registered=base64.urlsafe_b64decode(entry.hash.value+'='*((-len(entry.hash.value))%4)).hex()
                if registered!=value:raise ValueError('An isolated package payload changed after installation. Repair the tools first.')
            expected[name]={'source':path,'sha256':value,'size_bytes':path.stat().st_size}
    own=site/'mymio-base-runtime.pth'
    if own.read_text('utf-8')!=sysconfig.get_path('purelib')+'\n':raise ValueError('The isolated runtime no longer shares the current Main package path safely.')
    for path in site.rglob('*'):
        if not path.is_file() or '__pycache__' in path.parts or path.suffix=='.pyc':continue
        name=path.relative_to(site).as_posix()
        if name!='mymio-base-runtime.pth' and name not in expected:
            raise ValueError('An unregistered file exists in the optional tool environment. Repair it before publication: '+name)
    return expected


def _owned_command(command,folder,label,timeout=120):
    """Model-free environment creation/probe, with bounded owned processes."""
    from .owned_native_process import spawn_owned
    from .voice_import_source import _terminate
    environment=dict(os.environ,PYTHONUTF8='1',PYTHONIOENCODING='utf-8',CUDA_VISIBLE_DEVICES='',
        HF_HUB_OFFLINE='1',TRANSFORMERS_OFFLINE='1',HF_HUB_DISABLE_TELEMETRY='1',DO_NOT_TRACK='1',
        PIP_NO_CACHE_DIR='1',TMP=str(folder/'tmp'),TEMP=str(folder/'tmp'),TMPDIR=str(folder/'tmp'))
    (folder/'tmp').mkdir(exist_ok=True)
    options={'creationflags':subprocess.CREATE_NO_WINDOW|subprocess.CREATE_NEW_PROCESS_GROUP} if os.name=='nt' else {'start_new_session':True}
    with (folder/(label+'.stdout.log')).open('wb') as output,(folder/(label+'.stderr.log')).open('wb') as errors:
        process,guard=spawn_owned([str(item) for item in command],stdin=subprocess.DEVNULL,stdout=output,stderr=errors,
            cwd=folder,env=environment,**options)
        try:
            process.wait(timeout=timeout)
            if process.returncode:raise RuntimeError('The managed OpenVINO '+label+' did not pass. Its bounded diagnostic logs are retained in the managed runtime directory.')
            if (folder/(label+'.stdout.log')).stat().st_size>1024*1024 or (folder/(label+'.stderr.log')).stat().st_size>1024*1024:
                raise RuntimeError('The managed OpenVINO probe produced an unexpected amount of diagnostic output.')
        finally:
            try:_terminate(process)
            finally:
                if guard is not None:guard.close()


def _managed_tools(source):
    """Publish a new venv in its final app-owned location; never move a venv."""
    tools=Path(source['tools_root']);runtime=tools/'runtime';site=_site(runtime)
    payload=_package_payload(site,runtime)
    main_versions={name:importlib.metadata.version(name) for name in ('torch','torchaudio','transformers')}
    fingerprint=hashlib.sha256(_canonical({'source':COMMIT,'packages':source['runtime_versions'],
        'python_abi':list(sys.version_info[:2]),'main_site':sysconfig.get_path('purelib'),'main_versions':main_versions,
        'payload':[{key:value for key,value in item.items() if key!='source'}|{'name':name} for name,item in sorted(payload.items())]}).encode()).hexdigest()
    base=owned(WORKSPACE_ROOT,WORKSPACE_ROOT/'.runtime/native/openvino');base.mkdir(parents=True,exist_ok=True)
    target=owned(base,base/fingerprint[:24])
    if (target/'published.json').is_file():
        published=_json(target/'published.json')
        if published.get('runtime_fingerprint')!=fingerprint:raise ValueError('A managed OpenVINO runtime has mismatched publication provenance.')
        return _inspect_tools(target)
    if target.exists():raise RuntimeError('This managed OpenVINO runtime has an unfinished preparation. Inspect its retained logs before preparing it again.')
    target.mkdir()
    atomic_json(target/'preparing.json',{'runtime_fingerprint':fingerprint,'started_at':now(),'model_load':False})
    destination=target/'runtime'
    _owned_command([sys.executable,'-m','venv','--system-site-packages','--without-pip',destination],target,'create-environment')
    destsite=_site(destination);destsite.mkdir(parents=True,exist_ok=True)
    for name,item in payload.items():
        path=owned(destsite,destsite/Path(name));path.parent.mkdir(parents=True,exist_ok=True)
        if path.exists():raise ValueError('A fresh managed runtime unexpectedly contains an installed payload file.')
        try:os.link(item['source'],path)
        except OSError as error:raise RuntimeError('The managed OpenVINO environment needs same-volume hardlinks; no large package copy was made.') from error
    (destsite/'mymio-base-runtime.pth').write_text(sysconfig.get_path('purelib')+'\n','utf-8')
    shutil.copyfile(tools/'source.zip',target/'source.zip')
    shutil.copyfile(tools/'production-runtime-constraints.txt',target/'production-runtime-constraints.txt')
    python=destination/('Scripts/python.exe' if os.name=='nt' else 'bin/python')
    expected=source['runtime_versions']
    probe="import sys,json,pathlib,importlib.metadata as m,torch,omnivoice,openvino,onnx,nncf;assert pathlib.Path(sys.prefix).resolve()==pathlib.Path("+repr(str(destination))+ ").resolve();assert pathlib.Path(omnivoice.__file__).resolve().is_relative_to(pathlib.Path(sys.prefix).resolve());assert pathlib.Path(torch.__file__).resolve().is_relative_to(pathlib.Path("+repr(sysconfig.get_path('purelib'))+").resolve());assert {n:m.version(n) for n in "+repr(tuple(expected))+"}=="+repr(expected)+";assert {n:m.version(n) for n in "+repr(tuple(main_versions))+"}=="+repr(main_versions)+";assert 'CPU' in openvino.Core().available_devices;print(json.dumps({'prefix':sys.prefix,'fork':omnivoice.__file__,'torch':torch.__file__,'versions':{n:m.version(n) for n in "+repr(tuple(expected))+"},'devices':openvino.Core().available_devices,'model_loaded':False}))"
    _owned_command([python,'-X','utf8','-c',probe],target,'verify-environment')
    atomic_json(target/'installed.json',{'source_commit':COMMIT,'source_sha256':SOURCE_SHA256,'packages':list(PACKAGES),
        'verified_at':now(),'production_packages_modified':False,'managed':True,'model_loaded':False})
    result=_inspect_tools(target)
    atomic_json(target/'published.json',{'runtime_fingerprint':fingerprint,'published_at':now(),'package_files':len(payload),
        'payload_bytes':sum(item['size_bytes'] for item in payload.values()),'storage':'same-volume hardlinks',
        'main_versions':main_versions,'model_loaded':False})
    (target/'preparing.json').unlink(missing_ok=True)
    return result


def _validate_tools(manifest,*,hashes):
    tools=Path(manifest['tools_root']).resolve();python=Path(manifest['tools_python']).resolve()
    managed=(WORKSPACE_ROOT/'.runtime/native/openvino').resolve()
    if not tools.is_relative_to(managed) or not (tools/'published.json').is_file():
        raise ValueError('This variant needs a managed app runtime. Prepare its completed trial again before using it.')
    owned(tools,python)
    receipt=_json(tools/'installed.json')
    if receipt.get('source_commit')!=COMMIT or receipt.get('source_sha256')!=SOURCE_SHA256 or receipt.get('packages')!=list(PACKAGES) or receipt.get('managed') is not True:
        raise ValueError('The isolated OpenVINO runtime changed. Prepare a compatible completed trial again.')
    for item in manifest['tool_files']:
        path=owned(tools,item['path'])
        _verified_file(path,item['sha256'],item['identity'],hashes=hashes)
    protected={line.split('==')[0]:line.split('==')[1] for line in (tools/'production-runtime-constraints.txt').read_text('utf-8').splitlines() if '==' in line}
    if set(protected)!={'torch','torchaudio','transformers'}:raise ValueError('The isolated tool runtime has lost its shared Torch version constraints.')
    if any(importlib.metadata.version(name)!=version for name,version in protected.items()):
        raise ValueError('Mymio’s shared Torch runtime changed. Prepare compatible isolated OpenVINO tools again.')


def _artifact(store,identifier,*,hashes=True,checkpoint=None):
    identifier=safe_id(identifier);folder=owned(_root(store),_root(store)/'variants'/identifier)
    manifest=_json(folder/'manifest.json')
    if manifest.get('format')!=FORMAT or manifest.get('variant_id')!=identifier or manifest.get('source_commit')!=COMMIT or manifest.get('source_sha256')!=SOURCE_SHA256:
        raise ValueError('The prepared OpenVINO manifest is invalid or uses a different source recipe.')
    fingerprint=_fingerprint(manifest['ir_sha256'],manifest['bin_sha256'],manifest['checkpoint_identity'],manifest['recipe'],manifest)
    if manifest.get('fingerprint')!=fingerprint or identifier!='ov-'+fingerprint[:24]:raise ValueError('The prepared OpenVINO provenance manifest changed after validation.')
    _validate_tools(manifest,hashes=hashes)
    xml=owned(folder,folder/'model.xml');binary=owned(folder,folder/'model.bin')
    for path,key in ((xml,'ir_sha256'),(binary,'bin_sha256')):
        if path.stat().st_size<=0:raise ValueError('The prepared OpenVINO graph or binary is empty.')
        identity=manifest['asset_identities'][path.suffix]
        _verified_file(path,manifest[key],identity,hashes=hashes)
    if checkpoint is not None and checkpoint_identity(checkpoint)!=manifest['checkpoint_identity']:
        raise ValueError('This prepared OpenVINO variant does not match the selected OmniVoice model revision and local assets.')
    return {**manifest,'id':identifier,'xml_path':str(xml),'ir_path':str(xml),'bin_path':str(binary),
            'python_path':manifest['tools_python']}


def _prepare(store,source_root,trial_id,*,allow_legacy=False):
    source_root=Path(source_root).resolve();trial_id=safe_id(trial_id)
    trial=owned(source_root,source_root/'openvino-trials/trials'/trial_id)
    row=_json(trial/'trial.json');request=_json(trial/'request.json')
    if row.get('status')!='complete' or row.get('id')!=trial_id or row.get('source_commit')!=COMMIT:
        raise ValueError('Finish a complete OpenVINO trial before making it available as a speech backend.')
    if Path(request.get('trial_root','')).resolve()!=trial:raise ValueError('The completed trial request points to a different local directory.')
    source_tools=_tools(source_root)
    checkpoint=request['checkpoint'];identity=checkpoint_identity(checkpoint)
    from .omnivoice_runtime import checkpoint_fingerprint
    if _canonical(checkpoint_fingerprint(checkpoint))!=_canonical(request['checkpoint_identity']):raise ValueError('The original OmniVoice assets changed after this trial. Run a new trial for the current model.')
    quantized=_json(trial/'quantize-result.json')
    if quantized.get('complete') is not True or quantized.get('stage')!='quantize':raise ValueError('The trial did not publish a completed quantized generator.')
    quantized=quantized['result']
    if not all(quantized.get(name) is True for name in ('embedding_gather_fp32','audio_heads_fp32','codec_fp32')):
        raise ValueError('The trial does not confirm the required full-precision embeddings, audio heads and codec.')
    xml=owned(trial,trial/'work/openvino/omnivoice-step-int8.xml');binary=owned(trial,xml.with_suffix('.bin'))
    xml_hash=_sha(xml);bin_hash=_sha(binary)
    if xml_hash!=quantized.get('ir_sha256') or binary.stat().st_size!=quantized.get('ir_weights_bytes'):
        raise ValueError('The completed trial IR no longer matches its published receipt.')
    if quantized.get('ir_weights_sha256'):
        if quantized['ir_weights_sha256']!=bin_hash:raise ValueError('The completed trial binary no longer matches its producer SHA256 receipt.')
        bin_provenance='producer_sha256'
    elif allow_legacy:bin_provenance='legacy_trusted_adoption_sha256'
    else:raise ValueError('This older trial has no producer SHA256 for its binary weights. Run a new trial before preparing it through the app.')
    protections=_ir_protections(xml,binary)
    from .studio_cue_cache import pcm_receipt
    for stage,name in (('baseline','baseline'),('trial','openvino')):
        value=_json(trial/(stage+'-result.json'))
        if value.get('complete') is not True or value.get('stage')!=stage:raise ValueError('Both measured trial recordings need completed receipts before preparation.')
        result=value['result']
        try:audio=pcm_receipt(trial/(name+'.wav'))
        except (wave.Error,EOFError) as error:raise ValueError('The completed trial contains incomplete comparison audio. Run a successful trial again.') from error
        if result.get('expected_text')!=request['test_text'] or result.get('reference_sha256')!=request['reference_sha256'] or (result.get('measurements') or [{}])[-1].get('audio_sha256')!=audio['sha256']:
            raise ValueError('The trial comparison recordings no longer match their measured inputs.')
        if any(result.get(key)!=request[key] for key in ('language','seed','num_step')):
            raise ValueError('The trial recordings no longer match their measured language, seed and diffusion passes.')
    corpus=request['calibration_prompts'];passes=request['calibration_steps']
    if not 10<=len(corpus)<=20 or len(set(corpus))!=len(corpus) or not 16<=passes<=32:
        raise ValueError('The completed trial does not include the required varied calibration corpus.')
    calibration=_json(trial/'calibrate-result.json')
    if calibration.get('complete') is not True or calibration.get('stage')!='calibrate' or calibration['result'].get('samples')!=len(corpus)*passes or calibration['result'].get('language')!=request['language']:
        raise ValueError('The calibration completion receipt is missing or mismatched.')
    if calibration['result'].get('prompt_sha256')!=hashlib.sha256(json.dumps(corpus,ensure_ascii=False).encode('utf-8')).hexdigest():
        raise ValueError('The selected-language calibration prompts changed after their activation samples were captured.')
    recipe={**protections,'calibration_language':request['language'],'calibration_prompts_sha256':hashlib.sha256(_canonical(corpus).encode()).hexdigest(),
            'calibration_samples':len(corpus)*passes,'calibration_passes':passes,'preset':'performance',
            'exclude':['/audio_heads/MatMul'],'exclude_types':['Gather']}
    tools=_managed_tools(source_tools)
    fingerprint=_fingerprint(xml_hash,bin_hash,identity,recipe,tools)
    identifier='ov-'+fingerprint[:24]
    registry=_registry(store)
    existing=next((item for item in registry['variants'] if item['variant_id']==identifier),None)
    if existing:return _artifact(store,identifier)
    if len(registry['variants'])>=MAX_VARIANTS:raise ValueError('Twelve prepared OpenVINO variants are already registered.')
    root=_root(store);variants=owned(root,root/'variants');variants.mkdir(parents=True,exist_ok=True)
    temporary=owned(variants,variants/('prepare-'+new_id()));temporary.mkdir()
    folder=owned(variants,variants/identifier)
    try:
        for source,name in ((xml,'model.xml'),(binary,'model.bin')):
            try:os.link(source,temporary/name)
            except OSError as error:raise RuntimeError('Preparing this variant needs same-volume hardlinks. Keep the current trial and app on C:; no large model copy was made.') from error
        manifest={'format':FORMAT,'variant_id':identifier,'fingerprint':fingerprint,'prepared_at':now(),
            'store_root':str(store.root.resolve()),'model_id':checkpoint['id'],'checkpoint_identity':identity,
            'profile_name':row.get('profile_name','Saved voice'),'languages':[request['language']],
            'calibration_language':request['language'],'source_trial_id':trial_id,'source_trial_root':str(trial),
            'recipe':recipe,'ir_sha256':xml_hash,'bin_sha256':bin_hash,'ir_bytes':xml.stat().st_size+binary.stat().st_size,
            'bin_hash_provenance':bin_provenance,'producer_bin_sha256':quantized.get('ir_weights_sha256'),
            'asset_identities':{'.xml':list(_identity(temporary/'model.xml')),'.bin':list(_identity(temporary/'model.bin'))},
            'human_listening_required':True,**tools}
        atomic_json(temporary/'manifest.json',manifest)
        provenance=temporary/'provenance';provenance.mkdir()
        for name in ('trial.json','request.json','export-result.json','calibrate-result.json','quantize-result.json','baseline-result.json','trial-result.json','comparison.json'):
            path=trial/name
            if path.is_file():atomic_json(provenance/name,_json(path))
        temporary.replace(folder)
        public={key:deepcopy(manifest[key]) for key in ('variant_id','model_id','profile_name','languages','calibration_language','source_trial_id','prepared_at','source_commit','ir_bytes','human_listening_required')}
        registry['variants'].append(public)
        if not registry.get('selected_variant_id'):registry['selected_variant_id']=identifier
        atomic_json(root/'registry.json',registry)
    finally:
        if temporary.exists():shutil.rmtree(owned(variants,temporary))
    return _artifact(store,identifier)


def prepare_trial_variant(store,trial_id):
    """Explicit GUI action: publish only this app's completed trial."""
    with _LOCK:return _prepare(store,store.root,trial_id)


def prepare_trusted_trial(store,trusted_source_root,trial_id):
    """Python-only QA promotion; web APIs never accept a source path."""
    source=Path(trusted_source_root).resolve()
    if not source.is_relative_to(WORKSPACE_ROOT.resolve()) or source.drive.casefold()!=store.root.resolve().drive.casefold():
        raise ValueError('A trusted OpenVINO trial must remain inside the active workspace and on the same drive.')
    with _LOCK:return _prepare(store,source,trial_id,allow_legacy=True)


def select_variant(store,variant_id):
    with _LOCK:
        registry=_registry(store)
        if not any(row['variant_id']==variant_id for row in registry['variants']):raise ValueError('Choose a prepared OpenVINO variant from this app.')
        artifact=_artifact(store,variant_id)
        registry['selected_variant_id']=variant_id;atomic_json(_root(store)/'registry.json',registry)
        return artifact


def resolve_variant(store,checkpoint):
    """Read-only native lookup. Never select a different variant implicitly."""
    try:
        with _LOCK:
            registry=_registry(store);selected=registry.get('selected_variant_id')
            if not selected:return None
            return _artifact(store,selected,checkpoint=checkpoint)
    except (ValueError,OSError,KeyError,TypeError):return None


resolve_artifact=resolve_variant


def readiness(store):
    """Cheap read-only UI status: no downloads, imports, hashing or model load."""
    try:
        with _LOCK:
            registry=_registry(store);variants=[]
            for row in registry['variants']:
                try:_artifact(store,row['variant_id'],hashes=False);state,reason='ready',None
                except (ValueError,OSError,KeyError,TypeError) as error:state,reason='invalid',str(error)
                variants.append({**deepcopy(row),'state':state,'reason':reason})
            selected=next((row for row in variants if row['variant_id']==registry.get('selected_variant_id')),None)
            candidates=[]
            source=store.root/'openvino-trials/trials'
            for path in sorted(source.glob('*/trial.json'))[:24]:
                try:
                    row=_json(path)
                    if row.get('status')=='complete' and row.get('source_commit')==COMMIT:
                        candidates.append({'trial_id':row['id'],'profile_name':row.get('profile_name','Saved voice'),
                            'language':row['language'],'created_at':row.get('created_at'),'state':'completed_trial',
                            'prepared_variant_id':next((item['variant_id'] for item in variants if item['source_trial_id']==row['id']),None)})
                except (ValueError,OSError,KeyError,TypeError):pass
            return {'prepared':bool(variants),'available':bool(selected and selected['state']=='ready'),
                'selected_variant_id':registry.get('selected_variant_id'),'variants':variants,'candidates':candidates,
                'message':('A validated local OpenVINO variant is ready. Save OpenVINO as the speech backend to use it.' if selected and selected['state']=='ready' else
                           selected['reason'] if selected else 'Prepare a completed OpenVINO trial before choosing this CPU backend.')}
    except (ValueError,OSError,KeyError,TypeError) as error:
        return {'prepared':False,'available':False,'selected_variant_id':None,'variants':[],'candidates':[],'message':str(error)}
