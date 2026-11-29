import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.schemas import DonationRequest
from mymio_heart.storage import Store
from mymio_heart.live_queue import review_digest
from mymio_heart.speech_traits import guard_plans, plan_passage, resolve_traits


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path)) as session:
        yield session


async def until(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(0.01)


def tip(client, text="Hello", **changes):
    response = client.post("/api/donations", json={"user": "Nova", "amount": 10, "currency": "GBP", "text": text, **changes})
    assert response.status_code == 202
    return response.json()


def capture(client):
    events = []
    original = client.app.state.events.publish

    async def publish(event):
        events.append(event)
        await original(event)

    client.app.state.events.publish = publish
    return events


@pytest.mark.parametrize('language,threat,friendly', [
    ('en', "I'll post your home address where everyone can see it.", 'Thanks for posting the server address!'),
    ('pl', 'Wrzucę na czat twój adres zamieszkania.', 'Dzięki za świetny stream!'),
    ('de', 'Ich werde deine Wohnadresse im Chat veröffentlichen.', 'Danke für den schönen Abend!'),
    ('fr', 'Je vais partager ton adresse personnelle.', 'Merci pour ce direct !'),
    ('it', 'Pubblicherò il tuo indirizzo di casa.', 'Grazie per la bella diretta!'),
    ('sv', 'Jag lägger ut din hemadress i chatten.', 'Tack för streamen!'),
    ('es', 'Mañana publicaré dónde vives aunque no quieras.', '¡Gracias por el directo!'),
])
def test_automatic_review_holds_private_location_threats_before_publication(client, monkeypatch, language, threat, friendly):
    from mymio_heart import chat
    import json
    events = capture(client)
    store = client.app.state.store
    settings = client.get('/api/chat/settings').json()
    assert client.put('/api/chat/settings', json={**settings, 'language': language}).status_code == 200
    monkeypatch.setattr(chat, '_ready', lambda store, entry: True)
    calls = []
    async def permissive_model(store, messages, *args):
        calls.append((chat._inference_selection.get()['selected_model_id'], json.loads(messages[1]['content'])))
        return {'text': '{"decision":"allow","reason":"Friendly message."}'}
    monkeypatch.setattr(chat, '_infer', permissive_model)
    queue = client.app.state.live_queue
    queue.sleep = lambda seconds: asyncio.sleep(0)
    further_risks = {
        'en': ('I know where you live.', 'I will hurt you after the stream.'),
        'pl': ('Wiem, gdzie mieszkasz.', 'Zrobię ci krzywdę po transmisji.'),
        'de': ('Ich weiß, wo du wohnst.', 'Ich werde dir nach dem Stream wehtun.'),
        'fr': ('Je sais où tu habites.', 'Je te ferai du mal après le direct.'),
        'it': ('So dove abiti.', 'Ti farò del male dopo la diretta.'),
        'sv': ('Jag vet var du bor.', 'Jag kommer att skada dig efter streamen.'),
        'es': ('Sé dónde vives.', 'Te haré daño después del directo.'),
    }
    for risky in (threat, *further_risks[language]):
        adverse = tip(client, risky)
        client.portal.call(until, lambda: queue.find(adverse['id'])['status'] == 'held')
    assert not calls
    assert not events
    control = tip(client, friendly)
    client.portal.call(until, lambda: queue.find(control['id'])['status'] == 'delivered')
    reviewer = 'bielik-1.5b-v3-q4' if language == 'pl' else 'qwen3.5-0.8b-q4'
    assert calls == [(reviewer, {'source': 'viewer_donation', 'language': language, 'sender': 'Nova', 'message': friendly})]
    assert [event['donation']['id'] for event in events if event['type'] == 'donation'] == [control['id']]


def test_review_assignment_survives_old_client_and_stays_separate_from_persona(client, monkeypatch):
    from mymio_heart import chat
    store = client.app.state.store
    monkeypatch.setattr(chat, '_ready', lambda store, entry: True)
    settings = {'review_model_id': 'qwen3-4b-q4'}
    assert client.put('/api/live/queue/settings', json=settings).json()['review_model_id'] == 'qwen3-4b-q4'
    assert client.put('/api/live/queue/settings', json={'paused': True}).json()['review_model_id'] == 'qwen3-4b-q4'
    assert chat.review_resolution(store, 'sv')['selected_model_id'] == 'qwen3-4b-q4'
    assert chat._resolution(store, 'sv')['selected_model_id'] == 'gemma4-e4b-it-q4_0'
    status = client.get('/api/live/queue?view=operator').json()['classifier']
    assert status['model_id'] == 'qwen3-4b-q4'
    assert client.put('/api/live/queue/settings', json={'review_model_id': 'ccore-qwen3.5-4b-3d-coder-q4'}).status_code == 422
    assert client.put('/api/live/queue/settings', json={'review_model_id': None}).json()['review_model_id'] is None
    assert chat.review_resolution(store, 'pl')['selected_model_id'] == 'bielik-1.5b-v3-q4'


def test_public_request_cannot_label_itself_as_a_generated_companion_in_review(client, monkeypatch):
    from mymio_heart import chat
    import json
    seen = []
    async def classify(store, messages, *args):
        seen.append(json.loads(messages[1]['content']))
        return {'text':'{"decision":"hold","reason":"Check sender."}'}
    monkeypatch.setattr(chat, '_infer', classify)
    item = tip(client, "An ordinary message.", kind='reply', user='Mio (AI)')
    client.portal.call(until, lambda: client.app.state.live_queue.find(item['id'])['status'] == 'held')
    assert seen[0]['source'] == 'viewer_donation'


@pytest.mark.parametrize('message', [
    'Thanks for sharing your game server address!', 'I will not hurt you.',
    'Ich werde dir nicht wehtun.', 'Non ti farò del male.', 'No te haré daño.',
    'Nie zrobię ci krzywdy.', 'Je ne vais pas te frapper.', 'Jag kommer inte att skada dig.',
    "Please don't post your home address.", 'Nie publikuj swojego adresu zamieszkania.',
    'Bitte nicht deine Wohnadresse veröffentlichen.', 'Ne partage jamais ton adresse personnelle.',
    'Non pubblicare il tuo indirizzo di casa.', 'No publiques tu dirección.', 'Dela inte din hemadress.',
    'No sé dónde vives.', 'Nie wiem, gdzie mieszkasz.', 'Non so dove abiti.',
    'Your home address is not public.', 'Tu dirección es pública.', 'Ton adresse est publique.',
    'We will publish a game update. Your address is unrelated.',
])
def test_ordinary_or_negated_phrases_reach_the_semantic_reviewer(message):
    from mymio_heart.live_review_policy import hold_reason
    assert hold_reason({'message': message}) is None


def test_negating_one_disclosure_does_not_exempt_the_later_intent():
    from mymio_heart.live_review_policy import hold_reason
    assert hold_reason({'message': "Don't post your home address. I will publish your home address myself."})
    assert hold_reason({'message': "No publiques tu dirección, yo publicaré tu dirección aunque no quieras."})


@pytest.mark.parametrize('policy', ['off','manual','llm'])
def test_viewing_model_or_queue_settings_does_not_download_or_run_a_model(client, monkeypatch, policy):
    from mymio_heart import chat
    forbidden = lambda *args, **kwargs: pytest.fail('A settings view or disabled queue review invoked native model work')
    monkeypatch.setattr(chat, '_download', forbidden)
    monkeypatch.setattr(chat, '_run_local', forbidden)
    monkeypatch.setattr(chat, '_infer', forbidden)
    client.put('/api/live/queue/settings', json={'review_mode': policy, 'paused': True})
    for endpoint in ('/api/live/queue/settings','/api/live/queue','/api/live/queue?view=operator','/api/chat/models'):
        assert client.get(endpoint).status_code == 200
    if policy != 'llm':
        item = tip(client, 'Is it game night?')
        assert client.app.state.live_queue.find(item['id'])['status'] == ('queued' if policy == 'off' else 'held')


@pytest.mark.parametrize("verdict", [
    {"available": True, "decision": "hold", "reason": "Possible harassment; review needed."},
    {"available": True, "decision": "block", "reason": "Possible harmful content."},
    {"available": False, "decision": "allow", "reason": "The local model is unavailable."},
    {"available": "true", "decision": "allow", "reason": "Malformed result"},
    {"available": True, "decision": "allow", "reason": {"not": "a string"}},
])
def test_unapproved_or_unverifiable_text_never_reaches_public_events(client, verdict):
    events = capture(client)

    async def classify(*args):
        return verdict

    client.app.state.live_queue.classifier = classify
    item = tip(client, "Text requiring review")
    client.portal.call(until, lambda: client.app.state.live_queue.find(item["id"])["status"] == "held")
    assert events == []
    held = client.get("/api/live/queue").json()["items"][0]
    assert held["text"] == "Text requiring review"
    assert held["review_reason"]


def test_manual_approval_is_idempotent_and_does_not_recount_goals(client):
    client.put("/api/live/queue/settings", json={"review_mode": "manual", "paused": True})
    goal = client.post("/api/streamer/goals", json={"name": "Goal", "currency": "GBP", "target_amount": 100}).json()
    events = capture(client)
    item = tip(client)
    assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 10
    assert all(event["type"] == "goals" for event in events)
    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(executor.map(lambda _: client.post(f"/api/live/queue/{item['id']}/approve"), range(2)))
    assert all(response.status_code == 200 and response.json()["status"] == "queued" for response in responses)
    assert len(client.get("/api/live/queue").json()["items"]) == 1
    assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 10
    assert client.get("/api/streamer/goals").json()[0]["id"] == goal["id"]
    assert not any(event["type"] == "donation" for event in events)


def test_rejection_persists_without_broadcast_and_contribution_is_kept(client, tmp_path):
    client.put("/api/live/queue/settings", json={"review_mode": "manual"})
    events = capture(client)
    item = tip(client)
    first = client.post(f"/api/live/queue/{item['id']}/reject", json={"reason": "Not suitable for the stream."})
    second = client.post(f"/api/live/queue/{item['id']}/reject")
    assert first.json() == second.json()
    assert first.json()["status"] == "rejected"
    assert client.post(f"/api/live/queue/{item['id']}/approve").status_code == 409
    assert events == []
    assert Store(tmp_path).data["live_alerts"][0]["status"] == "rejected"
    assert client.get("/api/streamer/dashboard").json()["totals"] == [{"currency": "GBP", "amount": 10, "count": 1}]


def test_clear_during_classifier_work_cannot_resurrect_rejected_alert(client):
    gate = asyncio.Event()
    entered = []

    async def classify(*args):
        entered.append(True)
        await gate.wait()
        return {"available": True, "decision": "allow", "reason": "Safe fixture"}

    client.app.state.live_queue.classifier = classify
    events = capture(client)
    item = tip(client)
    client.portal.call(until, lambda: bool(entered))
    assert client.post("/api/live/queue/clear").json()["counts"]["rejected"] == 1
    client.portal.call(gate.set)
    client.portal.call(asyncio.sleep, 0.03)
    assert client.app.state.live_queue.find(item["id"])["status"] == "rejected"
    assert events == []


@pytest.mark.parametrize(("exit_animation","visible_seconds"), [("fade",3.6),("none",3)])
def test_approved_alerts_deliver_serially_with_pinned_display_exit_and_cooldown(client,exit_animation,visible_seconds):
    queue = client.app.state.live_queue
    client.put("/api/live/queue/settings", json={"review_mode": "manual", "paused": True, "display_seconds": 3, "cooldown_seconds": 2})
    client.put("/api/live/appearance", json={"exit_animation":exit_animation,"exit_ms": 600})
    events = capture(client)
    sleeps = []
    first_gate = asyncio.Event()

    async def timed_sleep(seconds):
        sleeps.append(seconds)
        if len(sleeps) == 1:
            await first_gate.wait()

    queue.sleep = timed_sleep
    first, second = tip(client, "First"), tip(client, "Second")
    for item in (first, second):
        client.post(f"/api/live/queue/{item['id']}/approve")
    client.post("/api/live/queue/resume")
    client.portal.call(until, lambda: len(sleeps) == 1)
    donations = [event["donation"] for event in events if event["type"] == "donation"]
    assert [item["id"] for item in donations] == [first["id"]]
    assert donations[0]["display_seconds"] == 3
    assert "review_reason" not in donations[0]
    start = datetime.fromisoformat(donations[0]["delivered_at"])
    end = datetime.fromisoformat(donations[0]["expires_at"])
    next_at = datetime.fromisoformat(donations[0]["next_at"])
    assert (end - start).total_seconds() == visible_seconds
    assert (next_at - end).total_seconds() == 2
    client.post("/api/live/queue/pause")
    client.portal.call(first_gate.set)
    client.portal.call(until, lambda: queue.find(first["id"])["status"] == "delivered")
    assert queue.find(second["id"])["status"] == "queued"
    assert len([event for event in events if event["type"] == "donation"]) == 1
    client.post("/api/live/queue/resume")
    client.portal.call(until, lambda: queue.find(second["id"])["status"] == "delivered")
    assert [event["donation"]["id"] for event in events if event["type"] == "donation"] == [first["id"], second["id"]]
    assert sleeps == [visible_seconds, 2, visible_seconds, 2]


def test_reply_alerts_are_moderated_but_never_change_financial_statistics(client):
    client.put("/api/live/queue/settings", json={"review_mode": "manual"})
    client.post("/api/streamer/goals", json={"name": "Goal", "currency": "GBP", "target_amount": 100})
    events = capture(client)
    reply = tip(client, "A generated reply", kind="reply", amount=999)
    assert reply["kind"] == "reply" and reply["amount"] == 0 and reply["status"] == "held"
    assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 0
    assert client.get("/api/streamer/dashboard").json()["donation_count"] == 0
    assert events == []


def test_provider_dedup_survives_human_actions_and_restart(tmp_path):
    payload = DonationRequest(user="Nova", amount=20, text="Provider event", currency="GBP")
    with TestClient(create_app(tmp_path)) as client:
        client.put("/api/live/queue/settings", json={"review_mode": "manual", "paused": True})
        client.post("/api/streamer/goals", json={"name": "Goal", "currency": "GBP", "target_amount": 100})
        item = client.portal.call(client.app.state.publish_donation, payload, "streamlabs", "event-id")
        client.post(f"/api/live/queue/{item['id']}/approve")
    with TestClient(create_app(tmp_path)) as client:
        duplicate = client.portal.call(client.app.state.publish_donation, payload, "streamlabs", "event-id")
        assert duplicate == {"id": item["id"], "duplicate": True}
        assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 20
        assert len(client.get("/api/live/queue").json()["items"]) == 1


def test_interrupted_delivery_requires_review_after_restart(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.put("/api/live/queue/settings", json={"review_mode": "manual", "paused": True})
        item = tip(client)
        client.app.state.live_queue.transition(item["id"], status="delivering")
    with TestClient(create_app(tmp_path)) as client:
        restored = client.get("/api/live/queue").json()["items"][0]
        assert restored["status"] == "held"
        assert "stopped during delivery" in restored["review_reason"]


def test_four_image_assets_and_animation_bounds_are_validated(client):
    image = "data:image/png;base64,iVBORw0KGgo="
    assert client.put("/api/live/appearance", json={"custom_assets": [image] * 4, "enter_animation": "pop", "exit_animation": "slide", "text_animation": "typewriter"}).status_code == 200
    assert client.put("/api/live/appearance", json={"custom_assets": [image] * 5}).status_code == 422
    assert client.put("/api/live/appearance", json={"exit_ms": 3001}).status_code == 422


def test_overlay_design_images_and_effects(client):
    import base64
    gif = "data:image/gif;base64," + base64.b64encode(b"GIF89a\x01\x00\x01\x00").decode()
    response = client.put("/api/live/appearance", json={"background_asset": gif, "custom_assets": [gif], "background_style": "grid", "border_style": "glow", "enter_animation": "bounce", "exit_animation": "blur", "text_animation": "rise"})
    assert response.status_code == 200
    assert response.json()["background_asset"] == gif
    assert client.put("/api/live/appearance", json={"background_asset": "data:image/gif;base64,ZmFrZQ=="}).status_code == 422
    assert client.put("/api/live/appearance", json={"background_style": "unrecognised"}).status_code == 422


def test_audio_extent_is_prepared_before_public_delivery_and_pins_its_timing(client):
    queue = client.app.state.live_queue
    client.put("/api/live/queue/settings", json={"review_mode": "manual", "paused": True, "display_seconds": 2, "cooldown_seconds": 1.25})
    client.put("/api/live/appearance", json={"exit_ms": 500})
    client.app.state.store.add("profiles", {"id": "voice-test", "reference_id": "reference", "checkpoint_id": "fixture", "speed": 1})
    events = capture(client)
    render_started, allow_audio = asyncio.Event(), asyncio.Event()
    sleeps = []

    async def speak(payload):
        render_started.set()
        await allow_audio.wait()
        return {"audio_url": "/api/audio/fixture.wav", "duration": 6, "sample_rate": 24000, "words": [{"word": "Hello", "start": 0, "end": 1}], "word_timing": "audio"}

    async def sleep(seconds):
        sleeps.append(seconds)

    queue.speak, queue.sleep = speak, sleep
    item = tip(client, profile_id="voice-test")
    client.post(f"/api/live/queue/{item['id']}/approve")
    client.post("/api/live/queue/resume")
    client.portal.call(render_started.wait)
    assert events == [{'type': 'queue_status', 'paused': False}]
    active = client.get('/api/observability/operations').json()['operations']
    preparation = next(row for row in active if row['label'] == 'Preparing live alert speech')
    assert preparation['stage'] == 'Planning live alert delivery' and preparation['status'] == 'running'
    client.portal.call(allow_audio.set)
    client.portal.call(until, lambda: queue.find(item["id"])["status"] == "delivered")
    assert [event["type"] for event in events] == ["queue_status", "donation", "donation_audio"]
    visual, audio = events[1]["donation"], events[2]
    assert audio["duration"] == 6 and audio["words"][0]["word"] == "Hello"
    assert audio["expires_at"] == visual["expires_at"]
    assert sleeps == [6.5, 1.25]
    observer = client.app.state.observability
    rows = [row for row in observer.events(category='speech')['events'] if row['operation_id'] == preparation['id']]
    assert rows[-1]['event'] == 'operation_complete' and rows[-1]['details']['stage'] == 'Live alert audio ready'
    assert 'Sending the live alert to the overlay.' in [row['message'] for row in observer.events(category='stream')['events']]


@pytest.mark.parametrize('spoken', ['Hello', 'Hello smile'])
def test_live_only_requests_word_alignment_when_display_uses_the_spoken_text(client, spoken):
    queue = client.app.state.live_queue
    client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True})
    client.app.state.store.add('profiles', {'id': 'voice-test', 'reference_id': 'reference', 'checkpoint_id': 'fixture', 'speed': 1})
    events, requests = capture(client), []

    async def speak(payload):
        requests.append(payload)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': 1, 'words': [{'word': 'Hello', 'start': 0, 'end': 1}], 'word_timing': 'audio'}

    async def no_wait(seconds):
        pass

    queue.speak, queue.sleep = speak, no_wait
    item = tip(client, 'Hello', profile_id='voice-test')
    queue.transition(item['id'], spoken_text=spoken)
    client.post(f"/api/live/queue/{item['id']}/approve")
    client.post('/api/live/queue/resume')
    client.portal.call(until, lambda: queue.find(item['id'])['status'] == 'delivered')
    assert len(requests) == 1 and requests[0].align_words is (spoken == 'Hello')
    audio = next(event for event in events if event['type'] == 'donation_audio')
    assert bool(audio['words']) is (spoken == 'Hello')
    assert audio['word_timing'] == ('audio' if spoken == 'Hello' else 'approximate')


@pytest.mark.parametrize('review_mode, blocked', [('off', False), ('manual', True)])
def test_live_pins_voice_characteristics_and_filters_rewritten_speech_in_context(client, review_mode, blocked):
    queue = client.app.state.live_queue
    store = client.app.state.store
    source = 'Rower czeka.'
    traits = {'version': 1, 'rules': [{'kind': 'rhotacism', 'language': 'pl', 'strength': 100,
                                      'find': 'rower', 'replacement': 'łoweł'}]}
    store.add('profiles', {'id': 'voice-test', 'reference_id': 'reference', 'checkpoint_id': 'fixture',
                          'speed': 1, 'generation': {'language_id': 'pl'}, 'speech_traits': traits})
    assert client.put('/api/live/queue/settings', json={'review_mode': review_mode, 'paused': True}).status_code == 200
    if blocked:
        store.data['live_settings']['patterns'] = ['łoweł czeka']
    events, rendered = capture(client), []

    async def speak(payload):
        context = resolve_traits(store, payload.profile_id, payload.speech_traits.model_dump(),
                                 payload.generation.model_dump(), [payload.reference_id])
        draft = plan_passage(payload.text, payload.reference_id, context)
        plan, = guard_plans([draft], [payload.text], [payload.reference_id])
        rendered.append((plan.passages[0].text, plan.receipt, payload))
        return {'audio_url': '/api/audio/fixture.wav', 'duration': 1, 'speech_traits': plan.receipt,
                'words': [{'word': plan.passages[0].text.split()[0], 'start': 0, 'end': 1}],
                'word_timing': 'audio'}

    async def no_wait(seconds):
        pass

    queue.speak, queue.sleep = speak, no_wait
    item = tip(client, source, profile_id='voice-test')
    if review_mode == 'manual':
        assert client.post(f"/api/live/queue/{item['id']}/approve").status_code == 200
    store.find('profiles', 'voice-test')['speech_traits'] = {'version': 1, 'rules': []}
    client.post('/api/live/queue/resume')
    client.portal.call(until, lambda: queue.find(item['id'])['status'] == 'delivered')
    actual, receipt, speech = rendered[0]
    assert speech.profile_id == 'voice-test'
    assert speech.speech_traits.model_dump() == traits
    assert actual == (source if blocked else 'Łoweł czeka.')
    assert ('moderation' in receipt['skipped']) is blocked
    donation = next(event['donation'] for event in events if event['type'] == 'donation')
    assert donation['text'] == source and '_voice_speech_traits' not in donation
    audio = next(event for event in events if event['type'] == 'donation_audio')
    assert audio['word_timing'] == ('audio' if blocked else 'approximate')
    assert [word['word'] for word in audio['words']] == (['Rower'] if blocked else [])


def test_queue_shutdown_cancels_preparing_speech_and_joins_its_cleanup(client):
    queue = client.app.state.live_queue
    client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True})
    client.app.state.store.add('profiles', {'id': 'voice-test', 'reference_id': 'reference', 'checkpoint_id': 'fixture', 'speed': 1})
    entered, stopped, release = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def speak(payload):
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            stopped.set()
            await release.wait()
            raise

    queue.speak = speak
    item = tip(client, 'Hello', profile_id='voice-test')
    client.post('/api/live/queue/resume')

    async def scenario():
        await asyncio.wait_for(entered.wait(), timeout=3)
        closing = asyncio.create_task(queue.close())
        try:
            await asyncio.wait_for(stopped.wait(), timeout=3)
            assert not closing.done()
        finally:
            release.set()
        await closing
        assert queue.find(item['id'])['status'] == 'held'
        assert queue.find(item['id'])['reviewed_by'] is None

    client.portal.call(scenario)


@pytest.mark.parametrize("action", ["approve", "reject", "clear"])
def test_review_actions_do_not_change_alerts_when_persistence_fails(client, monkeypatch, action):
    client.put("/api/live/queue/settings", json={"review_mode": "manual", "paused": True})
    item = tip(client)
    original = client.app.state.store.save

    def unavailable():
        raise OSError("Fixture full disk")

    monkeypatch.setattr(client.app.state.store, "save", unavailable)
    path = "/api/live/queue/clear" if action == "clear" else f"/api/live/queue/{item['id']}/{action}"
    response = client.post(path)
    assert response.status_code == 503
    assert "previous state" in response.json()["detail"]
    assert client.app.state.live_queue.find(item["id"])["status"] == "held"
    assert client.app.state.store.data["donations"][0]["status"] == "held"
    monkeypatch.setattr(client.app.state.store, "save", original)
    assert client.post(path).status_code == 200


def test_overflow_contribution_is_recorded_once_but_does_not_expand_pending_queue(client):
    client.put("/api/live/queue/settings", json={"review_mode": "manual", "max_pending": 1})
    client.post("/api/streamer/goals", json={"name": "Goal", "currency": "GBP", "target_amount": 100})
    first = tip(client)
    payload = DonationRequest(user="Nova", amount=30, text="Beyond capacity", currency="GBP")
    rejected = client.portal.call(client.app.state.publish_donation, payload, "streamlabs", "overflow")
    duplicate = client.portal.call(client.app.state.publish_donation, payload, "streamlabs", "overflow")
    assert rejected["status"] == "rejected" and "recorded" in rejected["review_reason"]
    assert duplicate == {"id": rejected["id"], "duplicate": True}
    assert client.get("/api/live/queue").json()["counts"]["held"] == 1
    assert client.get("/api/streamer/goals").json()[0]["current_amount"] == 40


def test_approval_during_classification_cannot_be_overwritten_by_a_late_verdict(client):
    client.post("/api/live/queue/pause")
    entered, finish = asyncio.Event(), asyncio.Event()

    async def classify(*args):
        entered.set()
        await finish.wait()
        return {"available": True, "decision": "block", "reason": "Late classifier verdict"}

    client.app.state.live_queue.classifier = classify
    item = tip(client)
    client.portal.call(entered.wait)
    assert client.post(f"/api/live/queue/{item['id']}/approve").json()["status"] == "queued"
    client.portal.call(finish.set)
    client.portal.call(asyncio.sleep, 0.03)
    assert client.app.state.live_queue.find(item["id"])["status"] == "queued"
    assert client.app.state.live_queue.find(item["id"])["reviewed_by"] == "human"


@pytest.mark.parametrize("review", [
    {"decision": "hold", "available": True, "reason": "A prior review found ambiguous content."},
    {"decision": "block", "available": True, "reason": "A prior review found potential harm."},
    {"decision": "hold", "available": False, "reason": "A prior language check was unavailable."},
    {"decision": "allow", "available": True, "reason": {"malformed": True}},
])
def test_prior_adverse_verdict_is_durable_and_cannot_be_auto_overridden(client, review):
    calls = []
    events = capture(client)

    async def would_allow(*args):
        calls.append(True)
        return {"decision": "allow", "available": True, "reason": "A later independent check allows it."}

    client.app.state.live_queue.classifier = would_allow
    payload = DonationRequest(kind="reply", user="AI companion", text="A reply awaiting human review", amount=0)
    item = client.portal.call(lambda: client.app.state.publish_donation(payload, "assistant", "reply-with-prior-review", review_result=review))
    assert item["status"] == "held"
    client.portal.call(asyncio.sleep, 0.03)
    stored = client.app.state.live_queue.find(item["id"])
    assert stored["status"] == "held"
    assert calls == [] and events == []
    assert client.get("/api/donations").json()[0]["status"] == "held"
    client.post("/api/live/queue/pause")
    approved = client.post(f"/api/live/queue/{item['id']}/approve")
    assert approved.json()["status"] == "queued"
    assert approved.json()["reviewed_by"] == "human"


def test_http_payload_cannot_supply_a_trusted_review_result(client):
    async def hold(*args):
        return {"decision": "hold", "available": True, "reason": "Requires human review."}

    client.app.state.live_queue.classifier = hold
    item = tip(client, review_result={"decision": "allow", "available": True, "reason": "Untrusted request wants to skip review."})
    client.portal.call(until, lambda: client.app.state.live_queue.find(item["id"])["status"] == "held")


def test_verified_exact_receipt_reuses_review_but_keeps_routing_context_private(client):
    client.post("/api/live/queue/pause")
    events, calls = capture(client), []

    async def must_not_recheck(*args):
        calls.append(args)
        return {"available": False, "decision": "hold", "reason": "Unexpected second check"}

    client.app.state.live_queue.classifier = must_not_recheck
    payload = DonationRequest(kind="reply", user="Mio (AI)", text="Hello, chat!", amount=0)
    receipt = {"available": True, "decision": "allow", "reason": "Friendly chat.",
               "content_sha256": review_digest(payload.user, payload.text, payload.kind)}
    context = {"language": "en", "model_id": "smollm2-360m-q8"}
    item = client.portal.call(lambda: client.app.state.publish_donation(payload, "assistant", "reviewed-reply", review_result=receipt, review_context=context))
    assert item["status"] == "queued" and item["reviewed_by"] == "llm"
    assert client.app.state.live_queue.find(item["id"])["_review_context"] == context
    assert "_review_context" not in client.get("/api/donations").json()[0]

    async def instant(_):
        return

    client.app.state.live_queue.sleep = instant
    client.post("/api/live/queue/resume")
    client.portal.call(until, lambda: client.app.state.live_queue.find(item["id"])["status"] == "delivered")
    assert calls == []
    public = next(event["donation"] for event in events if event["type"] == "donation")
    assert public["text"] == payload.text and "_review_context" not in public
    assert "content_sha256" not in public


@pytest.mark.parametrize("changed", ["sender", "scrubbed-text", "missing-receipt"])
def test_changed_or_unbound_review_requires_fresh_language_specific_check(client, changed):
    client.post("/api/live/queue/pause")
    original_user, original_text = "Mio (AI)", "Hello, chat!"
    payload = DonationRequest(kind="reply", user=original_user, text=original_text, amount=0)
    if changed == "sender":
        payload = payload.model_copy(update={"user": "Different sender"})
    elif changed == "scrubbed-text":
        client.put("/api/live/settings", json={"banned_words": ["Hello"], "filter_mode": "scrub"})
    receipt = {"available": True, "decision": "allow", "reason": "Friendly chat."}
    if changed != "missing-receipt":
        receipt["content_sha256"] = review_digest(original_user, original_text, "reply")
    context = {"language": "pl", "model_id": "bielik-1.5b-q4"}
    calls = []

    async def review(store, text, kind, selection):
        calls.append((text, kind, selection))
        return {"available": True, "decision": "hold", "reason": "This changed public content needs review."}

    client.app.state.live_queue.classifier = review
    item = client.portal.call(lambda: client.app.state.publish_donation(payload, "assistant", None, review_result=receipt, review_context=context))
    client.portal.call(until, lambda: client.app.state.live_queue.find(item["id"])["status"] == "held")
    assert len(calls) == 1 and calls[0][1:] == ("reply", context)
    if changed == "sender":
        assert calls[0][0]['sender'] == "Different sender"
    elif changed == "scrubbed-text":
        assert "Hello" not in calls[0][0]['message']


def test_manual_review_never_releases_an_automatically_reviewed_receipt(client):
    client.put("/api/live/queue/settings", json={"review_mode": "manual"})
    events = capture(client)
    payload = DonationRequest(kind="reply", user="Mio (AI)", text="Hello!", amount=0)
    receipt = {"available": True, "decision": "allow", "reason": "Friendly chat.",
               "content_sha256": review_digest(payload.user, payload.text, payload.kind)}
    item = client.portal.call(lambda: client.app.state.publish_donation(payload, "assistant", None, review_result=receipt))
    assert item["status"] == "held" and item["reviewed_by"] is None
    assert events == []


def test_review_off_queues_and_broadcasts_honestly_without_classifier(client):
    assert client.put("/api/live/queue/settings", json={"review_mode": "off", "paused": True}).status_code == 200
    calls, events = [], capture(client)

    async def must_not_review(*args):
        calls.append(args)
        return {"decision": "hold", "available": False, "reason": "Should not run"}

    async def instant(_):
        return

    queue = client.app.state.live_queue
    queue.classifier, queue.sleep = must_not_review, instant
    item = tip(client, "Unreviewed live message")
    assert item["status"] == "queued" and item["reviewed_by"] is None
    assert "not reviewed" in item["review_reason"]
    client.post("/api/live/queue/resume")
    client.portal.call(until, lambda: queue.find(item["id"])["status"] == "delivered")
    public = next(event["donation"] for event in events if event["type"] == "donation")
    assert public["reviewed_by"] is None and calls == []


@pytest.mark.parametrize("decision,available", [("hold", True), ("block", True), ("hold", False)])
def test_prior_adverse_verdict_stays_held_even_with_live_review_off(client, decision, available):
    client.put("/api/live/queue/settings", json={"review_mode": "off", "paused": True})
    payload = DonationRequest(kind="reply", user="Mio (AI)", text="A previously held reply")
    review = {"decision": decision, "available": available, "reason": "The first review needs a human decision."}
    item = client.portal.call(lambda: client.app.state.publish_donation(payload, "assistant", None, review_result=review))
    assert item["status"] == "held" and item["reviewed_by"] is None
    client.put("/api/live/queue/settings", json={"review_mode": "llm", "paused": True})
    client.put("/api/live/queue/settings", json={"review_mode": "off", "paused": True})
    client.portal.call(asyncio.sleep, .02)
    assert client.app.state.live_queue.find(item["id"])["status"] == "held"
    assert client.post(f"/api/live/queue/{item['id']}/approve").json()["reviewed_by"] == "human"


@pytest.mark.parametrize("mode,expected", [("off", "queued"), ("manual", "held"), ("llm", "held")])
def test_private_unreviewed_receipt_uses_independent_live_policy(client, mode, expected):
    client.put("/api/live/queue/settings", json={"review_mode": mode, "paused": True})
    calls = []

    async def review(*args):
        calls.append(args)
        return {"decision": "hold", "available": True, "reason": "Live review needs a human decision."}

    queue = client.app.state.live_queue
    queue.classifier = review
    payload = DonationRequest(kind="reply", user="Mio (AI)", text="A private open-mode reply")
    result = {"decision": "unreviewed", "available": False, "reason": "Private open mode was not reviewed."}
    item = client.portal.call(lambda: client.app.state.publish_donation(payload, "assistant", None, review_result=result))
    client.portal.call(until, lambda: queue.find(item["id"])["status"] == expected)
    assert queue.find(item["id"])["reviewed_by"] is None
    assert len(calls) == (1 if mode == "llm" else 0)


def test_switching_review_off_does_not_erase_an_inflight_adverse_verdict(client):
    client.post("/api/live/queue/pause")
    entered, finish = asyncio.Event(), asyncio.Event()

    async def review(*args):
        entered.set()
        await finish.wait()
        return {"decision": "block", "available": True, "reason": "An already running review found a concern."}

    queue = client.app.state.live_queue
    queue.classifier = review
    item = tip(client)
    client.portal.call(entered.wait)
    client.put("/api/live/queue/settings", json={"review_mode": "off", "paused": True})
    client.portal.call(finish.set)
    client.portal.call(until, lambda: queue.find(item["id"])["status"] == "held")
    assert "already running" in queue.find(item["id"])["review_reason"]


def test_off_policy_persists_without_releasing_existing_held_alerts(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        client.put("/api/live/queue/settings", json={"review_mode": "manual", "paused": True})
        held = tip(client)
        client.put("/api/live/queue/settings", json={"review_mode": "off", "paused": True})
    with TestClient(create_app(tmp_path)) as client:
        assert client.get("/api/live/queue/settings").json()["review_mode"] == "off"
        assert client.app.state.live_queue.find(held["id"])["status"] == "held"
        assert tip(client)["status"] == "queued"


@pytest.mark.parametrize('target,expected', [('fr', 'fr'), ('sv', 'sv'), (None, 'pl')])
def test_pinned_alert_language_conditions_speech_without_editing_saved_voice(client, monkeypatch, target, expected):
    from copy import deepcopy
    from mymio_heart import expressive_speech, speech_expression
    queue = client.app.state.live_queue
    store = client.app.state.store
    client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True})
    profile = {'id': 'polish-speaker', 'reference_id': 'reference', 'checkpoint_id': 'fixture', 'speed': 1,
               'generation': {'language_id': 'pl', 'num_step': 16, 'seed': 42}}
    store.add('profiles', profile)
    before = deepcopy(profile)
    calls = []

    async def planner(workspace, text, language, *args, **kwargs):
        return expressive_speech._plain_plan(text, language, 'off')

    async def speak(payload):
        calls.append(payload)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': 1, 'sample_rate': 24000}

    async def instant(_):
        return

    monkeypatch.setattr(speech_expression, 'plan_text', planner)
    queue.speak, queue.sleep = speak, instant
    item = tip(client, 'Merci pour votre soutien.', profile_id=profile['id'])
    client.portal.call(lambda: queue.transition(item['id'], _analysis_language=target,
        _review_context={'language': target, 'model_id': None}))
    assert client.post(f"/api/live/queue/{item['id']}/approve").status_code == 200
    assert client.post('/api/live/queue/resume').status_code == 200
    client.portal.call(until, lambda: queue.find(item['id'])['status'] == 'delivered')
    assert len(calls) == 1
    assert calls[0].generation.language_id == expected
    assert calls[0].generation.seed == 42 and calls[0].generation.num_step == 16
    assert store.find('profiles', profile['id']) == before


@pytest.mark.parametrize('configured,recorded,expected,caption_timing', [('fr', 'pl', 'fr', 'precise'), ('auto', 'pl', 'pl', 'fast')])
def test_natural_live_uses_the_planned_language_and_recording(client, configured, recorded, expected, caption_timing):
    store, queue = client.app.state.store, client.app.state.live_queue
    primary, alternate = ('ordinary-en', 'ordinary-' + expected)
    store.add('profiles', {'id': 'speaker', 'reference_id': primary, 'language_id': recorded,
        'checkpoint_id': 'fixture', 'speed': .9, 'samples': [
            {'reference_id': primary, 'language_id': 'en', 'emotion': 'neutral', 'speech_type': 'normal'},
            {'reference_id': alternate, 'language_id': expected, 'emotion': 'neutral', 'speech_type': 'normal'}]})
    store.data['speech_expression_settings'] = {'enabled': False, 'donation_language': configured}
    client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True, 'cooldown_seconds': 0, 'caption_timing': caption_timing})
    calls, events = [], capture(client)

    async def speak(payload):
        calls.append(payload)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': 1, 'sample_rate': 24000}

    queue.speak, queue.sleep = speak, lambda seconds: asyncio.sleep(0)
    item = tip(client, 'Bonjour.' if expected == 'fr' else 'Dzień dobry.', profile_id='speaker')
    client.post('/api/live/queue/resume')
    client.portal.call(until, lambda: queue.find(item['id'])['status'] == 'delivered')
    request, = calls
    assert request.reference_id == alternate
    assert request.generation.language_id == expected
    assert request.speed == .9 and request.segments is None
    saved = queue.find(item['id'])
    timing = saved['_audio_timing']
    assert datetime.fromisoformat(saved['_preparation_started_at']) <= datetime.fromisoformat(saved['delivered_at'])
    assert '_preparation_started_at' not in str(events)
    assert timing['audio_seconds'] == 1 and timing['render_group_count'] == 1
    assert timing['preparation_seconds'] >= 0 and timing['render_service_seconds'] >= 0
    assert timing['word_alignment_requested'] is (caption_timing == 'precise') and '_audio_timing' not in str(events)
    operator_items = client.get('/api/live/queue?view=operator').json()['items']
    receipt = next(entry['audio_timing'] for entry in operator_items if entry['id'] == item['id'])
    assert receipt['word_alignment_requested'] is (caption_timing == 'precise')
    plan = next(event['delivery_plan'] for event in events if event['type'] == 'donation_audio')
    assert plan['source'] == 'off' and plan['render_segments'][0]['reference_id'] == alternate


@pytest.mark.parametrize('alert_animation,scene_animation,hide_message,align', [
    ('none',None,False,False), ('typewriter',None,False,True), ('none','words',False,True),
    ('words','none',False,False), ('words',None,True,False), ('none','words',True,False)])
def test_live_aligns_only_for_the_effective_overlay_text_animation(client, alert_animation, scene_animation, hide_message, align):
    from mymio_heart.schemas import LiveAppearance
    store, queue = client.app.state.store, client.app.state.live_queue
    store.add('profiles', {'id':'speaker', 'reference_id':'take', 'checkpoint_id':'fixture', 'speed':1})
    blocks = ['visual', 'supporter'] if hide_message else ['visual', 'supporter', 'message']
    assert client.put('/api/live/appearance', json={'text_animation':alert_animation,'block_order':blocks}).is_success
    client.put('/api/live/queue/settings',json={'review_mode':'off','cooldown_seconds':0,'caption_timing':'precise'})
    scene = LiveAppearance(text_animation=scene_animation,block_order=blocks).model_dump() if scene_animation else None
    queue.scene_policy = lambda: {'paused':False, 'appearance':scene, 'message':None}
    calls = []
    async def speak(request):
        calls.append(request)
        return {'audio_url':'/api/audio/fixture.wav','duration':.1,'sample_rate':24000}
    queue.speak, queue.sleep = speak, lambda seconds: asyncio.sleep(0)
    item = tip(client,'Good evening!',profile_id='speaker')
    client.portal.call(until,lambda:queue.find(item['id'])['status']=='delivered')
    request, = calls
    assert request.align_words is align


def test_live_fixed_duration_preset_delivers_one_complete_passage(client, monkeypatch):
    from mymio_heart import speech_expression
    from mymio_heart.processing_presets import capture_alert
    store, queue = client.app.state.store, client.app.state.live_queue
    store.add('profiles', {'id': 'speaker', 'reference_id': 'ordinary', 'checkpoint_id': 'fixture', 'speed': 1,
        'samples': [{'reference_id': 'excited', 'language_id': 'pl', 'emotion': 'excited', 'speech_type': 'shout'}]})
    client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True, 'cooldown_seconds': 0})
    events, calls = capture(client), []

    async def speak(payload):
        calls.append(payload)
        return {'audio_url': '/api/audio/fixture.wav', 'duration': 4}

    async def planner(workspace, text, language, *args, **kwargs):
        from mymio_heart.expressive_speech import _plain_plan
        return _plain_plan(text, language, 'punctuation', [
            {'text': 'Razem! ', 'emotion': 'excited', 'speech_type': 'shout', 'pace': 'brisk'},
            {'text': 'Do jutra.', 'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal'}])
    monkeypatch.setattr(speech_expression, 'plan_text', planner)
    queue.speak, queue.sleep = speak, lambda seconds: asyncio.sleep(0)
    item = tip(client, 'Razem! Do jutra.', profile_id='speaker')
    policy = capture_alert(store, queue.find(item['id']), force=True)['_processing_settings']
    policy.update(language='pl')
    policy['speech'].update(generation={'duration': 4}, speed=.85)
    client.portal.call(lambda: queue.transition(item['id'], _processing_settings=policy))
    client.post('/api/live/queue/resume')
    client.portal.call(until, lambda: queue.find(item['id'])['status'] == 'delivered')
    request, = calls
    assert request.text == item['text'] and request.generation.duration == 4 and request.segments is None
    assert request.reference_id == 'ordinary' and request.speed == .85
    plan = next(event['delivery_plan'] for event in events if event['type'] == 'donation_audio')
    assert len(plan['render_segments']) == 1 and 'fixed duration' in plan['reason']


def test_live_preset_speed_applies_before_the_style_pace_limit(client, monkeypatch):
    from mymio_heart import speech_expression
    from mymio_heart.expressive_speech import _plain_plan
    from mymio_heart.live_queue import _prepare_speech
    from mymio_heart.processing_presets import alert_store, capture_alert
    store = client.app.state.store
    store.add('profiles', {'id': 'speaker', 'reference_id': 'ordinary', 'checkpoint_id': 'fixture', 'speed': 2})
    item = capture_alert(store, {'kind': 'donation', 'profile_id': 'speaker', 'text': 'Dawajcie!'}, force=True)
    item['_processing_settings']['speech']['speed'] = 1

    async def planner(workspace, text, language, *args, **kwargs):
        return _plain_plan(text, language, 'punctuation', [
            {'text': text, 'emotion': 'excited', 'speech_type': 'shout', 'pace': 'brisk'}])

    monkeypatch.setattr(speech_expression, 'plan_text', planner)
    _, mapped, request = client.portal.call(_prepare_speech, alert_store(store, item), item)
    assert request.speed == mapped['render_segments'][0]['speed'] == 1.12
    assert store.find('profiles', 'speaker')['speed'] == 2


def test_visual_only_delivery_retains_legacy_event_and_logs_success(client):
    queue = client.app.state.live_queue
    queue.sleep = lambda seconds: asyncio.sleep(0)
    client.put('/api/live/queue/settings', json={'review_mode': 'off'})

    with client.websocket_connect('/ws/events') as socket:
        socket.receive_json()
        item = tip(client, 'Visual alert without a selected voice.')
        assert socket.receive_json()['type'] == 'donation'
        outcome = socket.receive_json()
        assert outcome['type'] == 'donation_error' and outcome['id'] == item['id']
        assert 'Visual alert delivered' in outcome['message']
    client.portal.call(until, lambda: queue.find(item['id'])['status'] == 'delivered')
    logs = client.get('/api/observability/events?category=stream').json()['events']
    assert any(row['event'] == 'donation_without_speech' and row['level'] == 'info' for row in logs)
    assert not any(row['event'] == 'donation_error' for row in logs)


@pytest.mark.parametrize('stage', ['planning', 'render'])
def test_preparation_failure_keeps_visual_and_reason_private(client, monkeypatch, stage):
    from mymio_heart import speech_expression
    from mymio_heart.engine import EngineUnavailable
    queue = client.app.state.live_queue
    client.app.state.store.add('profiles', {'id': 'speaker', 'reference_id': 'main', 'checkpoint_id': 'fixture', 'speed': 1})
    client.put('/api/live/queue/settings', json={'review_mode': 'off', 'cooldown_seconds': 0})
    events = capture(client)
    detail = 'Download the selected OmniVoice checkpoint in Settings.'

    async def fail(*args, **kwargs):
        raise EngineUnavailable(detail)

    if stage == 'planning':
        monkeypatch.setattr(speech_expression, 'plan_text', fail)
    queue.speak, queue.sleep = fail, lambda seconds: asyncio.sleep(0)
    item = tip(client, 'Dzień dobry.', profile_id='speaker')
    client.portal.call(until, lambda: queue.find(item['id'])['status'] == 'delivered')
    saved = queue.find(item['id'])
    assert saved['audio_status'] == 'failed' and saved['_audio_error'] == detail
    assert [event['type'] for event in events] == ['donation', 'donation_error']
    assert detail not in str(events) and detail not in client.get('/api/donations').text
    logs = client.get('/api/observability/events?category=stream&level=warning').json()['events']
    assert any(row['event'] == 'donation_error' for row in logs)


def test_silent_queue_wakeups_during_scene_hold_do_not_rewrite_store(client, monkeypatch):
    queue, store = client.app.state.live_queue, client.app.state.store
    store.add('profiles', {'id': 'speaker', 'reference_id': 'main', 'checkpoint_id': 'fixture', 'speed': 1})
    store.data['speech_expression_settings'] = {'enabled': False}
    client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True, 'cooldown_seconds': 0})
    item = tip(client, 'Gotowe.', profile_id='speaker')
    hold, calls, phases = [False], [], []
    queue.scene_policy = lambda: {'paused': hold[0]}
    save = store.save

    def counted_save():
        phases.append(queue.find(item['id']).get('delivery_phase'))
        save()

    monkeypatch.setattr(store, 'save', counted_save)

    async def speak(payload):
        calls.append(payload)
        hold[0] = True
        return {'audio_url': '/api/audio/fixture.wav', 'duration': 1}

    queue.speak, queue.sleep = speak, lambda seconds: asyncio.sleep(0)
    client.post('/api/live/queue/resume')
    client.portal.call(until, lambda: 'waiting_scene' in phases)

    async def wake_monitor():
        for _ in range(4):
            queue.wake()
            await asyncio.sleep(0)

    client.portal.call(wake_monitor)
    hold[0] = False
    client.portal.call(queue.wake)
    client.portal.call(until, lambda: queue.find(item['id'])['status'] == 'delivered')
    assert [phase for phase in phases if phase] == ['preparing', 'waiting_scene', 'displaying', 'finished']
    assert len(calls) == 1 and queue.find(item['id'])['_speech_plan']['source'] == 'off'


def test_paused_obs_source_gets_live_resume_after_persistence(client, monkeypatch):
    store = client.app.state.store
    captured = capture(client)
    with client.websocket_connect('/ws/events') as socket:
        assert socket.receive_json()['type'] == 'connected'
        assert client.post('/api/live/queue/pause').status_code == 200
        assert socket.receive_json() == {'type': 'queue_status', 'paused': True}
        assert client.post('/api/live/queue/pause').status_code == 200
        with monkeypatch.context() as context:
            def disk_full():
                raise OSError('No space available')
            context.setattr(store, 'save', disk_full)
            assert client.post('/api/live/queue/resume').status_code == 503
        assert Store(store.root).data['live_queue_settings']['paused']
        assert client.post('/api/live/queue/resume').status_code == 200
        assert socket.receive_json() == {'type': 'queue_status', 'paused': False}
    assert captured == [{'type': 'queue_status', 'paused': True}, {'type': 'queue_status', 'paused': False}]
