"""Replay-buffer commands sharing Mymio's authenticated local OBS v5 connection."""
import asyncio
from contextlib import asynccontextmanager

from fastapi import HTTPException

from .obs import OBSRequestRejected


ENABLE_REPLAY = "In OBS, open Settings → Output → Replay Buffer, enable it and apply the settings. Then check the connection again."
CONNECT_OBS = "Open OBS and connect it in Mymio's Streamer connections."
START_REPLAY = "Start the replay buffer before the moment you want to capture."


class OBSReplay:
    saved_timeout = 15

    def __init__(self, connection):
        self.connection = connection
        self.lock = asyncio.Lock()
        self.waiter = None

    def disconnected(self):
        if self.waiter is not None and not self.waiter.done():
            self.waiter.set_result(None)

    def saved_event(self, path):
        if self.waiter is not None and not self.waiter.done() and isinstance(path, str) and path:
            self.waiter.set_result(path)

    @asynccontextmanager
    async def action(self):
        if self.lock.locked():
            raise HTTPException(409, "Studio is already handling an OBS replay. Wait for it to finish.")
        # The socket is held by identity across reads, commands and events. A reconnect
        # or scene-collection change cannot silently complete a save in another session.
        async with self.lock:
            if self.connection.status != "connected" or self.connection.socket is None:
                raise HTTPException(409, CONNECT_OBS)
            yield self.connection._connected_socket()

    async def status(self, socket=None):
        if self.connection.status != "connected" or self.connection.socket is None:
            return {"connected": False, "active": None, "message": CONNECT_OBS}
        try:
            data = await self.connection._request(socket or self.connection.socket, "GetReplayBufferStatus", {}, ENABLE_REPLAY)
        except OBSRequestRejected:
            return {"connected": True, "active": None, "message": ENABLE_REPLAY}
        active = data.get("outputActive")
        if not isinstance(active, bool):
            raise HTTPException(502, "OBS returned an incomplete replay status. Reconnect OBS and check again.")
        return {"connected": True, "active": active,
                "message": "Replay buffer is running. Capture a moment after it happens." if active else START_REPLAY}

    async def start(self, socket):
        status = await self.status(socket)
        if status["active"] is None:
            raise HTTPException(409, status["message"])
        if status["active"]:
            return status
        try:
            await self.connection._request(socket, "StartReplayBuffer", {}, ENABLE_REPLAY)
        except OBSRequestRejected:
            status = await self.status(socket)
            if status["active"]:
                return status
            raise
        # OBS acknowledges the request before its encoder has actually started.
        for delay in (0, .2, .4, .8, 1.2):
            await asyncio.sleep(delay)
            status = await self.status(socket)
            if status["active"]:
                return status
        raise HTTPException(409, "OBS has not confirmed that the replay buffer started. Check its output settings and refresh the status.")

    async def last_path(self, socket):
        data = await self.connection._request(socket, "GetLastReplayBufferReplay", {},
            "Start the replay buffer in OBS, or open your saved replay file in the video editor.")
        path = data.get("savedReplayPath")
        if isinstance(path, str):
            return path
        raise HTTPException(502, "OBS did not return a replay filename. Import the saved file from the OBS recording folder.")

    async def save(self, socket, on_accepted=None):
        status = await self.status(socket)
        if not status["active"]:
            raise HTTPException(409, status["message"])
        previous = await self.last_path(socket)
        # Events may precede the SaveReplayBuffer response. Install the waiter before
        # sending. A successful request alone never identifies the resulting file.
        self.waiter = asyncio.get_running_loop().create_future()
        try:
            await self.connection._request(socket, "SaveReplayBuffer", {},
                "OBS could not save a replay. Check that the buffer is running and has footage.")
            if on_accepted:
                on_accepted()
            try:
                path = await asyncio.wait_for(self.waiter, self.saved_timeout)
            except TimeoutError:
                # A missed event can be recovered only if OBS now identifies a new save.
                path = await self.last_path(socket)
                if not path or path == previous:
                    raise HTTPException(504, "OBS has not confirmed a new replay. Check its recording folder, or import the last saved replay when it appears.") from None
            if not path:
                raise HTTPException(503, "OBS disconnected during the save. Reconnect and import the last saved replay.")
            return path
        finally:
            if not self.waiter.done():
                self.waiter.cancel()
            self.waiter = None

    async def recording_directory(self, socket):
        data = await self.connection._request(socket, "GetRecordDirectory", {},
            "Studio could not read the OBS recording folder. Use Import recording to open the saved replay.")
        return data.get("recordDirectory")
