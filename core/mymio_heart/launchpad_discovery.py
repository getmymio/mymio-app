"""Advertise the optional Launchpad listener on its selected network adapter."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import logging
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from zeroconf.asyncio import AsyncZeroconf


HOSTNAME = 'mymio.local'
SERVICE_TYPE = '_mymio-pad._tcp.local.'
logger = logging.getLogger(__name__)


class AdvertiseError(Exception):
    """The numeric address remains usable when discovery is unavailable."""


@dataclass
class LaunchpadAdvertisement:
    multicast: AsyncZeroconf

    async def close(self) -> None:
        # Closing AsyncZeroconf sends goodbye records before releasing its sockets.
        try:
            await self.multicast.async_close()
        except Exception:
            logger.warning('Could not close Launchpad network discovery cleanly.', exc_info=True)


async def announce_launchpad(address: str, port: int, scheme: str) -> LaunchpadAdvertisement:
    try:
        from zeroconf import AddressResolver, IPVersion, NonUniqueNameException, ServiceInfo
        from zeroconf.asyncio import AsyncZeroconf
    except ImportError:
        raise AdvertiseError('Local name discovery is unavailable in this installation. Use the IP address below.') from None

    advertisement = None
    try:
        async with asyncio.timeout(4):
            advertisement = LaunchpadAdvertisement(AsyncZeroconf(interfaces=[address], ip_version=IPVersion.V4Only))
            multicast = advertisement.multicast
            target = HOSTNAME + '.'
            resolver = AddressResolver(target)
            found = await resolver.async_request(multicast.zeroconf, timeout=850)
            if found and set(resolver.parsed_addresses()) - {address}:
                raise AdvertiseError('Another device uses mymio.local on this network. Use the IP address below.')
            info = ServiceInfo(
                SERVICE_TYPE, 'Mymio Launchpad.' + SERVICE_TYPE,
                port=port, parsed_addresses=[address], server=target,
                properties={'path': '/launchpad', 'scheme': scheme},
            )
            announcement = await multicast.async_register_service(info, allow_name_change=False)
            await announcement
        return advertisement
    except BaseException as error:
        if advertisement is not None:
            await advertisement.close()
        if isinstance(error, NonUniqueNameException):
            raise AdvertiseError('Another Mymio Launchpad is sharing on this network. Use the IP address below.') from None
        if isinstance(error, (AdvertiseError, asyncio.CancelledError)):
            raise
        if not isinstance(error, Exception):
            raise
        logger.info('Launchpad local name discovery could not start: %s', type(error).__name__)
        raise AdvertiseError('Mymio could not announce a local name on this network. Use the IP address below.') from None
