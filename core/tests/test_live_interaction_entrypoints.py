import asyncio

from fastapi.testclient import TestClient

from mymio_heart.app import create_app


BASE = '/api/production/interactions'
CONTROL = {'X-Mymio-Production-Tools':'1'}
LAUNCHPAD = {'X-Mymio-Launchpad':'1'}


def test_channel_command_and_launchpad_share_live_interaction_controls(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    with TestClient(app,client=('127.0.0.1',43010)) as client:
        for path in [BASE,BASE+'/output/',BASE+'/preview/','/api/production/viewer-highlights','/api/launchpad/access']:
            assert client.get(path).status_code == 200
        rule = {'id':'add-point','name':'Give the viewer a point','trigger':{'kind':'chat','command':'!point'},
                'cooldown_seconds':0,'steps':[{'type':'score','value':1},{'type':'message','target':'winner','text':'{actor} earned a point'}]}
        layer = {'id':'winner','kind':'card','label':'Viewer card'}
        client.put(BASE,headers=CONTROL,json={'enabled':True,'recipes':[rule],'layers':[layer]}).raise_for_status()
        bot = app.state.chatbot_live
        assert not bot.settings.enabled
        monkeypatch.setattr(bot,'_bound',lambda message: message['channel_id'] == 'connected-channel')
        event = {'platform':'twitch','kind':'chat','id':'external-message','channel_id':'connected-channel','user':'Kasia','text':'!point'}

        async def wait_for_finished(records):
            for _ in range(80):
                if sum(run['status']=='completed' for run in app.state.live_interactions.history) >= records:
                    return
                await asyncio.sleep(.012)
            raise AssertionError('The interaction did not finish.')

        client.portal.call(bot.enqueue, {**event,'channel_id':'other-channel'})
        assert client.get(BASE).json()['history'] == []
        client.portal.call(bot.enqueue,event)
        client.portal.call(wait_for_finished,1)
        client.portal.call(bot.enqueue,event)
        assert client.get(BASE).json()['scoreboard'] == [{'actor':'Kasia','score':1}]

        buttons = [
            {'id':'launch-interaction','label':'Run recipe','color':'blue','icon':'launch','steps':[{'action':'run_interaction','recipe_id':'add-point'}]},
            {'id':'pause-effects','label':'Pause and clear','color':'rose','icon':'pause','steps':[{'action':'interaction_control','operation':'pause_clear'}]},
        ]
        client.portal.call(app.state.launchpad.command,'save_board',{'revision':0,'tiles':buttons})
        client.post('/api/launchpad/run/launch-interaction',headers=LAUNCHPAD).raise_for_status()
        client.portal.call(wait_for_finished,2)
        assert {row['actor']:row['score'] for row in client.get(BASE).json()['scoreboard']} == {'Host':1,'Kasia':1}

        avatar = 'https://yt3.ggpht.com/local-test=s88'
        youtube = {**event,'platform':'youtube','user':'Jo','profile_image':avatar}
        client.portal.call(bot.enqueue,youtube)
        client.portal.call(wait_for_finished,3)
        effects = client.get(BASE+'/output/state').json()['actions']
        assert effects[-1]['picture'] == avatar
        client.portal.call(bot.enqueue,{**youtube,'id':'spoof','profile_image':'https://yt3.ggpht.com.example.net/a.png'})
        client.portal.call(wait_for_finished,4)
        assert 'picture' not in client.get(BASE+'/output/state').json()['actions'][-1]
        client.post('/api/launchpad/run/pause-effects',headers=LAUNCHPAD).raise_for_status()
        assert client.get(BASE+'/output/state').json()['paused']
        assert client.post('/api/launchpad/run/launch-interaction',headers=LAUNCHPAD).status_code == 409
