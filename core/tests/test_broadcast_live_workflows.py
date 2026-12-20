import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mymio_heart import broadcast_recovery, chat_inbox
from mymio_heart.launchpad_activity import LaunchpadFeed
from mymio_heart.storage import Store
from mymio_heart.youtube_chat import chat_event


HEADERS = {'X-Mymio-Production-Tools': '1'}


def test_operator_chat_replies_use_active_room_and_are_idempotent(tmp_path):
    class Bot:
        def __init__(self):
            self.sent = []
            self.broadcast = 'video'

        def provider(self, platform):
            def status():
                return {'channel':{'id':'channel-1', 'login':'streamer'}, 'capabilities':{'chat_send': True},
                        'broadcast':{'id':self.broadcast} if platform=='youtube' else None}
            return SimpleNamespace(status=status)

        def chat_input_available(self, _):
            return True

        async def send(self, platform, message, event, *, manual, check_current):
            assert manual and check_current()
            self.sent.append((platform, message, event))
            return {'message':'Provider confirmed the message.'}

    app=FastAPI()
    store=Store(tmp_path)
    feed=LaunchpadFeed(store)
    bot=Bot()
    app.state.store=store
    app.state.integrations=SimpleNamespace(launchpad_feed=feed)
    app.state.chatbot_live=bot
    inbox=chat_inbox.ChatInbox(app.state)
    app.state.chat_inbox=inbox
    app.include_router(chat_inbox.router)
    for platform in ('twitch','youtube'):
        feed.receive_chat({'data':{'v':1,'provider':platform,'channel':{'id':'channel-1'},'event':'message','id':'direct-id',
                           'text':'@streamer, when does it start?', 'author':{'name':'Pat'},'broadcast_id':'video'}},source=platform)
    with TestClient(app,client=('127.0.0.1',52025)) as client:
        path='/api/production/chat-inbox'
        private=client.get(path).raise_for_status().json()
        by_platform={item['platform']:item for item in private['items']}
        twitch=by_platform['twitch']
        assert twitch['reply'] and twitch['kind']=='mention'
        assert by_platform['youtube']['reply'] and '_broadcast_id' not in by_platform['youtube']
        payload={'platform':'twitch','target':'channel-1/','message':'In twenty minutes.',
                 'reply_to':twitch['id'],'attempt':'a'*32}
        assert client.post(path+'/messages',json=payload).status_code==403
        sent=client.post(path+'/messages',headers=HEADERS,json=payload).raise_for_status().json()
        assert sent['status']=='sent'
        again=client.post(path+'/messages',headers=HEADERS,json=payload).raise_for_status().json()
        assert again==sent and len(bot.sent)==1
        assert bot.sent[0][2]['id']=='direct-id'
        assert next(item for item in client.get(path).json()['items'] if item['id']==twitch['id'])['handled']
        bot.broadcast='new-video'
        assert not next(item for item in client.get(path).json()['items'] if item['platform']=='youtube')['reply']
        rejected=client.post(path+'/messages',headers=HEADERS,json={**payload,'platform':'youtube',
            'target':'channel-1/video','attempt':'b'*32,'reply_to':by_platform['youtube']['id']})
        assert rejected.status_code==409 and len(bot.sent)==1
    with TestClient(app,client=('192.0.2.12',52025)) as remote:
        assert remote.get(path).status_code==403


def test_youtube_paid_chat_keeps_currency_and_does_not_enter_chat_feed(tmp_path):
    timestamp=datetime.now(timezone.utc).isoformat()
    incoming={'id':'super-chat-demo','authorDetails':{'channelId':'UC'+'a'*22,'displayName':'Pat'},
              'snippet':{'liveChatId':'chat','publishedAt':timestamp,'type':'superChatEvent',
                         'superChatDetails':{'amountMicros':'1750000','currency':'PLN','userComment':'Great show!'}}}
    event=chat_event(incoming,'channel','chat')
    assert (event['kind'],event['event'],event['amount'],event['currency'])==('activity','superchat',1.75,'PLN')
    assert chat_event(incoming,'channel','another') is None
    feed=LaunchpadFeed(Store(tmp_path))
    service=chat_inbox.ChatInbox(SimpleNamespace(integrations=SimpleNamespace(launchpad_feed=feed)))
    service.record_alert(event)
    service.record_alert(event)
    assert len(service.alerts)==1 and not feed.chat


def test_recovery_switches_once_for_same_encoder_and_requires_operator_return(tmp_path,monkeypatch):
    async def exercise():
        times=iter([10.,12.,17.,18.,19.,25.,26.])
        monkeypatch.setattr(broadcast_recovery,'monotonic',lambda:next(times))
        socket=object()
        class OBS:
            state={'outputActive':True,'outputReconnecting':True}
            def _connected_socket(self):
                return self.socket
            async def _request(self,connection,command,_,_error):
                assert connection is socket and command=='GetStreamStatus'
                return self.state
        class Scenes:
            program='Main'
            calls=[]
            async def snapshot(self):
                return {'program':self.program,'collection':'Live','holding':'BRB','return_scene':None,'connected':True,'scenes':['Main','BRB']}
            async def hold(self,body,**expected):
                assert body.program=='Main' and expected=={'expected_collection':'Live','expected_holding':'BRB','expected_socket':socket}
                self.program='BRB';self.calls.append('hold')
            async def restore(self,body):
                assert body.program=='BRB'
                self.program='Main';self.calls.append('restore')
        obs,scenes=OBS(),Scenes()
        obs.socket=socket
        service=broadcast_recovery.BroadcastRecovery(SimpleNamespace(store=Store(tmp_path),obs=obs,obs_production=scenes))
        value=broadcast_recovery.Watch(collection='Live',scene='BRB',delay=6,automatic=True)
        service.options=broadcast_recovery.Recovery(socket,value,True)
        assert await service.check() and service.phase=='unstable'
        assert await service.check() and not scenes.calls
        assert await service.check() and service.phase=='holding' and scenes.calls==['hold']
        assert await service.check() and scenes.calls==['hold']
        obs.state={'outputActive':True,'outputReconnecting':False}
        assert await service.check() and service.phase=='holding'
        assert await service.check() and service.phase=='recovered' and scenes.program=='BRB'
        await service.move(broadcast_recovery.Move(action='restore',program='BRB'))
        assert scenes.calls==['hold','restore']
        obs.socket=object()
        assert not await service.check() and service.phase=='lost' and service.options is None
    asyncio.run(exercise())
