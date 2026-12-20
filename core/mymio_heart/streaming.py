"""Bounded worker-to-ASGI bridge for locally generated PCM packets."""
import asyncio
import threading
from concurrent.futures import CancelledError as FutureCancelledError

from .engine import EngineUnavailable


async def send_native_stream(websocket, engine, payload: dict, cancelled: threading.Event, queue_size: int = 16):
    """Keep the native worker owned until it exits, including after disconnect.

    The scheduler keeps device and training work excluded until this bridge
    joins its worker. A private Fish render can still yield its speech turn
    between passages. Disconnect closes the generator and its partial WAV.
    """
    loop = asyncio.get_running_loop()
    packets: asyncio.Queue = asyncio.Queue(maxsize=queue_size)
    end = object()
    closed = threading.Event()

    def emit(packet) -> bool:
        terminal = packet is end
        if closed.is_set() or (cancelled.is_set() and not terminal):
            return False
        future = asyncio.run_coroutine_threadsafe(packets.put(packet), loop)
        while not closed.is_set() and (terminal or not cancelled.is_set()):
            try:
                future.result(timeout=0.1)
                return True
            except TimeoutError:
                continue
            except FutureCancelledError:
                return False
        future.cancel()
        return False

    def produce():
        iterator = None
        try:
            iterator = engine.stream_synthesize(**payload, cancelled=cancelled)
            for packet in iterator:
                if not emit(packet):
                    break
        except EngineUnavailable as error:
            emit({"type": "error", "message": str(error)})
        except Exception:
            emit({"type": "error", "message": "Speech streaming failed. Check your reference recording, model compatibility, and available memory."})
        finally:
            try:
                if iterator is not None and hasattr(iterator, "close"):
                    iterator.close()
            except Exception:
                emit({"type": "error", "message": "Speech streaming stopped while cleaning up the audio buffer."})
            finally:
                emit(end)

    worker = asyncio.create_task(asyncio.to_thread(produce))
    failed = False
    try:
        while True:
            packet = await packets.get()
            if packet is end:
                break
            if isinstance(packet, bytes):
                await websocket.send_bytes(packet)
            else:
                if isinstance(packet, dict) and packet.get('type') == 'error':
                    failed = True
                await websocket.send_json(packet)
    finally:
        closed.set()
        cancelled.set()
        # Shielding stops task cancellation from abandoning the still-running
        # native thread and releasing the engine scheduling lock prematurely.
        await asyncio.shield(worker)
    return not failed
