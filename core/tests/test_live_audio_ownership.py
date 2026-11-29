import asyncio
from pathlib import Path
import sqlite3

import pytest

from mymio_heart.live_audio import expire_clips, register_render
from mymio_heart.live_queue import LiveQueue, PreparedReading
from mymio_heart.storage import Store


def test_profile_edit_cancels_an_inflight_reading_only_when_sound_changes(tmp_path):
    store = Store(tmp_path)
    queue = LiveQueue(store, None, None)
    store.data['live_queue_settings']['prepare_next'] = True
    profile = {'id': 'voice', 'name': 'One', 'speed': 1.0, 'reference_id': 'take'}
    item = {'id': 'alert', 'status': 'queued', 'reviewed_by': 'human', 'text': 'Dzięki.', 'profile_id': 'voice'}
    store.data['profiles'], store.data['live_alerts'] = [profile], [item]

    async def scenario():
        native = asyncio.create_task(asyncio.Event().wait())
        queue.ahead_id, queue.ahead_signature, queue.ahead_task = item['id'], queue._reading_signature(item), native
        await asyncio.sleep(0)
        profile['name'] = 'New library name'
        queue.voice_changed('voice')
        await asyncio.sleep(0)
        assert not native.done()
        profile['speed'] = 1.3
        queue.voice_changed('voice')
        await asyncio.gather(native, return_exceptions=True)
        assert native.cancelled() and queue.ahead_signature is None

    asyncio.run(scenario())


@pytest.mark.parametrize('change', ['failure', 'voice', 'moderation', 'reference-language', 'speaker-evidence', 'file',
                                   'artwork', 'legacy-reactions', 'vulkan-device', 'unused-vulkan-device'])
def test_inflight_lookahead_is_checked_again_at_handoff(tmp_path, change):
    store = Store(tmp_path)
    queue = LiveQueue(store, None, None)
    store.data['live_queue_settings']['prepare_next'] = True
    store.data['live_settings'] = {'banned_words': [], 'appearances': []}
    store.data['model_memory_settings'] = {'speech_backend': 'vulkan' if change == 'vulkan-device' else 'pytorch',
                                            'speech_vulkan_device': 0}
    source = tmp_path / 'prompt.wav'
    source.write_bytes(b'original')
    store.data['references'] = [{'id':'ref', 'path':str(source), 'language_id':'pl', 'transcript':'Reference'}]
    store.data['profiles'] = [{'id':'voice', 'reference_id':'ref', 'speed':1.0}]
    item = {'id':'alert', 'status':'delivering', 'reviewed_by':'human','text':'Thank you.', 'profile_id':'voice'}
    store.data['live_alerts'] = [item]
    file_id = 'a'*32
    wav = store.file('audio',file_id,'wav')
    wav.write_bytes(b'prepared')
    result = {'id':file_id,'audio_url':f'/api/audio/{file_id}.wav'}

    async def scenario():
        release = asyncio.Event()
        async def speculative():
            await release.wait()
            return (PreparedReading(error='The engine was busy.') if change=='failure' else
                    PreparedReading(result=result,timing={'audio_seconds':1}))
        def fresh(current):
            assert current is item
            return asyncio.sleep(0,result=PreparedReading(result={'fresh':True}))
        queue.ahead_id, queue.ahead_signature = item['id'], queue._reading_signature(item)
        queue.ahead_task = asyncio.create_task(speculative())
        queue._render_reading = fresh
        consuming = asyncio.create_task(queue._reading_for_delivery(item))
        await asyncio.sleep(0)
        assert queue.ahead_task is None  # the ordinary delivery slot owns it now
        if change == 'voice':
            store.data['profiles'][0]['speed'] = 1.2
        elif change == 'moderation':
            store.data['live_settings']['banned_words'] = ['term']
        elif change == 'reference-language':
            store.data['references'][0]['language_id'] = 'en'
        elif change == 'speaker-evidence':
            store.data['references'][0]['speaker_check'] = {'status': 'multiple_speakers'}
        elif change == 'file':
            source.write_bytes(b'longer replacement')
        elif change == 'artwork':
            store.data['live_settings']['appearances'] = object()  # not even JSON-serializable
        elif change == 'legacy-reactions':
            store.data['donation_analysis_settings'] = {'express_reactions': False}
        elif change in ('vulkan-device', 'unused-vulkan-device'):
            store.data['model_memory_settings']['speech_vulkan_device'] = 1
        release.set()
        reading = await consuming
        if change in ('artwork', 'unused-vulkan-device'):
            assert reading.result == result and reading.timing['prepared_ahead'] and wav.exists()
        else:
            assert reading.result == {'fresh':True}
            if change != 'failure':
                assert not wav.exists()
    asyncio.run(scenario())


def test_expiry_does_not_starve_newer_files_behind_a_locked_page(tmp_path, monkeypatch):
    store = Store(tmp_path)
    ids = [f'{n:032x}' for n in range(104)]
    files = [store.file('audio', identifier, 'wav') for identifier in ids]
    for path in files:
        path.write_bytes(b'audio')
    register_render(store, 'alert', {'id':ids[0], 'audio_url':f'/api/audio/{ids[0]}.wav'})
    with sqlite3.connect(store.root/'live-audio.sqlite3') as db:
        db.execute('UPDATE clips SET created=0')
        db.executemany('INSERT INTO clips(audio_id,alert_id,created,sender) VALUES(?,\'alert\',0,\'\')', [(i,) for i in ids[1:]])
        db.execute('UPDATE clips SET kept=1 WHERE audio_id=?',(ids[-1],))
    locked = set(files[:100])
    original = Path.unlink
    def simulate_open_file(path, *args, **kwargs):
        if path in locked:
            raise PermissionError('An audio player holds this file.')
        return original(path, *args, **kwargs)
    monkeypatch.setattr(Path, 'unlink', simulate_open_file)
    assert expire_clips(store,1,now=90000)==3
    assert all(p.exists() for p in locked) and files[-1].exists()
    assert all(not p.exists() for p in files[100:-1])
    locked.clear()
    assert expire_clips(store,1,now=90000,still_active=lambda:False)==0
    assert expire_clips(store,1,now=90000)==100
