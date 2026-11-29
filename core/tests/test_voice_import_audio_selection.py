"""One track/channel selection through audition, acquisition and excerpt recovery."""
import hashlib
import io
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import threading
import wave

import numpy as np
import pytest
from fastapi.testclient import TestClient

from mymio_heart import voice_import_source as source
from mymio_heart import voice_import_excerpt as excerpts
from mymio_heart.voice_import_cache import trim_analysis_cache
from test_voice_import_backend import workspace, ready, review_payload


def write_pcm(path, pcm, rate=16000):
    with wave.open(str(path), 'wb') as out:
        out.setparams((pcm.shape[1],2,rate,0,'NONE','not compressed'))
        out.writeframes(np.asarray(pcm*12000,dtype='<i2').tobytes())


def read_pcm(path_or_buffer):
    with wave.open(path_or_buffer,'rb') as wav:
        return np.frombuffer(wav.readframes(wav.getnframes()),dtype='<i2')


def test_youtube_audio_languages_keep_the_inspected_format_for_download(tmp_path,monkeypatch):
    formats = [dict(format_id=id, language=lang, audio_channels=2, vcodec='none', acodec='aac')
               for id,lang in [('en-low','en'),('en-high','en'),('pl-high','pl')]]
    commands=[]
    def run(command, **kwargs):
        commands.append(command)
        if '--dump-single-json' in command:
            return json.dumps({'title':'Two languages','duration':2.,'formats':formats})
        target=Path(command[command.index('--output')+1]).with_suffix('.wav') if 'yt_dlp' in command else Path(command[-1])
        write_pcm(target,np.zeros((32000,1)))
        return json.dumps({'format_id':'en-high', 'language':'en'}) if '--print' in command else ''
    monkeypatch.setattr(source,'run_process',run)
    metadata=source.inspect_youtube('python','https://www.youtube.com/watch?v=abcdefghijk')
    assert [(t['language'],t['format_id']) for t in metadata['audio_tracks']]==[('pl','pl-high'),('en','en-high')]
    # The browser auditioned English before a second tab re-inspected the video.
    refreshed={**metadata,'audio_tracks':[{**track,'index':i} for i,track in enumerate(reversed(metadata['audio_tracks']))]}
    pinned=source.select_source_audio(refreshed,1,'left','en-high')
    assert pinned['audio_track']==0
    source.acquire_master('python',pinned,tmp_path,0,2)
    download=next(cmd for cmd in commands if '--output' in cmd)
    assert download[download.index('-f')+1]=='en-high'
    decode=commands[-1]
    assert decode[decode.index('-map')+1]=='0:a:0'
    assert decode[decode.index('-af')+1]=='pan=mono|c0=c0'


def test_youtube_separates_same_language_roles_and_rebinds_original(monkeypatch):
    formats = [dict(format_id=code, language='pl', audio_channels=2, vcodec='none', acodec='opus',
                    format_note=f'Polish ({name}), medium')
               for code, name in [('pl-orig', 'original'), ('pl-description', 'descriptive'),
                                  ('pl-dub', 'auto-dubbed')]]
    tracks = source._youtube_audio_tracks(formats)
    assert {row['role'] for row in tracks} == {'original', 'description', 'auto-dubbed'}
    native = {'kind': 'youtube', 'url': 'https://www.youtube.com/watch?v=abcdefghijk',
              'duration': 20., 'audio_tracks': tracks}
    with pytest.raises(source.MediaToolError, match='multiple audio tracks'):
        source.select_source_audio(native)
    pinned = source.select_source_audio(native, channel='right', format_id='pl-orig')
    refreshed = {**native, 'audio_tracks': source._youtube_audio_tracks([
        {**formats[0], 'format_id': 'pl-new'}, {**formats[1], 'format_id': 'pl-orig'}, formats[2]])}
    monkeypatch.setattr(source, 'inspect_youtube', lambda *args, **kwargs: refreshed)
    result = source._rebind_youtube_format('python', pinned, None)
    assert result['_format_id'] == 'pl-new' and result['audio_channel'] == 'right'
    wanted = next(row for row in tracks if row['role'] == 'original')
    matching = source.select_source_audio(refreshed, format_id='pl-orig', track_key=wanted['selection_key'])
    assert matching['_format_id'] == 'pl-new'
    with pytest.raises(source.MediaToolError, match='different audio track'):
        source._verify_youtube_format(json.dumps(formats[1]), pinned)
    refreshed['audio_tracks'] = [row for row in refreshed['audio_tracks'] if row['role'] != 'original']
    with pytest.raises(source.MediaToolError, match='changed the available audio tracks'):
        source._rebind_youtube_format('python', pinned, None)


def test_surround_dialogue_audition_and_master_use_discrete_centre(workspace, tmp_path, monkeypatch):
    app, _, manager = workspace
    rate = 16000
    t = np.arange(2*rate)/rate
    channels = np.column_stack([np.sin(2*np.pi*f*t) for f in (127,331,647,91,811,953)])
    raw = tmp_path/'surround.pcm'
    raw.write_bytes(np.asarray(channels*9000,dtype='<i2').tobytes())
    video = tmp_path/'surround.wav'
    source.run_process([source.ffmpeg_tool('ffmpeg'),'-v','error','-f','s16le','-ar',str(rate),
                        '-channel_layout','5.1','-i',str(raw),'-c:a','pcm_s16le',str(video)])
    with TestClient(app) as client:
        response = client.post('/api/voice-import/sources/upload',files={'file':('surround.wav',video.read_bytes())})
        assert response.status_code == 201, response.text
        item = response.json()
        assert item['audio_tracks'][0]['channels_available'] == ['left','right','center']
        audition = client.get('/api/voice-import/sources/'+item['id']+'/audition',params={'audio_channel':'center'})
        assert audition.status_code == 200, audition.text if audition.status_code != 200 else ''
        chosen = source.select_source_audio(manager.source(item['id']),channel='center')
        folder = tmp_path/'centre'
        folder.mkdir()
        source.acquire_master('unused',chosen,folder,0.,2.)
        expected = (channels[:,2]*9000).astype('<i2')
        np.testing.assert_array_equal(read_pcm(io.BytesIO(audition.content)),expected)
        np.testing.assert_array_equal(read_pcm(str(folder/'master.wav')),expected)


def test_probe_track_time_uses_container_clock_and_does_not_invent_missing_durations():
    meta = source._audio_tracks(23.4,[{'start_time':'4.0','duration':'21.08','channels':2},
                                     {'start_time':'5.4','duration':'20','channels':1},
                                     {'start_time':'4.0','channels':2}], timeline_origin=4.)
    local = {**meta,'kind':'upload'}
    assert meta['audio_start'] == 0 and meta['audio_end'] == 21.08
    second = source.select_source_audio(local,1)
    assert abs(second['audio_start']-1.4) < 1e-7 and abs(second['audio_end']-21.4) < 1e-7
    assert 'end_time' not in meta['audio_tracks'][2] and source.select_source_audio(local,2)['audio_end'] == 23.4


def test_track_and_channel_audition_match_exact_imported_signal(workspace, tmp_path, monkeypatch):
    app, _, manager = workspace
    t = np.arange(16000*2)/16000
    tones = [np.sin(2*np.pi*f*t) for f in (223,463,683)]
    one,two = tmp_path/'first.wav',tmp_path/'second.wav'
    write_pcm(one,tones[0][:,None])
    write_pcm(two,np.column_stack(tones[1:]))
    container = tmp_path/'two.mkv'
    encoder = source.ffmpeg_tool('ffmpeg')
    source.run_process([encoder,'-v','error','-i',str(one),'-i',str(two),'-map','0:a:0','-map','1:a:0',
                        '-disposition:a:1','default','-metadata:s:a:0','language=pol','-c:a','pcm_s16le',str(container)])
    orig = source.ffmpeg_tool
    monkeypatch.setattr(source,'ffmpeg_tool',lambda name,**kw: None if name=='ffprobe' else orig(name,**kw))
    # Bundled FFmpeg is sufficient to list tracks and isolate each microphone.
    with TestClient(app) as client:
        response=client.post('/api/voice-import/sources/upload',files={'file':('two.mkv',container.read_bytes())})
        assert response.status_code==201, response.text
        metadata=response.json()
        assert [(row['index'],row['channels']) for row in metadata['audio_tracks']]==[(0,1),(1,2)]
        receipts=[]
        for track,channel,expected in [(0,None,0),(1,'left',1),(1,'right',2)]:
            params={'audio_track':track}
            if channel: params['audio_channel']=channel
            result=client.get('/api/voice-import/sources/'+metadata['id']+'/audition',params=params)
            assert result.status_code==200, result.text[:400] if result.status_code!=200 else ''
            pcm=read_pcm(io.BytesIO(result.content))
            assert np.corrcoef(pcm,tones[expected])[0,1]>.9999
            stored=source.select_source_audio(manager.source(metadata['id']),track,channel)
            master=source.acquire_master(None,stored,tmp_path/f'choice-{expected}',0,2)
            assert Path(master['master_path']).read_bytes()==result.content
            receipts.append({'sha256':master['sha256'],'status':'complete'})
        assert client.get('/api/voice-import/sources/'+metadata['id']+'/audition',params={'audio_track':9}).status_code==422
        cut=client.get('/api/voice-import/sources/'+metadata['id']+'/audition',params={'start':.25,'end':.75})
        assert cut.status_code==200 and len(read_pcm(io.BytesIO(cut.content)))==8000
        invalid=client.get('/api/voice-import/sources/'+metadata['id']+'/audition',params={'start':.25,'end':.26})
        assert invalid.status_code==422
    assert not manager.listing()
    assert len({row['sha256'] for row in receipts})==3
    for row in receipts:
        cache=manager.root/'cache'/row['sha256']
        cache.mkdir(parents=True)
        (cache/'transcript.json').write_text('{"text":"speech"}')
    trim_analysis_cache(manager.root,receipts[1:],removed=receipts[0])
    assert not (manager.root/'cache'/receipts[0]['sha256']).exists()
    assert all((manager.root/'cache'/r['sha256']/'transcript.json').is_file() for r in receipts[1:])


def test_missing_asr_passage_recovers_to_review_and_replays(workspace,monkeypatch):
    app,store,manager=workspace
    record=ready(manager)
    record.update(candidates=[],personas=[],passages=[{'id':'kept','start':0.,'end':8.,'speaker_id':'speaker-one'}])
    manager.save(record)
    monkeypatch.setattr(excerpts,'check_reference_speakers',lambda _,path,**kw:{
        'status':'single_speaker','verified_file_sha256':hashlib.sha256(path.read_bytes()).hexdigest()})
    data={'revision':record['revision'],'request_id':'f'*32,'start':2.,'end':6.,'language_id':'pl','transcript':'Moje dokładne słowa.'}
    route='/api/voice-import/imports/'+record['id']+'/passages/kept/excerpt'
    with TestClient(app) as client:
        assert client.post(route,json={**data,'end':11}).status_code==422
        response=client.post(route,json=data)
        assert response.status_code==201,response.text
        stored=response.json()
        row,=stored['candidates']
        assert row['recovered_from_passage'] and row['persona_id']==stored['personas'][0]['id']
        assert row['source_start']==record['source_offset']+2 and row['source_end']==record['source_offset']+6
        assert row['language_id']=='pl' and row['transcript']==data['transcript'] and not row['selected'] and not row['reviewed']
        assert row['speaker_purity']['verified_file_sha256']==hashlib.sha256(client.get(row['audio_url']).content).hexdigest()
        assert client.post(route,json=data).json()['candidates']==stored['candidates']
        assert client.post(route,json={**data,'end':5}).status_code==409
    assert not store.data['profiles']


def test_retranscribed_passage_keeps_mixed_language_evidence_and_requires_a_split(workspace, monkeypatch):
    app, store, manager = workspace
    record = ready(manager)
    record.update(candidates=[], personas=[], passages=[{'id': 'kept', 'start': 0., 'end': 8., 'speaker_id': 'speaker-one'}])
    manager.save(record)

    def recognize(command, **kwargs):
        request = json.loads(Path(command[command.index('--request') + 1]).read_text('utf-8'))
        assert request['language'] == 'pl'
        Path(command[command.index('--output') + 1]).write_text(json.dumps({
            'text': 'Cześć wszystkim. We are live today.',
            'detected_language': 'pl', 'language_confidence': .96, 'language_mixed': True, 'words': [],
            'language_spans': [{'start': 0., 'end': 2., 'language_id': 'pl', 'confidence': .96},
                               {'start': 2., 'end': 4., 'language_id': 'en', 'confidence': .94}],
        }), encoding='utf-8')

    monkeypatch.setattr(excerpts, 'run_process', recognize)
    monkeypatch.setattr(excerpts, 'check_reference_speakers', lambda _, path, **kw: {
        'status': 'single_speaker', 'verified_file_sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
    })
    body = {'revision': record['revision'], 'request_id': 'f'*32, 'start': 2., 'end': 6.,
            'language_id': 'pl', 'retry_transcription': True}
    with TestClient(app) as client:
        response = client.post('/api/voice-import/imports/' + record['id'] + '/passages/kept/excerpt', json=body)
        assert response.status_code == 201, response.text
        value = response.json()
        row, = value['candidates']
        assert row['language_mixed'] and row['language_id'] is None and not row['reviewed']
        assert row['language_spans'][1]['start'] == 4.
        issue = next(item for item in value['assessment']['candidates'][0]['issues'] if item['code'] == 'language_mixed')
        assert issue['action'] == 'trim_reference'
    assert not store.data['profiles']


def test_mixed_language_review_preserves_uncertainty_until_a_trim_is_inside_one_window(workspace):
    app, _, manager = workspace
    record = ready(manager)
    original = record['candidates'][0]
    original.update(start=1., end=5., language_id=None, language_mixed=True, language_spans=[
        {'start': 1., 'end': 4.1, 'language_id': 'pl', 'confidence': .98, 'resolution': 'speech-supported window'},
        {'start': 4.2, 'end': 5., 'language_id': 'en', 'confidence': .99, 'resolution': 'speech-supported window'},
    ])
    manager.save(record)
    route = '/api/voice-import/imports/' + record['id'] + '/review'
    with TestClient(app) as client:
        across = client.put(route, json=review_payload(record, start=.95, end=4.9, language_id='pl', reviewed=True))
        assert across.status_code == 200, across.text
        current = across.json()
        assert current['candidates'][0]['language_mixed']
        within = client.put(route, json=review_payload(current, start=1., end=4., language_id='pl', reviewed=True))
        assert within.status_code == 200, within.text
        sample = within.json()['candidates'][0]
        assert not sample['language_mixed'] and not sample['reviewed']
        assert sample['language_confidence'] is None


def test_source_audition_owns_its_input_until_the_decoder_finishes(workspace,tmp_path,monkeypatch):
    from mymio_heart import voice_import
    app,_,manager=workspace
    wav=tmp_path/'mic.wav'
    write_pcm(wav,np.zeros((16000,1)))
    entered,released=threading.Event(),threading.Event()
    original=voice_import.acquire_master
    def waiting(*args,**kwargs):
        entered.set()
        assert released.wait(5)
        return original(*args,**kwargs)
    monkeypatch.setattr(voice_import,'acquire_master',waiting)
    with TestClient(app) as client, ThreadPoolExecutor(max_workers=1) as pool:
        item=client.post('/api/voice-import/sources/upload',files={'file':('mic.wav',wav.read_bytes())}).json()
        path='/api/voice-import/sources/'+item['id']
        pending=pool.submit(client.get,path+'/audition')
        try:
            assert entered.wait(5)
            assert client.delete(path).status_code==409
            assert manager.source(item['id'])
        finally:
            released.set()
        assert pending.result().status_code==200
        assert client.delete(path).status_code==200
