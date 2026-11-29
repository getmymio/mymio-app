import hashlib
import io
from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.storage import Store
from mymio_heart.voice_packages import export_package, import_package
from mymio_heart.voice_samples import select_reference


def wav(phase=1, sub='PCM_16'):
    signal = .08 * np.sin(2*np.pi*220*np.arange(16000)/16000)
    out = io.BytesIO()
    sf.write(out, np.column_stack((signal, phase*signal)), 16000, format='WAV', subtype=sub)
    return out.getvalue()


def upload(client, name, blob):
    return client.post('/api/references', data={'name': name,'transcript': 'Dzień dobry.', 'language_id':'pl'},
                       files={'file':('clip.wav',blob,'audio/wav')})


def test_opposed_float_wav_preserves_original_through_capture_and_package(tmp_path):
    from omni_fixtures import install_omni_checkpoint
    with TestClient(create_app(tmp_path/'origin')) as client:
        store = client.app.state.store
        install_omni_checkpoint(store)
        original = wav(-1,'FLOAT')
        result = upload(client,'Studio input',original)
        assert result.status_code == 201
        ref = result.json()
        assert client.get(ref['original_audio_url']).content == original
        prepared = client.get(ref['url']).content
        audio,rate = sf.read(io.BytesIO(prepared),always_2d=True)
        assert rate == 16000 and audio.shape == (16000,1) and np.abs(audio).max()>.05
        left,_=sf.read(io.BytesIO(client.get('/api/references/'+ref['id']+'/channel/left').content))
        right,_=sf.read(io.BytesIO(client.get('/api/references/'+ref['id']+'/channel/right').content))
        assert np.allclose(left,-right,atol=1/32768)
        profile=client.post('/api/profiles',json={'name':'Studio voice','reference_id':ref['id']}).json()
        package=tmp_path/'voice.zip'
        export_package(store,package,[profile['id']])
        target=Store(tmp_path/'restore')
        import_package(target,package)
        restored=target.data['references'][0]
        assert Path(restored['original_path']).read_bytes()==original
        assert restored['language_id']=='pl'


def test_conflicting_takes_need_a_confirmation_bound_to_both_clips(tmp_path, monkeypatch):
    vectors=iter(([1.,0.],[0.,1.],[1.,0.]))
    def measured(store,path,**kwargs):
        return {'status':'single_speaker','_speaker_vector':next(vectors),'embedding_model':'model',
                'speech_activity':{'status':'speech'},'verified_file_sha256':hashlib.sha256(path.read_bytes()).hexdigest()}
    monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers',measured)
    with TestClient(create_app(tmp_path)) as client:
        rows=[upload(client,name,wav()).json() for name in ('Everyday','Shouting','Another take')]
        assert all('_speaker_vector' not in row['speaker_check'] for row in rows)
        first,second,third=[row['id'] for row in rows]
        pairs=client.post('/api/references/compare-takes',json={'primary_id':first,'take_ids':[first,second]}).json()
        assert pairs[0]['status']=='needs_listening'
        body={'name':'Verified takes','reference_id':first,'samples':[{'reference_id':second,'emotion':'happy'}]}
        assert client.post('/api/profiles',json=body).status_code==422
        body['speaker_confirmations']=[pairs[0]['binding']]
        saved=client.post('/api/profiles',json=body)
        assert saved.status_code==201
        assert select_reference(saved.json(),'happy')['reference_id']==second
        # A previous comparison cannot stand in for listening to a different Everyday take.
        assert client.put('/api/profiles/'+saved.json()['id'],json={**body,'reference_id':third}).status_code==422
        held={**saved.json(),'pending_speaker_references':[second]}
        assert select_reference(held,'happy')['reference_id']==first


def test_no_speech_and_language_repair(tmp_path,monkeypatch):
    with TestClient(create_app(tmp_path)) as client:
        monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers',
            lambda *args,**kwargs: {'status':'uncertain','speech_activity':{'status':'no_speech'}})
        assert upload(client,'Tone',wav()).status_code==400
        assert client.get('/api/references').json()==[]
        monkeypatch.setattr('mymio_heart.reference_speaker_check.check_reference_speakers',
            lambda *args,**kwargs: {'status':'uncertain','speech_activity':{'status':'uncertain'}})
        ref=upload(client,'Whisper',wav()).json()
        profile=client.post('/api/profiles',json={'name':'Voice','reference_id':ref['id'],'samples':[{'reference_id':ref['id']}]}).json()
        result=client.patch('/api/references/'+ref['id'],json={'name':'Whisper','transcript':'Bonjour.', 'language_id':'fr','listened':True})
        assert result.json()['listening_confirmed'] is True
        assert client.app.state.store.find('profiles',profile['id'])['samples'][0]['language_id']=='fr'
        assert client.patch('/api/references/'+ref['id'],json={'language_id':'de'}).json()['language_id']=='de'
        assert client.app.state.store.find('profiles',profile['id'])['samples'][0]['language_id']=='de'
        edited=client.patch('/api/references/'+ref['id'],json={'name':'Whisper','transcript':'Bonsoir.'})
        assert not edited.json().get('listening_confirmed')
