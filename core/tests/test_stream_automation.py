import asyncio
from functools import partial
import json
from types import SimpleNamespace

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.schemas import DonationRequest
from mymio_heart.stream_automation import ChatSample, DonationSample, Settings, StreamAutomation


DONATION = {'kind': 'donation', 'minimum_amount': 10, 'currency': 'PLN'}
COMMAND = {'kind': 'chat_command', 'platform': 'youtube', 'command': '!break', 'role': 'moderator'}
REWARD = {'kind': 'reward', 'platform': 'twitch', 'reward_id': 'reward-1'}


class Launchpad:
    def __init__(self):
        self.calls = []
        self.error = None
        self.boards = [{'name': 'Show', 'tiles': [{'id': 'cue', 'label': 'Take a break'}]}]

    def _boards(self):
        return self.boards

    def _tile(self, identifier):
        return next((tile for board in self.boards for tile in board['tiles'] if tile['id'] == identifier), None)

    async def _run_tile(self, identifier, *, wait=False, check_current=None):
        assert wait
        check_current(self._tile(identifier))
        self.calls.append(identifier)
        if self.error:
            raise self.error
        return {'message': 'Break cue ran.'}


def build(tmp_path):
    app = SimpleNamespace(state=SimpleNamespace(store=SimpleNamespace(root=tmp_path), launchpad=Launchpad()))
    return StreamAutomation(app), app.state.launchpad


def configured(revision=0, *, triggers=(DONATION,), cooldown=10, enabled=True):
    return Settings.model_validate({'revision': revision, 'enabled': enabled, 'rules': [
        {'id': f'rule-{i}', 'name': f'Rule {i}', 'tile_id': 'cue', 'enabled': True, 'cooldown_seconds': cooldown,
         'trigger': trigger} for i, trigger in enumerate(triggers)]})


def donation(identifier, **fields):
    return {'id': identifier, 'kind': 'donation', 'source': 'streamelements', 'status': 'delivered',
            'currency': 'PLN', 'amount': 10, **fields}


@pytest.mark.parametrize('behavior', ['momentary', 'prompt'])
def test_buttons_that_require_user_interaction_cannot_be_automation_targets(tmp_path, behavior):
    async def scenario():
        engine, launchpad = build(tmp_path)
        await engine.save(configured())
        launchpad.boards[0]['tiles'][0]['behavior'] = behavior
        assert not engine.snapshot()['buttons']
        with pytest.raises(HTTPException, match='unavailable'):
            await engine.manual_run('rule-0')
        with pytest.raises(HTTPException, match='run with one press'):
            await engine.save(configured(revision=1, triggers=(DONATION, COMMAND)))

    asyncio.run(scenario())


def test_delivery_rule_excludes_replays_and_applies_currency_threshold_and_cooldown(tmp_path):
    async def scenario():
        engine, launchpad = build(tmp_path)
        assert not engine.snapshot()['enabled']
        await engine.save(configured())
        engine.start()
        try:
            for item in [donation('pending', status='queued'), donation('held', status='held'), donation('demo', is_test=True),
                         donation('replay', _launchpad_replay=True), donation('other-kind', kind='reply'), donation('small', amount=9.95),
                         donation('other-currency', currency='USD'), donation('real'), donation('real')]:
                engine.offer_donation(item)
            await engine.pending.join()
            engine.offer_donation(donation('cooldown', amount=12))
            await engine.pending.join()
            assert launchpad.calls == ['cue']
            snapshot = engine.snapshot()
            assert snapshot['history'][0]['status'] == 'complete'
            assert 'real' not in json.dumps(snapshot)
            assert snapshot['buttons'] == [{'id': 'cue', 'name': 'Take a break', 'board': 'Show'}]
        finally:
            await engine.close()

    asyncio.run(scenario())


def test_dry_run_chat_permissions_reward_scope_and_manual_run_while_paused(tmp_path):
    async def scenario():
        engine, launchpad = build(tmp_path)
        await engine.save(configured(triggers=(COMMAND, REWARD), cooldown=0))
        assert engine.reward_ids('twitch') == {'reward-1'} and not engine.wants_rewards('kick')
        engine.start()
        try:
            assert not engine.test('rule-0', ChatSample(kind='chat_command', text='!break', platform='youtube'))['matched']
            assert engine.test('rule-0', ChatSample(kind='chat_command', text='!BREAK now', platform='youtube', role='moderator'))['matched']
            assert not engine.test('rule-0', ChatSample(kind='chat_command', text='!breaker', platform='youtube', role='moderator'))['matched']
            assert not engine.test('rule-1', DonationSample(kind='donation', amount=20, currency='PLN'))['matched']
            assert launchpad.calls == []
            base = {'platform': 'youtube', 'channel_id': 'trusted', 'is_moderator': True}
            engine.offer_chat({**base, 'id': 'unverified', 'roles_verified': False}, '!break')
            engine.offer_chat({**base, 'id': 'misrouted', 'platform': 'kick'}, '!break')
            engine.offer_chat({**base, 'id': 'mod-command'}, '!break with arguments')
            redeem = {'platform': 'twitch', 'channel_id': 'trusted', 'id': 'event', 'reward_id': 'reward-1'}
            engine.offer_reward({**redeem, 'redemption_status': 'fulfilled'})
            engine.offer_reward({**redeem, 'redemption_status': 'UNFULFILLED'})
            engine.offer_reward({**redeem, 'redemption_status': 'UNFULFILLED'})
            await engine.pending.join()
            assert launchpad.calls == ['cue', 'cue']
            await engine.set_enabled(False)
            engine.offer_chat({**base, 'id': 'paused'}, '!break')
            assert 'run_id' in await engine.manual_run('rule-0')
            await engine.pending.join()
            assert launchpad.calls == ['cue', 'cue', 'cue']
            assert [entry['trigger'] for entry in engine.snapshot()['history']] == ['manual', 'reward', 'chat_command']
        finally:
            await engine.close()

    asyncio.run(scenario())


def test_automation_failure_and_duplicate_receipt_survive_restart(tmp_path):
    async def scenario():
        engine, launchpad = build(tmp_path)
        await engine.save(configured(cooldown=0))
        launchpad.error = HTTPException(409, 'OBS is not connected.')
        engine.start()
        engine.offer_donation(donation('committed-donation'))
        try:
            await engine.pending.join()
            latest = engine.snapshot()['history'][0]
            assert (latest['status'], latest['message']) == ('failed', 'OBS is not connected.')
            with pytest.raises(HTTPException, match='another window'):
                await engine.save(configured())
        finally:
            await engine.close()

        state = json.loads(engine.path.read_text(encoding='utf-8'))
        state['history'][0]['status'] = 'running'
        engine.path.write_text(json.dumps(state), encoding='utf-8')
        restored, new_pad = build(tmp_path)
        assert restored.snapshot()['history'][0]['status'] == 'interrupted'
        restored.start()
        try:
            restored.offer_donation(donation('committed-donation'))
            await restored.pending.join()
            assert not new_pad.calls
            restored.offer_donation(donation('fresh-donation'))
            await restored.pending.join()
            assert new_pad.calls == ['cue']
        finally:
            await restored.close()

    asyncio.run(scenario())


def test_old_event_cannot_run_a_newly_assigned_automation_button(tmp_path):
    async def scenario():
        automation, launchpad = build(tmp_path)
        launchpad.boards[0]['tiles'].append({'id': 'new-cue', 'label': 'New cue'})
        await automation.save(configured(cooldown=0))
        original_event = donation('original-event')
        automation.offer_donation(original_event)
        update = automation.settings.model_dump()
        update['rules'][0]['tile_id'] = 'new-cue'
        await automation.save(Settings.model_validate(update))
        automation.start()
        try:
            await automation.pending.join()
            assert not launchpad.calls
            assert automation.history[0]['status'] == 'skipped'
            automation.offer_donation(original_event)
            automation.offer_donation(donation('new-event'))
            await automation.pending.join()
            assert launchpad.calls == ['new-cue']
        finally:
            await automation.close()

    asyncio.run(scenario())


def test_editing_a_button_while_automation_waits_for_launchpad_skips_the_action(tmp_path):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 52102)) as client:
        async def scenario():
            automation = client.app.state.stream_automation
            launchpad = client.app.state.launchpad
            tile = {'id': 'cue', 'label': 'Pause', 'color': 'blue', 'icon': 'play',
                    'steps': [{'action': 'queue_pause', 'value': True}]}
            await launchpad.command('save_board', {'revision': 0, 'tiles': [tile]})
            await automation.save(configured())
            async with launchpad.macro_lock:
                await automation.manual_run('rule-0')
                async with asyncio.timeout(5):
                    while not automation.history:
                        await asyncio.sleep(.01)
                assert automation.history[0]['status'] == 'running'
                edited = {**tile, 'steps': [{'action': 'queue_mute', 'value': True}]}
                await launchpad.command('save_board', {'revision': 1, 'tiles': [edited]})
            await asyncio.wait_for(automation.pending.join(), 5)
            assert automation.history[0]['status'] == 'skipped'
            queue = client.app.state.live_queue
            assert not queue.settings.paused
            assert not (await launchpad.snapshot())['queue']['muted']

        client.portal.call(scenario)


def test_real_live_route_runs_only_after_held_donation_finishes(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 52102)) as client:
        endpoint = '/api/streamer/automations'
        desktop = {'X-Mymio-Launchpad': '1'}
        settings = configured(cooldown=0).model_dump()
        settings['rules'][0]['tile_id'] = 'pause'
        assert client.get(endpoint).json()['rules'] == []
        assert client.put(endpoint, json=settings).status_code == 403
        state = client.put(endpoint, json=settings, headers=desktop)
        assert state.is_success, state.text
        sample = {'kind': 'donation', 'amount': 10, 'currency': 'PLN'}
        assert client.post(endpoint+'/rule-0/test', json=sample, headers=desktop).json()['matched'] is True
        assert client.get(endpoint).json()['history'] == []

        queue = client.app.state.live_queue
        async def end_display(*args):
            return True

        monkeypatch.setattr(queue, '_wait_for_display', end_display)
        assert client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'cooldown_seconds': 0}).is_success
        payload = DonationRequest(user='Viewer', text='Thank you!', amount=11, currency='PLN', is_test=False)
        alert = client.portal.call(partial(client.app.state.publish_donation, payload, source='streamelements', provider_event_id='paid-donation'))
        assert alert['status'] == 'held'
        assert client.get(endpoint).json()['history'] == []
        assert not queue.settings.paused
        assert client.post('/api/live/queue/'+alert['id']+'/approve').is_success

        async def until_run():
            automation = client.app.state.stream_automation
            async with asyncio.timeout(6):
                while not automation.history or automation.history[0]['status'] == 'running':
                    await asyncio.sleep(.015)

        client.portal.call(until_run)
        assert queue.settings.paused
        assert queue.find(alert['id'])['status'] == 'delivered'
        assert client.get(endpoint).json()['history'][0]['status'] == 'complete'
