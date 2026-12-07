"""Verify the dedicated receiver using fake provider events on a free local port."""
from __future__ import annotations

import asyncio
import hmac
import json
import socket
from contextlib import asynccontextmanager
from urllib.parse import urlencode

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from mymio_heart.donation_webhook_service import (
    MAX_WEBHOOK_BYTES, DonationWebhookService, public_origin, router,
)


BASE = 'http://127.0.0.1:8765'
SETUP = '/api/donation-webhooks'
HEADERS = {'X-Mymio-Launchpad': '1', 'Origin': BASE}
SECRET = 'verified-test-secret'


class Integrations:
    def __init__(self):
        self.accepted = {}
        self.retry = False

    async def accept_webhook(self, provider, identifier, tip):
        if self.retry:
            self.retry = False
            raise HTTPException(503, 'The workspace is busy. Please try again.')
        key = (provider, identifier)
        if key in self.accepted:
            return 'duplicate'
        self.accepted[key] = tip
        return 'accepted'


def setup_client(manager, caller=('127.0.0.1', 50000)):
    @asynccontextmanager
    async def lifespan(_app):
        yield
        await manager.close()

    app = FastAPI(lifespan=lifespan)
    app.state.allowed_origins = {BASE}
    app.state.launchpad_connection = None
    app.state.donation_webhooks = manager
    app.include_router(router)
    return TestClient(app, base_url=BASE, client=caller)


def session(data: dict, provider='kofi'):
    return next(row for row in data['providers'] if row['id'] == provider)


def kofi_message(identifier, secret=SECRET):
    tip = {
        'message_id': identifier, 'verification_token': secret, 'type': 'Donation',
        'from_name': 'Anna', 'message': 'Cześć!', 'amount': '3.25', 'currency': 'PLN',
        'is_public': True, 'email': 'private@example.test',
    }
    return {'data': json.dumps(tip)}


def test_isolated_listener_can_enable_test_mode_and_receive_real_donations():
    integrations = Integrations()
    manager = DonationWebhookService(integrations, port=0)
    with setup_client(manager) as client:
        assert client.get(SETUP, headers=HEADERS).json()['listener'] == 'stopped'
        response = client.put(SETUP + '/kofi', headers=HEADERS, json={
            'secret': SECRET, 'public_base_url': 'https://example.test/',
        })
        data = response.json()
        assert response.headers['cache-control'] == 'no-store'
        assert data['listener'] == 'listening'
        assert data['port'] > 0
        assert session(data)['public_url'] == 'https://example.test/webhooks/kofi'
        assert session(data)['test_mode'] is True
        assert SECRET not in response.text
        with httpx.Client(base_url=f'http://127.0.0.1:{data["port"]}', trust_env=False) as receiver:
            assert receiver.get(SETUP).status_code == 404
            assert receiver.get('/openapi.json').status_code == 404
            assert receiver.get('/live/streamer/').status_code == 404
            invalid = receiver.post('/webhooks/kofi', data=kofi_message('bad-auth', 'bad-secret'))
            assert invalid.status_code == 401
            assert 'bad-secret' not in invalid.text
            assert receiver.post('/webhooks/kofi', content=b'x' * (MAX_WEBHOOK_BYTES + 1)).status_code == 413
            assert receiver.post('/webhooks/kofi', data=kofi_message('test-delivery')).status_code == 200
            assert not integrations.accepted
            data = client.get(SETUP, headers=HEADERS).json()
            assert session(data)['last_test_at'] and not session(data)['last_event_at']
            response = client.put(SETUP + '/kofi/mode', headers=HEADERS, json={'test_mode': False})
            assert session(response.json())['test_mode'] is False
            assert receiver.post('/webhooks/kofi', data=kofi_message('test-delivery')).status_code == 200
            assert not integrations.accepted
            integrations.retry = True
            assert receiver.post('/webhooks/kofi', data=kofi_message('payment-1')).status_code == 503
            assert receiver.post('/webhooks/kofi', data=kofi_message('payment-1')).status_code == 200
            assert receiver.post('/webhooks/kofi', data=kofi_message('payment-1')).status_code == 200
            assert list(integrations.accepted) == [('kofi', 'payment-1')]
            tip = integrations.accepted[('kofi', 'payment-1')]
            assert tip['user'] == 'Anna' and tip['amount'] == 3.25
            assert tip['text'] == 'Cześć!' and tip['currency'] == 'PLN'
            assert 'email' not in tip and 'verification_token' not in tip
            assert session(client.get(SETUP, headers=HEADERS).json())['last_event_at']
        assert client.delete(SETUP + '/kofi', headers=HEADERS).json()['listener'] == 'stopped'
    assert not manager._providers and manager._socket is None


def test_tipped_requires_the_private_path_and_supports_rotation():
    integrations = Integrations()
    manager = DonationWebhookService(integrations, port=0)
    key = 'ab' * 24
    changed_key = 'cd' * 24
    path = '/webhooks/tipped'
    relay = 'https://tips.example.test'
    event = {
        'settled_at': '2025-12-30T21:56:10.000Z', 'order_id': 'settlement-1', 'amount': 625,
        'currency': 'PLN', 'payer_name': 'Anna', 'message': 'Dzięki!',
    }
    with setup_client(manager) as client:
        settings_url = SETUP + '/tipped'
        data = client.put(settings_url, headers=HEADERS, json={'secret': 'weak credential'}).json()
        assert 'private Tipped webhook key' in data['detail']
        data = client.put(settings_url, headers=HEADERS, json={'secret': key, 'public_base_url': relay}).raise_for_status().json()
        assert session(data, 'tipped')['public_url'] == f'{relay}{path}/{key}'
        assert client.get(SETUP).status_code == 403
        client.put(settings_url + '/mode', headers=HEADERS, json={'test_mode': False}).raise_for_status()
        with httpx.Client(base_url=f'http://127.0.0.1:{data["port"]}', trust_env=False) as receiver:
            assert receiver.post(path, json=event).status_code == 404
            assert receiver.post(path, params={'key': key}, json=event).status_code == 404
            assert receiver.post(f'{path}/short', json=event).status_code == 404
            assert receiver.post(f'{path}/{changed_key}', json=event).status_code == 401
            for invalid in ({'amount': True}, {'amount': 6.25}, {'amount': -1}, {'currency': 'EUR'}, {'settled_at': ''}):
                assert receiver.post(f'{path}/{key}', json={**event, **invalid}).status_code == 400
            assert not integrations.accepted
            assert receiver.post(f'{path}/{key}', json=event).status_code == 200
            assert integrations.accepted['tipped', 'settlement-1']['amount'] == 6.25
            data = client.put(settings_url, headers=HEADERS, json={
                'secret': changed_key, 'public_base_url': relay,
            }).raise_for_status().json()
            assert session(data, 'tipped')['test_mode'] is True
            assert receiver.post(f'{path}/{key}', json=event).status_code == 401
            assert receiver.post(f'{path}/{changed_key}', json={**event, 'order_id': 'settlement-2'}).status_code == 200
            assert list(integrations.accepted) == [('tipped', 'settlement-1')]


def test_signed_test_event_stays_private_in_live_mode():
    integrations = Integrations()
    manager = DonationWebhookService(integrations, port=0)
    with setup_client(manager) as client:
        data = client.put(SETUP + '/buymeacoffee', headers=HEADERS, json={'secret': SECRET}).json()
        assert session(data, 'buymeacoffee')['test_mode'] is False
        with httpx.Client(base_url=f'http://127.0.0.1:{data["port"]}', trust_env=False) as receiver:
            payload = {
                'event_id': 501, 'type': 'donation.created', 'live_mode': False,
                'data': {'id': 9, 'amount': '2.50', 'currency': 'EUR', 'supporter_name': 'Chris',
                         'support_note': 'Hello', 'note_hidden': False},
            }

            def deliver():
                body = json.dumps(payload).encode()
                signature = hmac.digest(SECRET.encode(), body, 'sha256').hex()
                return receiver.post('/webhooks/buymeacoffee', content=body, headers={
                    'content-type': 'application/json', 'x-signature-sha256': signature,
                })

            assert deliver().status_code == 200
            assert not integrations.accepted
            data = client.get(SETUP, headers=HEADERS).json()
            assert session(data, 'buymeacoffee')['last_test_at']
            payload['live_mode'] = True
            assert deliver().status_code == 200
            assert ('buymeacoffee', '9') in integrations.accepted
            assert receiver.post('/webhooks/fourthwall', json={}).status_code == 404


@pytest.mark.parametrize('address', [
    'http://donations.example.test', 'https://localhost', 'https://[::1]', 'https://127.0.0.1',
    'https://192.168.1.2', 'https://a.local', 'https://100.64.0.2', 'https://a.example/path',
    'https://example.test/?token=secret', 'https://x:y@example.test', 'https://example.test#',
    'https://the_host.example', 'https://example.test:0',
])
def test_public_origin_rejects_non_public_or_non_origin_addresses(address):
    with pytest.raises(HTTPException) as error:
        public_origin(address)
    assert error.value.status_code == 400
    assert address not in error.value.detail


def test_desktop_settings_require_local_caller_header_and_origin_and_redact_invalid_json():
    manager = DonationWebhookService(Integrations(), port=0)
    with setup_client(manager) as client:
        assert client.get(SETUP).status_code == 403
        assert client.get(SETUP, headers={**HEADERS, 'Origin': 'https://other.example'}).status_code == 403
        response = client.put(SETUP + '/kofi', headers={**HEADERS, 'Content-Type': 'application/json'},
                              content='{"secret":"' + SECRET)
        assert response.status_code == 400
        assert SECRET not in response.text
        assert client.put(SETUP + '/kofi/mode', headers=HEADERS, json={'test_mode': False}).status_code == 409
        assert client.put(SETUP + '/unknown', headers=HEADERS, json={'secret': SECRET}).status_code == 404
    with setup_client(DonationWebhookService(Integrations(), port=0), caller=('192.168.1.7', 50000)) as client:
        assert client.get(SETUP, headers=HEADERS).status_code == 403


def test_busy_port_can_be_retried():
    async def run():
        blocked = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        blocked.bind(('127.0.0.1', 0))
        blocked.listen(1)
        service = DonationWebhookService(Integrations(), port=blocked.getsockname()[1])
        try:
            with pytest.raises(HTTPException) as failure:
                await service.configure('kofi', SECRET, None)
            assert failure.value.status_code == 503
            assert service.status()['listener'] == 'error'
            assert not session(service.status())['enabled']
            blocked.close()
            assert (await service.configure('kofi', SECRET, None))['listener'] == 'listening'
        finally:
            blocked.close()
            await service.close()

    asyncio.run(run())
