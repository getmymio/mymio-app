import asyncio
import base64
import hashlib
import hmac
import json
from urllib.parse import urlencode

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from mymio_heart.app import create_app
from mymio_heart.integrations import IntegrationManager, normalized_tip
from mymio_heart.storage import Store


@pytest.mark.parametrize('provider', ['kofi', 'buymeacoffee', 'fourthwall', 'streampay', 'tipped'])
def test_webhook_receiver_delivers_once_to_live_moderation(tmp_path, provider):
    secret = 'ab' * 24 if provider == 'tipped' else 'local-webhook-fixture'
    currency = 'PLN' if provider in ('streampay', 'tipped') else 'EUR'
    owner = {'X-Mymio-Launchpad': '1'}
    with TestClient(create_app(tmp_path), client=('127.0.0.1', 7000)) as client:
        client.app.state.donation_webhooks.port = 0
        client.put('/api/live/queue/settings', json={'review_mode': 'manual', 'paused': True}).raise_for_status()
        client.post('/api/streamer/goals', json={'name': 'Goal', 'currency': currency, 'target_amount': 50}).raise_for_status()
        path = f'/api/donation-webhooks/{provider}'
        reply = client.put(path, headers=owner, json={'secret': secret}).raise_for_status().json()
        endpoint = f"http://127.0.0.1:{reply['port']}/webhooks/{provider}"
        if provider == 'tipped':
            endpoint += f'/{secret}'

        def send(identifier, test):
            headers = {'Content-Type': 'application/json'}
            if provider == 'kofi':
                event = {'verification_token': secret, 'type': 'Donation', 'from_name': 'Nova',
                         'message_id': identifier, 'amount': '6.25', 'currency': 'EUR',
                         'is_public': False, 'message': 'Private message'}
                body = urlencode({'data': json.dumps(event)}).encode()
                headers = {'Content-Type': 'application/x-www-form-urlencoded'}
            elif provider == 'buymeacoffee':
                event = {'type': 'donation.created', 'live_mode': not test,
                         'data': {'id': identifier, 'supporter_name': 'Nova', 'amount': 6.25,
                                  'currency': 'EUR', 'note_hidden': True, 'support_note': 'Private message'}}
                body = json.dumps(event).encode()
                headers['x-signature-sha256'] = hmac.digest(secret.encode(), body, 'sha256').hex()
            elif provider == 'fourthwall':
                event = {'id': identifier, 'type': 'DONATION', 'testMode': test,
                         'data': {'username': 'Nova', 'amounts': {'total': {'value': 6.25, 'currency': 'EUR'}}}}
                body = json.dumps(event).encode()
                headers['x-fourthwall-hmac-sha256'] = base64.b64encode(hmac.digest(secret.encode(), body, 'sha256')).decode()
            elif provider == 'streampay':
                paid_at = '2026-01-13T15:31:17+01:00'
                payment_id = '019bb7c4-99b8-7064-a44c-e8159b115dd' + ('f' if test else 'a')
                event = {
                    'event': 'message:new', 'attempt': 1, 'webhook_id': '019bb798-1bea-712b-88e5-2c07af30b3c6',
                    'message_id': '01KEVW9EA3HNM1PX7WH3CWZAMT',
                    'data': {
                        'id': payment_id, 'nickname': 'Nova', 'price': '6.25', 'price_after_commission': '5.25',
                        'original_message': 'Private message', 'filtered_message': 'Dzięki za stream!',
                        'payment_method': {'id': 'BLIK', 'name': 'BLIK'}, 'goal': {'id': None, 'name': None},
                        'paid_at': paid_at, 'created_at': paid_at,
                    },
                }
                signed = '|'.join((
                    'message:new', '1', event['webhook_id'], event['message_id'], payment_id, 'Nova',
                    '6.25', '5.25', 'Private message', 'Dzięki za stream!', 'BLIK', 'BLIK', '', '', paid_at,
                    paid_at, secret,
                ))
                event['signature'] = hashlib.sha256(signed.encode()).hexdigest()
                body = json.dumps(event, ensure_ascii=False).encode()
            else:
                event = {'settled_at': '2025-12-30T21:56:10.000Z', 'order_id': identifier,
                         'amount': 625, 'currency': 'PLN', 'payer_name': 'Nova', 'message': 'Dzięki za stream!'}
                body = json.dumps(event, ensure_ascii=False).encode()
            assert httpx.post(endpoint, headers=headers, content=body, trust_env=False).status_code == 200

        send('test-event', True)
        assert client.get('/api/donations').json() == []
        assert client.get('/api/streamer/goals').json()[0]['current_amount'] == 0
        states = client.get('/api/donation-webhooks', headers=owner).json()['providers']
        assert next(row for row in states if row['id'] == provider)['last_test_at']
        if provider in ('kofi', 'streampay', 'tipped'):
            client.put(f'{path}/mode', headers=owner, json={'test_mode': False}).raise_for_status()
            send('test-event', True)
        send('payment-1', False)
        send('payment-1', False)
        manager = client.app.state.integrations
        client.portal.call(lambda: asyncio.wait_for(manager.pending.join(), 2))
        entry, = client.get('/api/live/queue').json()['items']
        assert (entry['source'], entry['status'], entry['currency'], entry['is_test']) == (provider, 'held', currency, False)
        assert 'Private message' not in entry['text']
        if currency == 'PLN':
            assert entry['text'] == 'Dzięki za stream!'
        assert client.get('/api/streamer/goals').json()[0]['current_amount'] == 6.25


def test_acknowledged_tip_recovers_from_disk_into_live_review(tmp_path):
    tip = normalized_tip('Nova', '6.25', 'Thanks for the stream!', 'PLN')

    async def receive_before_shutdown():
        manager = IntegrationManager(Store(tmp_path), None)
        manager.start = lambda: None
        assert await manager.accept_webhook('kofi', 'receipt-1', tip) == 'accepted'
        assert await manager.accept_webhook('kofi', 'receipt-1', tip) == 'duplicate'
        # Simulate stopping before the dispatcher removed the inbox item.
        await manager.close()

    asyncio.run(receive_before_shutdown())
    with TestClient(create_app(tmp_path)) as client:
        manager = client.app.state.integrations
        client.portal.call(lambda: asyncio.wait_for(manager.pending.join(), 2))
        donation, = client.get('/api/donations').json()
        assert (donation['source'], donation['provider_event_id']) == ('kofi', 'receipt-1')
        assert (donation['amount'], donation['currency'], donation['is_test']) == (6.25, 'PLN', False)
        assert client.portal.call(manager.accept_webhook, 'kofi', 'receipt-1', tip) == 'duplicate'
        assert manager.store.data['integration_webhook_inbox'] == []


def test_failed_inbox_write_allows_provider_retry(tmp_path, monkeypatch):
    async def run():
        manager = IntegrationManager(Store(tmp_path), None)
        save = manager.store.save
        manager.start = lambda: None
        tip = normalized_tip('Nova', '5', 'Thank you!', 'EUR')

        def unavailable():
            raise OSError('Storage unavailable')

        monkeypatch.setattr(manager.store, 'save', unavailable)
        with pytest.raises(HTTPException) as failure:
            await manager.accept_webhook('fourthwall', 'retry-id', tip)
        assert failure.value.status_code == 503
        assert manager.pending.empty()
        assert 'integration_webhook_inbox' not in manager.store.data

        monkeypatch.setattr(manager.store, 'save', save)
        assert await manager.accept_webhook('fourthwall', 'retry-id', tip) == 'accepted'
        await manager.close()

    asyncio.run(run())


def test_acknowledged_tip_retries_failed_live_queue_write(tmp_path, monkeypatch):
    owner = {'X-Mymio-Launchpad': '1'}
    secret = 'local-webhook-fixture'
    event = {'verification_token': secret, 'type': 'Donation', 'from_name': 'Nova',
             'message_id': 'receipt-retry', 'amount': '6.25', 'currency': 'EUR',
             'is_public': True, 'message': 'Thanks for the stream!'}

    with TestClient(create_app(tmp_path), client=('127.0.0.1', 7000)) as client:
        client.app.state.donation_webhooks.port = 0
        client.put('/api/live/queue/settings', json={'review_mode': 'off', 'paused': True}).raise_for_status()
        client.post('/api/streamer/goals', json={'name': 'Goal', 'currency': 'EUR', 'target_amount': 50}).raise_for_status()
        path = '/api/donation-webhooks/kofi'
        reply = client.put(path, headers=owner, json={'secret': secret}).raise_for_status().json()
        client.put(f'{path}/mode', headers=owner, json={'test_mode': False}).raise_for_status()

        manager = client.app.state.integrations
        save = manager.store.save
        failed_write = False

        def fail_first_live_queue_write():
            nonlocal failed_write
            if not failed_write and 'kofi:receipt-retry' in manager.store.data.get('streamer_tip_ledger', {}):
                failed_write = True
                raise OSError('Simulated transient workspace storage problem')
            save()

        monkeypatch.setattr(manager.store, 'save', fail_first_live_queue_write)
        with httpx.Client(base_url=f"http://127.0.0.1:{reply['port']}", trust_env=False) as provider:
            body = {'data': json.dumps(event)}
            provider.post('/webhooks/kofi', data=body).raise_for_status()
            client.portal.call(lambda: asyncio.wait_for(manager.pending.join(), 3))
            assert failed_write
            accepted, = client.get('/api/live/queue').json()['items']
            assert accepted['status'] == 'held'
            assert accepted['source'] == 'kofi'

            provider.post('/webhooks/kofi', data=body).raise_for_status()
            client.portal.call(lambda: asyncio.wait_for(manager.pending.join(), 3))
            donation, = client.get('/api/donations').json()
            assert donation['id'] == accepted['id']
            assert client.get('/api/streamer/goals').json()[0]['current_amount'] == 6.25
            assert manager.store.data.get('integration_pending') is None
