"""Workspace processing choice, independent of installed GPU packages or drivers."""
import asyncio
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict

from .engine import runtime_capabilities

Device = Literal["cpu", "cuda", "rocm", "xpu", "mps"]
DevicePreference = Literal["auto", "cpu", "cuda", "rocm", "xpu", "mps"]
router = APIRouter(prefix="/api/settings/processing", tags=["Processing settings"])


class ProcessingPreference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    requested_device: DevicePreference = "auto"


class ProcessingStatus(ProcessingPreference):
    cuda_enabled: bool
    effective_device: Device | None
    device: str
    engine_available: bool
    training_available: bool
    cuda_available: bool
    rocm_available: bool
    xpu_available: bool
    mps_available: bool
    fish_drama3_available: bool = False
    fish_drama3_backend: Literal['cpu', 'vulkan'] | None = None
    busy: bool
    message: str | None = None
    training_reason: str | None = None


def busy(application) -> bool:
    from .chat import _lock
    from .chat_runtime import runtime_status
    return bool(application.state.processing_change or application.state.engine_access.locked()
                or _lock(application.state.store).locked() or runtime_status(application.state.store)['busy']
                or any(job["kind"] == "training" and job["status"] in ("queued", "running") for job in application.state.store.data["jobs"]))


async def current_status(application, *, refresh_hardware: bool = False) -> ProcessingStatus:
    from .fish_assets import status as fish_status

    requested = application.state.store.processing_device
    options = {"refresh": True} if refresh_hardware else {}
    capabilities = await asyncio.to_thread(runtime_capabilities, requested, **options)
    fish = await asyncio.to_thread(fish_status, application.state.store)
    ready = capabilities["engine_available"]
    device = capabilities["device"]
    fallback = application.state.engine.pytorch_fallback(device) if ready else None
    effective = "cpu" if fallback else device
    return ProcessingStatus(
        requested_device=requested, cuda_enabled=ready and effective == "cuda",
        effective_device=effective if ready else None,
        device=effective, engine_available=ready,
        training_available=capabilities["training_available"],
        cuda_available=capabilities["cuda_available"], rocm_available=capabilities.get("rocm_available", False),
        xpu_available=capabilities.get("xpu_available", False), mps_available=capabilities["mps_available"],
        fish_drama3_available=fish['available'], fish_drama3_backend=fish['backend'],
        busy=busy(application), message=fallback or capabilities.get("message"), training_reason=capabilities.get("training_message"))


@router.get("", response_model=ProcessingStatus)
async def get_processing(request: Request, refresh_hardware: bool = False):
    return await current_status(request.app, refresh_hardware=refresh_hardware)


@router.put("", response_model=ProcessingStatus)
async def set_processing(payload: ProcessingPreference, request: Request):
    application = request.app
    store = application.state.store
    if application.state.processing_change:
        raise HTTPException(409, "Processing settings are changing. Wait for the current device change to finish, then try again.")
    if payload.requested_device == store.processing_device:
        return await current_status(application)
    if busy(application):
        raise HTTPException(409, "Processing is busy. Wait for speech or local chat to finish, or stop training, then change the device in Settings.")
    from .chat import _lock
    chat_mutex = _lock(store)
    if not chat_mutex.acquire(blocking=False):
        raise HTTPException(409, "Local chat is busy. Wait for its current response before changing the processing device.")
    application.state.processing_change = True
    acquired = False
    try:
        # A waiter can briefly own the next turn even when Lock.locked() is false.
        # A device change must never queue behind a long inference or training job.
        try:
            await asyncio.wait_for(application.state.engine_access.acquire(), timeout=0.05)
            acquired = True
        except asyncio.TimeoutError as error:
            raise HTTPException(409, "Processing is busy. Wait for speech to finish or stop training, then change the device in Settings.") from error
        capabilities = await asyncio.to_thread(runtime_capabilities, payload.requested_device)
        if payload.requested_device not in ("auto", "cpu") and not capabilities["engine_available"]:
            raise HTTPException(422, capabilities.get("message", "This device is unavailable. Choose CPU or repair the processing runtime in Mymio Setup."))
        # Wait for the owned release worker even if its HTTP request is cancelled.
        # Releasing the shared lock sooner could race a fresh model load.
        def release_caches():
            from .chat_runtime import unload_runtime
            if not unload_runtime(store):
                raise HTTPException(409, "Local chat is busy. Wait for its current response before changing the processing device.")
            application.state.engine.release()

        release = asyncio.create_task(asyncio.to_thread(release_caches))
        interrupted = False
        while True:
            try:
                await asyncio.shield(release)
                break
            except asyncio.CancelledError:
                interrupted = True
                if release.done():
                    release.result()
                    break
        if interrupted:
            raise asyncio.CancelledError
        previous = store.data["processing_settings"]
        with store.lock:
            try:
                store.data["processing_settings"] = {**payload.model_dump(), "policy_version": 2}
                store.save()
            except BaseException:
                store.data["processing_settings"] = previous
                raise
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(503, "The processing choice could not be saved. Your previous device is kept. Try again from Settings.") from error
    finally:
        if acquired:
            application.state.engine_access.release()
        application.state.processing_change = False
        chat_mutex.release()
    return await current_status(application)
