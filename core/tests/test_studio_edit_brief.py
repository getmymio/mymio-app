from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import chat, studio_edit_brief as editor
from mymio_heart.storage import Store


def test_brief_reviews_only_real_passages_and_never_exceeds_length(tmp_path, monkeypatch):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.include_router(editor.router)
    sample = {'brief':'Find the explanation','language':'pl','target':15,'cues':[
        {'start':0,'end':6,'text':'Witamy na transmisji.'},
        {'start':30,'end':37,'text':'Wygraliśmy, bo nasz obrońca przechwycił piłkę.'},
        {'start':40,'end':47,'text':'Dziękuję za wspólną grę.'}]}
    monkeypatch.setattr(chat, '_resolution', lambda s,lg:{'selected_model_id':'local-test','language':lg})
    monkeypatch.setattr(chat, '_entry', lambda *args:{'id':'local-test'})
    async def pick(store, messages, mode, *args, **kwargs):
        assert mode == 'studio-edit' and 'obrońca' in messages[-1]['content']
        assert chat._inference_selection.get()['language'] == 'pl'
        return {'text':'{"picks":[2,2,1,3]}'}
    monkeypatch.setattr(chat, '_infer', pick)
    with TestClient(app) as client:
        data = client.post('/api/studio/video/edit-brief', json=sample).json()
        assert [(p['start'], p['end']) for p in data['ranges']] == [(0,6),(30,37)]
        assert data['model'] == 'local-test'
        async def misses_topic(*args,**kwargs):
            return {'text':'{"picks":[2]}'}
        monkeypatch.setattr(chat, '_infer', misses_topic)
        response = client.post('/api/studio/video/edit-brief',json={**sample,'brief':'Find the obrońca'}).json()
        assert response['wording_match'] and [p['start'] for p in response['ranges']] == [30]
        async def adds_unrelated_filler(*args,**kwargs):
            return {'text':'{"picks":[1,2]}'}
        monkeypatch.setattr(chat, '_infer', adds_unrelated_filler)
        focused = client.post('/api/studio/video/edit-brief',json={**sample,'brief':'Find obrońca'}).json()
        assert [p['start'] for p in focused['ranges']] == [30]
        async def hallucination(*args, **kwargs):
            return {'text':'{"picks":[999]}'}
        monkeypatch.setattr(chat, '_infer', hallucination)
        assert client.post('/api/studio/video/edit-brief',json=sample).status_code == 502
        monkeypatch.setattr(chat,'_resolution', lambda *args:{'selected_model_id':None})
        assert client.post('/api/studio/video/edit-brief',json=sample).status_code == 409
        sample['cues'][0]['end'] = 0
        assert client.post('/api/studio/video/edit-brief',json=sample).status_code == 422


def test_long_recording_retrieves_topic_and_keeps_late_coverage():
    cues = [{'start':i*20,'end':i*20+5,'text':'Routine update.'} for i in range(80)]
    cues[61]['text'] = 'The goalkeeper blocked the penalty.'
    body=editor.Brief(brief='Find the penalty', cues=cues)
    chosen, count=editor.candidate_passages(body)
    assert count == 80 and len(chosen) == 16
    assert chosen[-1]['end'] == cues[-1]['end']
    assert any('penalty' in entry['title'] for entry in chosen)


def test_unique_quoted_passage_fast_path_handles_polish_diacritics(tmp_path, monkeypatch):
    app = FastAPI()
    app.state.store = Store(tmp_path)
    app.include_router(editor.router)

    def no_model(*args):
        raise AssertionError('A unique quoted passage should use local phrase search')

    monkeypatch.setattr(chat, '_resolution', no_model)
    cues = [{'start': i*20, 'end': i*20+6, 'text': 'Rozmowa o kolejnej grze.'} for i in range(50)]
    cues[43]['text'] = 'Wtedy przejęliśmy piłkę.'
    with TestClient(app) as client:
        response = client.post('/api/studio/video/edit-brief', json={
            'brief': 'Znajdź „PRZEJELISMY PILKE”.', 'language': 'pl', 'target': 15, 'cues': cues,
        })
        assert response.status_code == 200
        data = response.json()
        assert data['considered'] == 50 and data['match'] == 'exact_quote' and data['model'] is None
        assert data['ranges'] == [{'start': 860, 'end': 866, 'title': 'Wtedy przejęliśmy piłkę.'}]


def test_clip_and_short_channel_copy_accepts_notes_for_a_silent_edit(tmp_path, monkeypatch):
    app=FastAPI()
    app.state.store=Store(tmp_path)
    app.include_router(editor.router)
    selection={'selected_model_id':'local-test'}
    monkeypatch.setattr(chat,'_resolution',lambda *args:selection)
    async def write(store,messages,mode,*args,**kwargs):
        assert mode=='studio-channel' and chat._inference_selection.get() is selection
        assert 'jedna sekunda' in messages[1]['content']
        return {'text':'{"clip_title":"Ostatnia runda","short_title":"Jedna sekunda!","description":"Tak uratowaliśmy rundę."}'}
    monkeypatch.setattr(chat,'_infer',write)
    with TestClient(app) as client:
        endpoint='/api/studio/video/channel-copy'
        assert client.post(endpoint,json={}).status_code==400
        assert client.post(endpoint,json={'notes':'Została jedna sekunda.','language':'auto'}).json()['short_title']=='Jedna sekunda!'
        monkeypatch.setattr(chat,'_resolution',lambda *args:{'selected_model_id':None})
        assert client.post(endpoint,json={'transcript':'A final second remains.'}).status_code==409
