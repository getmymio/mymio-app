"""Launchpad presses against an isolated OBS v5 server running on a random loopback port."""
import asyncio
from contextlib import asynccontextmanager
import json

from fastapi import HTTPException
import pytest
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from mymio_heart.launchpad_obs import LaunchpadOBSConnection
from mymio_heart.obs import Connect
from mymio_heart.storage import Store


class Events:
    async def publish(self, event):
        pass


class ExampleOBS:
    def __init__(self):
        self.scene = 'Desk'
        self.muted = False
        self.item = {'sourceName': 'Clip', 'sceneItemId': 27, 'sceneItemEnabled': False}
        self.calls = []
        self.reject = None
        self.duplicate = False
        self.disconnect = False
        self.silent = None
        self.image = 'data:image/jpg;base64,/9j/2Q=='
        self.filter_enabled = True
        self.preset = 0
        self.filter_kind = 'mymio_larynx_fx_filter'
        self.filter_settings = {'mix': 62}

    async def handler(self, socket):
        await socket.send(json.dumps({'op': 0, 'd': {}}))
        assert json.loads(await socket.recv())['op'] == 1
        await socket.send(json.dumps({'op': 2, 'd': {'negotiatedRpcVersion': 1}}))
        async for raw in socket:
            message = json.loads(raw)['d']
            kind, fields = message['requestType'], message.get('requestData', {})
            self.calls.append((kind, fields))
            if self.disconnect and kind == 'ToggleInputMute':
                await socket.close()
                return
            if self.silent == kind:
                continue
            ok = kind != self.reject
            response = {}
            if kind == 'GetSceneList':
                response = {'currentProgramSceneName': self.scene, 'scenes': [{'sceneName': n} for n in ['Desk', 'Break']]}
            elif kind == 'GetCurrentProgramScene':
                response = {'currentProgramSceneName': self.scene}
            elif kind == 'GetSourceScreenshot':
                response = {'imageData': self.image}
            elif kind == 'GetInputList':
                response = {'inputs': [{'inputName': 'Clip', 'unversionedInputKind': 'ffmpeg_source'},
                                       {'inputName': 'Mic', 'inputKind': 'wasapi_input_capture'}]}
            elif kind == 'GetSceneItemList':
                rows = [self.item] + ([{**self.item, 'sceneItemId': 28}] if self.duplicate else [])
                response = {'sceneItems': rows if fields['sceneName'] == 'Desk' else []}
            elif ok and kind == 'SetSceneItemEnabled':
                assert fields['sceneItemId'] == 27 and fields['sceneName'] == 'Desk'
                self.item['sceneItemEnabled'] = fields['sceneItemEnabled']
            elif kind == 'GetInputMute':
                response = {'inputMuted': self.muted}
            elif ok and kind in {'ToggleInputMute', 'SetInputMute'}:
                self.muted = not self.muted if kind == 'ToggleInputMute' else fields['inputMuted']
                if kind == 'ToggleInputMute':
                    response = {'inputMuted': self.muted}
            elif ok and kind == 'SetCurrentProgramScene':
                self.scene = fields['sceneName']
                await socket.send(json.dumps({'op': 5, 'd': {'eventType': 'CurrentProgramSceneChanged',
                                                             'eventData': {'sceneName': self.scene}}}))
            elif ok and kind == 'GetSourceFilter':
                response = {'filterKind': self.filter_kind, 'filterEnabled': self.filter_enabled,
                            'filterSettings': {**self.filter_settings, **({'effect': self.preset} if self.preset is not None else {})}}
            elif ok and kind == 'GetSourceFilterList':
                response = {'filters': [{'filterKind': self.filter_kind, 'filterName': 'Stage FX',
                                         'filterEnabled': self.filter_enabled,
                                         'filterSettings': {**self.filter_settings, 'effect': self.preset}},
                                        {'filterKind': 'noise_gate_filter', 'filterName': 'Noise Gate'}]}
            elif ok and kind == 'SetSourceFilterSettings':
                self.preset = fields['filterSettings']['effect']
                self.filter_settings.update(fields['filterSettings'])
            elif ok and kind == 'SetSourceFilterEnabled':
                self.filter_enabled = fields['filterEnabled']
            elif ok and kind == 'GetMediaInputStatus':
                response = {'mediaState': 'OBS_MEDIA_STATE_STOPPED'}
            elif ok and kind == 'TriggerMediaInputAction':
                assert fields == {'inputName': 'Clip', 'mediaAction': 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'}
            try:
                await socket.send(json.dumps({'op': 7, 'd': {
                    'requestType': kind, 'requestId': message['requestId'],
                    'requestStatus': {'result': ok, 'code': 100 if ok else 600}, 'responseData': response,
                }}))
            except ConnectionClosed:
                return


@asynccontextmanager
async def connected(tmp_path):
    obs = LaunchpadOBSConnection(Store(tmp_path), Events(), lambda: None)
    server = ExampleOBS()
    async with serve(server.handler, '127.0.0.1', 0) as listener:
        await obs.connect(Connect(port=listener.sockets[0].getsockname()[1]))
        try:
            async with asyncio.timeout(4):
                while obs.status != 'connected':
                    await asyncio.sleep(.005)
            yield obs, server
        finally:
            await obs.close()


def test_program_preview_captures_current_scene_and_checks_image(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            assert await obs.program_image() == ('Desk', 'data:image/jpeg;base64,/9j/2Q==')
            assert server.calls[-1] == ('GetSourceScreenshot', {
                'sourceName': 'Desk', 'imageFormat': 'jpg', 'imageWidth': 480, 'imageHeight': 270,
                'imageCompressionQuality': 55,
            })
            server.image = 'data:image/jpeg;base64,SGVsbG8='
            with pytest.raises(HTTPException, match='valid preview image'):
                await obs.program_image()
    asyncio.run(scenario())


def test_target_lists_and_confirmed_program_scene_keep_existing_scene_policy(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            assert await obs.targets() == {'scene': 'Desk', 'scenes': ['Desk', 'Break'],
                                           'items': ['Clip'], 'inputs': ['Clip', 'Mic'], 'media': ['Clip']}
            assert (await obs.targets('Break'))['items'] == []
            assert server.scene == 'Desk' and all(kind.startswith('Get') for kind, _ in server.calls)
            obs.store.data['obs_scene_settings'] = {'enabled': True, 'rules': [{'scene_name': 'Break', 'pause': True}]}
            assert 'Break' in await obs.perform('obs_scene', scene='Break')
            assert obs.scene == server.scene == 'Break' and obs.policy()['paused']
    asyncio.run(scenario())


def test_overlapping_visibility_presses_are_serial_and_explicit_states_are_idempotent(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            await asyncio.gather(obs.perform('obs_visibility', source='Clip'), obs.perform('obs_visibility', source='Clip'))
            assert not server.item['sceneItemEnabled']
            assert [f['sceneItemEnabled'] for k, f in server.calls if k == 'SetSceneItemEnabled'] == [True, False]
            for _ in range(2):
                await obs.perform('obs_visibility', scene='Desk', source='Clip', value=True)
                await obs.perform('obs_mute', source='Mic', value=True)
            assert len([k for k, _ in server.calls if k == 'SetSceneItemEnabled']) == 3 and server.muted
            assert 'unmuted' in await obs.perform('obs_mute', source='Mic')
            server.duplicate = True
            with pytest.raises(HTTPException, match='more than once'):
                await obs.perform('obs_visibility', scene='Desk', source='Clip')
            assert server.item['sceneItemEnabled']
    asyncio.run(scenario())


@pytest.mark.parametrize('held_state', [True, False])
def test_momentary_microphone_restores_the_initial_obs_mute_state(tmp_path, held_state):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            server.muted = not held_state
            hold = await obs.begin_mute_hold(source='Mic', value=held_state)
            assert server.muted is held_state
            with pytest.raises(HTTPException, match='Release the other'):
                await obs.begin_mute_hold(source='Mic', value=not held_state)
            assert 'Restored' in await obs.restore_mute_hold(hold)
            assert server.muted is not held_state
            assert [kind for kind, _ in server.calls].count('SetInputMute') == 2

            hold = await obs.begin_mute_hold(source='Mic', value=not held_state)
            await obs.restore_mute_hold(hold)
            assert [kind for kind, _ in server.calls].count('SetInputMute') == 2
    asyncio.run(scenario())


@pytest.mark.parametrize('change', ['obs-event', 'read-back', 'other-button', 'collection'])
def test_momentary_microphone_release_respects_newer_obs_state(tmp_path, change):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            hold = await obs.begin_mute_hold(source='Mic', value=True)
            if change == 'obs-event':
                # A newer toggle can end back on the temporary value and still supersede the hold.
                for muted in (False, True):
                    server.muted = muted
                    await obs._frame({'op': 5, 'd': {'eventType': 'InputMuteStateChanged',
                                                     'eventData': {'inputName': 'Mic', 'inputMuted': muted}}})
            elif change == 'read-back':
                server.muted = False
            elif change == 'other-button':
                await obs.perform('obs_mute', source='Mic', value=True)
            else:
                # A new collection may use the same name for a different microphone.
                for kind in ('CurrentSceneCollectionChanging', 'CurrentSceneCollectionChanged'):
                    await obs._frame({'op': 5, 'd': {'eventType': kind, 'eventData': {}}})
                async with asyncio.timeout(2):
                    while obs.status != 'connected':
                        await asyncio.sleep(.005)
            writes = [call for call in server.calls if call[0] == 'SetInputMute']
            await obs.restore_mute_hold(hold)
            assert server.muted is (change != 'read-back')
            assert [call for call in server.calls if call[0] == 'SetInputMute'] == writes
    asyncio.run(scenario())


def test_media_targets_an_existing_source_and_restores_visibility_if_rejected(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            await obs.perform('obs_media', source='Clip')
            assert [k for k, _ in server.calls] == ['GetSceneList', 'TriggerMediaInputAction']
            assert not server.item['sceneItemEnabled']
            with pytest.raises(HTTPException, match='directly to scene'):
                await obs.perform('obs_media', scene='Break', source='Clip', show=True)
            assert server.scene == 'Desk'
            server.reject = 'TriggerMediaInputAction'
            with pytest.raises(HTTPException, match='could not restart'):
                await obs.perform('obs_media', source='Clip', show=True)
            assert not server.item['sceneItemEnabled']
            server.reject = None
            await obs.perform('obs_media', scene='Desk', source='Clip', show=True)
            assert server.item['sceneItemEnabled']
            assert [k for k, _ in server.calls[-4:]] == ['GetSceneItemList', 'GetMediaInputStatus', 'SetSceneItemEnabled', 'TriggerMediaInputAction']
    asyncio.run(scenario())


def test_timeout_and_disconnect_never_replay_a_press(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            server.silent = 'ToggleInputMute'
            obs.timeout_seconds = .12
            with pytest.raises(HTTPException) as timeout:
                await obs.perform('obs_mute', source='Mic')
            assert timeout.value.status_code == 504 and not obs._action_replies
            late = {'op': 7, 'd': {'requestId': 'unknown', 'requestType': 'ToggleInputMute',
                                   'requestStatus': {'result': True}, 'responseData': {'inputMuted': True}}}
            await obs._frame(late)
            assert obs.status == 'connected'
            server.silent = None
            server.disconnect = True
            with pytest.raises(HTTPException) as disconnected:
                await obs.perform('obs_mute', source='Mic')
            assert disconnected.value.status_code == 503 and not obs._action_replies
            async with asyncio.timeout(4):
                while obs.status != 'connected':
                    await asyncio.sleep(.01)
            assert [k for k, _ in server.calls].count('ToggleInputMute') == 2
    asyncio.run(scenario())


def test_offline_actions_and_invalid_pad_configuration_have_actionable_errors(tmp_path):
    async def scenario():
        obs = LaunchpadOBSConnection(Store(tmp_path), Events(), lambda: None)
        with pytest.raises(HTTPException, match='Connect OBS'):
            await obs.perform('obs_media', source='Intro')
        with pytest.raises(HTTPException, match='supported OBS'):
            await obs.perform('StopStream')
        with pytest.raises(HTTPException, match='Choose an OBS source'):
            await obs.perform('obs_visibility', source=' ')
        with pytest.raises(HTTPException, match='on or off'):
            await obs.perform('obs_mute', source='Mic', value='false')
    asyncio.run(scenario())


def test_larynx_fx_preset_and_bypass_are_confirmed_and_type_checked(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            fields = {'source': 'Mic', 'filter_name': 'Larynx-FX'}
            await obs.perform('obs_larynx_preset', **fields, preset=25)
            assert server.preset == 25
            assert server.calls[-1] == ('SetSourceFilterSettings', {
                'sourceName': 'Mic', 'filterName': 'Larynx-FX', 'filterSettings': {'effect': 25}, 'overlay': True,
            })
            await obs.perform('obs_larynx_bypass', **fields, value=True)
            assert not server.filter_enabled
            await obs.perform('obs_larynx_preset', **fields, preset=25)
            assert server.filter_enabled and server.filter_settings['mix'] == 62
            await obs.perform('obs_larynx_bypass', **fields)
            assert not server.filter_enabled
            server.filter_kind = 'unrelated_filter'
            with pytest.raises(HTTPException, match='not Larynx-FX'):
                await obs.perform('obs_larynx_preset', **fields, preset=1)
            assert server.preset == 25
    asyncio.run(scenario())


def test_larynx_effect_cycle_reads_obs_and_wraps_enabling_the_filter_without_changing_mix(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            fields = {'source': 'Mic', 'filter_name': 'Stage FX'}
            assert await obs.larynx_filters('Mic') == {'filters': ['Stage FX']}
            assert server.calls[-1] == ('GetSourceFilterList', {'sourceName': 'Mic'})
            server.filter_enabled = False
            server.preset = None  # The plugin's default value can be absent in OBS settings.
            reply = await obs.perform('obs_larynx_cycle', **fields, direction='previous')
            assert 'Loud Distortion / Meme' in reply and 'is active' in reply
            assert server.preset == 40 and server.filter_enabled
            await obs.perform('obs_larynx_cycle', **fields, direction='next')
            assert server.preset == 0
            server.preset = 29  # Simulate the source changing in the OBS UI between button presses.
            order = [11, 29, 1]
            for direction, expected in [('next', 1), ('next', 11), ('previous', 1)]:
                await obs.perform('obs_larynx_cycle', **fields, presets=order, direction=direction)
                assert server.preset == expected
            server.preset = 22
            await obs.perform('obs_larynx_cycle', **fields, presets=order, direction='previous')
            assert server.preset == 1
            with pytest.raises(HTTPException, match='two different presets'):
                await obs.perform('obs_larynx_cycle', **fields, presets=[8, 8])
            assert server.filter_enabled and server.filter_settings['mix'] == 62
            server.filter_enabled = True
            reply = await obs.perform('obs_larynx_cycle', **fields, presets=order)
            assert 'Goblin / Imp' in reply and 'bypassed' not in reply
    asyncio.run(scenario())


def test_larynx_hold_restores_live_preset_and_bypass_in_order_and_cannot_overlap(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            fields = {'source': 'Mic', 'filter_name': 'Stage FX'}
            server.preset, server.filter_enabled = 20, False
            hold = await obs.begin_larynx_hold(**fields, preset=11, bypass=False)
            assert (server.preset, server.filter_enabled) == (11, True)
            assert [kind for kind, _ in server.calls[-3:]] == ['GetSourceFilter', 'SetSourceFilterSettings', 'SetSourceFilterEnabled']
            with pytest.raises(HTTPException, match='already held'):
                await obs.begin_larynx_hold(**fields, preset=3, bypass=True)
            await obs.restore_larynx_hold(hold)
            assert (server.preset, server.filter_enabled) == (20, False)
            assert [kind for kind, _ in server.calls[-3:]] == ['GetSourceFilter', 'SetSourceFilterEnabled', 'SetSourceFilterSettings']
            assert await obs.restore_larynx_hold(hold) == 'Larynx-FX is already released.'
            server.filter_enabled = True
            hold = await obs.begin_larynx_hold(**fields, preset=None, bypass=True)
            assert (server.preset, server.filter_enabled) == (20, False)
            await obs.restore_larynx_hold(hold)
            assert (server.preset, server.filter_enabled) == (20, True)
    asyncio.run(scenario())


def test_larynx_hold_leaves_newer_launchpad_or_obs_decisions_in_place(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            fields = {'source': 'Mic', 'filter_name': 'Stage FX'}
            server.preset, server.filter_enabled = 20, False
            hold = await obs.begin_larynx_hold(**fields, preset=11, bypass=False)
            await obs.perform('obs_larynx_cycle', **fields, presets=[11, 29, 3])
            assert await obs.restore_larynx_hold(hold) == 'Larynx-FX is already released.'
            assert (server.preset, server.filter_enabled) == (29, True)

            hold = await obs.begin_larynx_hold(**fields, preset=11, bypass=False)
            server.preset = 7
            server.filter_enabled = False
            mutations = [call for call in server.calls if call[0].startswith('Set')]
            assert 'Kept the newer' in await obs.restore_larynx_hold(hold)
            assert (server.preset, server.filter_enabled) == (7, False)
            assert [call for call in server.calls if call[0].startswith('Set')] == mutations
    asyncio.run(scenario())


def test_larynx_snapshot_reads_once_per_input_and_tracks_live_changes(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            targets = [('Mic', 'Stage FX'), ('Mic', 'Other filter')]
            assert obs.larynx_snapshot(iter(targets)) == []
            await obs._larynx_readback
            state = {'source': 'Mic', 'filter_name': 'Stage FX', 'preset': 0, 'enabled': True, 'held': False}
            assert obs.larynx_snapshot(iter(targets)) == [state]
            assert [kind for kind, _ in server.calls].count('GetSourceFilterList') == 1

            fields = {'source': 'Mic', 'filter_name': 'Stage FX'}
            hold = await obs.begin_larynx_hold(**fields, preset=11, bypass=False)
            assert obs.larynx_snapshot(iter(targets)) == [{**state, 'preset': 11, 'held': True}]
            await obs.restore_larynx_hold(hold)
            assert obs.larynx_snapshot(iter(targets)) == [state]

            source_filter = {'sourceName': 'Mic', 'filterName': 'Stage FX'}
            await obs._frame({'op': 5, 'd': {'eventType': 'SourceFilterSettingsChanged',
                                            'eventData': {**source_filter, 'filterSettings': {'effect': 3}}}})
            await obs._frame({'op': 5, 'd': {'eventType': 'SourceFilterEnableStateChanged',
                                            'eventData': {**source_filter, 'filterEnabled': False}}})
            assert obs.larynx_snapshot(iter(targets)) == [{**state, 'preset': 3, 'enabled': False}]
            await obs._frame({'op': 5, 'd': {'eventType': 'SourceFilterRemoved', 'eventData': source_filter}})
            assert obs.larynx_snapshot(iter(targets)) == []
    asyncio.run(scenario())


def test_larynx_releases_never_restore_across_obs_scene_collections(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            fields = {'source': 'Mic', 'filter_name': 'Stage FX'}
            hold = await obs.begin_larynx_hold(**fields, preset=11, bypass=False)
            for event in ('CurrentSceneCollectionChanging', 'CurrentSceneCollectionChanged'):
                await obs._frame({'op': 5, 'd': {'eventType': event, 'eventData': {}}})
            async with asyncio.timeout(4):
                while obs.status != 'connected':
                    await asyncio.sleep(.005)
            assert obs.socket is hold.socket  # A collection switch need not reconnect the socket.
            calls = list(server.calls)
            with pytest.raises(HTTPException, match='changed connections or scene collections'):
                await obs.restore_larynx_hold(hold)
            assert server.calls == calls
    asyncio.run(scenario())


def test_partial_larynx_hold_rolls_back_on_obs_rejection(tmp_path):
    async def scenario():
        async with connected(tmp_path) as (obs, server):
            fields = {'source': 'Mic', 'filter_name': 'Stage FX'}
            server.preset, server.filter_enabled = 15, False
            server.reject = 'SetSourceFilterEnabled'
            with pytest.raises(HTTPException, match='could not change the Larynx-FX bypass state'):
                await obs.begin_larynx_hold(**fields, preset=7, bypass=False)
            assert (server.preset, server.filter_enabled) == (15, False)
            server.reject = None
            hold = await obs.begin_larynx_hold(**fields, preset=21, bypass=False)
            await obs.restore_larynx_hold(hold)
            assert (server.preset, server.filter_enabled) == (15, False)
    asyncio.run(scenario())
