import asyncio

import pytest
import zeroconf
from zeroconf import asyncio as zeroconf_async

from mymio_heart.launchpad_discovery import AdvertiseError, HOSTNAME, SERVICE_TYPE, announce_launchpad


class Multicast:
    def __init__(self, interfaces, **options):
        self.interfaces = interfaces
        self.zeroconf = self
        self.closed = False
        self.announced = None

    async def async_register_service(self, info, *, allow_name_change):
        assert not allow_name_change

        async def announce():
            self.announced = info

        return asyncio.create_task(announce())

    async def async_close(self):
        self.closed = True


def use_fake_network(monkeypatch, found):
    listeners = []

    def open_socket(**options):
        listener = Multicast(**options)
        listeners.append(listener)
        return listener

    class Resolver:
        def __init__(self, name):
            assert name == HOSTNAME + '.'

        async def async_request(self, multicast, timeout):
            return bool(found)

        def parsed_addresses(self):
            return found

    monkeypatch.setattr(zeroconf_async, 'AsyncZeroconf', open_socket)
    monkeypatch.setattr(zeroconf, 'AddressResolver', Resolver)
    return listeners


def test_uses_selected_adapter_and_actual_port(monkeypatch):
    listeners = use_fake_network(monkeypatch, ['192.168.10.8'])

    async def run():
        advertisement = await announce_launchpad('192.168.10.8', 8766, 'https')
        listener, = listeners
        assert listener.interfaces == ['192.168.10.8']
        assert listener.announced.server == HOSTNAME + '.'
        assert listener.announced.type == SERVICE_TYPE
        assert listener.announced.port == 8766
        assert listener.announced.parsed_addresses() == ['192.168.10.8']
        assert listener.announced.properties == {b'path': b'/launchpad', b'scheme': b'https'}
        await advertisement.close()
        assert listener.closed

    asyncio.run(run())


def test_existing_hostname_is_respected(monkeypatch):
    listeners = use_fake_network(monkeypatch, ['192.168.10.9', 'fe80::aaa'])
    with pytest.raises(AdvertiseError, match='Another device uses mymio.local'):
        asyncio.run(announce_launchpad('192.168.10.8', 80, 'http'))
    listener, = listeners
    assert listener.closed and listener.announced is None
