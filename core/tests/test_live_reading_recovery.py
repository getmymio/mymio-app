import asyncio
import base64
import json

from fastapi.testclient import TestClient
import pytest

from mymio_heart import donation_analysis as analysis, seven_tv
from mymio_heart.app import create_app
from mymio_heart.speech_scheduler import SpeechTrainingBusy
from mymio_heart.storage import Store


@pytest.mark.parametrize('loss,quoted,cheer', [
    ('Zmarł mój tata!', 'Nie mów KEKW na czacie.', 'Świetny żart!'),
    ('Straciłam przyjaciółkę.', 'Nie pisz KEKW na czacie.', 'Świetny żart!'),
    ('My father died!', "Don't say KEKW in chat.", 'Great joke!'),
    ('We just lost our friend.', "Don't write KEKW in chat.", 'Great joke!'),
    ('Mein Vater ist gestorben!', 'Sag nicht KEKW im Chat.', 'Toller Witz!'),
    ('Mon père est mort !', 'Ne dis pas KEKW.', 'Bonne blague !'),
    ('Mio padre è morto!', 'Non dire KEKW.', 'Che battuta!'),
    ('Min pappa har dött!', 'Säg inte KEKW.', 'Bra skämt!'),
    ('Mi padre ha muerto!', 'No digas KEKW.', '¡Buen chiste!'),
])
def test_inferred_laughter_keeps_the_context_of_its_own_phrase(tmp_path, loss, quoted, cheer):
    store = Store(tmp_path)
    def read(text):
        return asyncio.run(analysis.analyse_text(store, text, 'pl', {'enabled':True,'express_reactions':True}))
    for text in (loss+' KEKW', loss+' KEKW KEKW! KEKW 😂', quoted, '„KEKW”'):
        r = read(text)
        assert '[laughter]' not in r['spoken_text']
        assert 'playful' not in r.get('delivery_context', {}).get('tone_hints', [])
    assert '[laughter]' in read(loss+' [laughter]')['spoken_text']
    assert '[laughter]' in read(loss+' '+cheer+' KEKW')['spoken_text']


def test_emote_repair_detects_newly_formed_alias_and_snapshots_all_speech_matches(tmp_path):
    store = Store(tmp_path)
    entry = lambda i: {'name':f'Em{i}', 'id':f'{i:024x}', 'url':f'https://cdn.7tv.app/emote/{i:024x}/2x.webp'}
    store.data[seven_tv.KEY] = {'emotes':[entry(i) for i in range(90)]}
    text = ' '.join('Em'+str(i) for i in range(80))
    admitted = seven_tv.matched_cached(store, text)
    assert len(admitted) == 80
    original = 'HelloEm75!'
    opts = analysis.AnalysisSettings(repair_spaces=True).model_dump()
    assert not analysis.valid_repair(original, 'Hello Em75!', opts, seven_tv.cached_emotes(store))
    store.data[seven_tv.KEY] = {'emotes':[entry(91)]}
    assert seven_tv.matched_cached(store, text) == []
    assert len(admitted) == 80


def test_history_art_survives_restart_and_is_collected_on_last_removal(tmp_path):
    store = Store(tmp_path)
    image = 'data:image/png;base64,'+base64.b64encode(b'\x89PNG\r\n\x1a\n'+b'x'*12000).decode()
    row = {'id':'alert', 'appearance':{'background_asset':image,'custom_assets':[image,image]}}
    store.data['live_alerts'] = store.data['donations'] = [row]
    store.save()
    assert store.path.read_text('utf-8').count(image) == 1
    restored = Store(tmp_path)
    assert restored.data['live_alerts'][0] == restored.data['donations'][0] == row
    restored.data['donations'] = restored.data['live_alerts'] = []
    restored.save()
    assert '_live_history_images_v1' not in json.loads(restored.path.read_text('utf-8'))


def test_live_training_race_keeps_approved_alert_private_and_retries_once(tmp_path):
    async def wait_for(condition):
        async with asyncio.timeout(8):
            while not condition():
                await asyncio.sleep(.01)
    with TestClient(create_app(tmp_path)) as api:
        state = api.app.state
        queue = state.live_queue
        store = state.store
        store.add('profiles',{'id':'p','name':'PL','reference_id':'r','checkpoint_id':'c','speed':1})
        store.data['speech_expression_settings']={'enabled':False}
        assert api.put('/api/live/queue/settings',json={'review_mode':'manual','cooldown_seconds':0}).is_success
        calls,events=[],[]
        job={'kind':'training','status':'running'}
        async def speak(request):
            calls.append(request.text)
            if len(calls)==1:
                store.data['jobs'].append(job)
                raise SpeechTrainingBusy()
            return {'duration':.1,'sample_rate':24000,'audio_url':'/api/audio/fixture.wav'}
        async def publish(event):
            events.append(event['type'])
        queue.speak,queue.events.publish=speak,publish
        queue.sleep=lambda _:asyncio.sleep(0)
        item=api.post('/api/donations',json={'user':'A','text':'Hej!','profile_id':'p','is_test':True}).json()
        assert api.post('/api/live/queue/'+item['id']+'/approve').is_success
        api.portal.call(wait_for,lambda:queue.find(item['id']).get('delivery_phase')=='waiting_training')
        assert queue.find(item['id'])['status']=='queued' and not events
        assert 'training' in api.get('/api/live/queue?view=summary').json()['message']
        job['status']='complete'
        api.portal.call(queue.wake)
        api.portal.call(wait_for,lambda:queue.find(item['id'])['status']=='delivered')
        assert calls==['Hej!','Hej!']
        assert events.count('donation')==1 and 'donation_error' not in events
