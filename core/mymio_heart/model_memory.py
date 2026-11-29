"""Idle model residency choices shared by the local consumer applications."""
from __future__ import annotations

import asyncio
import os
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

router = APIRouter(prefix="/api/settings/model-memory", tags=["Model memory"])
MemoryMode = Literal["auto", "hot", "cold"]
SpeechCpuMode = Literal["auto", "compatible", "int8"]
SpeechBackend = Literal["pytorch", "vulkan", "openvino"]
AiDevice = Literal["auto", "cpu", "cuda", "vulkan", "hip", "sycl", "metal"]
SETTINGS_KEY = "model_memory_settings"
SPEECH_IDLE_LOW_MEMORY_BYTES = 2 * 1024**3
SPEECH_IDLE_MEMORY_CHECK_SECONDS = 30


class ModelMemorySettings(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    speech_mode: MemoryMode = "auto"
    speech_cpu_mode: SpeechCpuMode = "auto"
    speech_cpu_threads: int = Field(default=0, ge=0, le=64)
    speech_backend: SpeechBackend = "pytorch"
    speech_vulkan_device: int | None = Field(default=None, ge=0, le=255)
    ai_mode: MemoryMode = "auto"
    idle_minutes: int = Field(default=5, ge=1, le=60)
    ai_cpu_threads: int = Field(default=0, ge=0, le=64)
    ai_device: AiDevice = "auto"
    ai_gpu_layers: int = Field(default=-1, ge=-1, le=128)
    audio_cpu_threads: int = Field(default=0, ge=0, le=8)
    caption_device: Literal["cpu", "auto"] = "cpu"


def memory_settings(store) -> dict:
    """Cheap defensive reads; existing workspaces need no metadata migration."""
    result = ModelMemorySettings().model_dump()
    with store.lock:
        saved = store.data.get(SETTINGS_KEY)
        if not isinstance(saved, dict):
            return result
        for field in ("speech_mode", "ai_mode"):
            if isinstance(saved.get(field), str) and saved[field] in ("auto", "hot", "cold"):
                result[field] = saved[field]
        if isinstance(saved.get("speech_cpu_mode"), str) and saved["speech_cpu_mode"] in ("auto", "compatible", "int8"):
            result["speech_cpu_mode"] = saved["speech_cpu_mode"]
        if saved.get("speech_backend") in ("pytorch", "vulkan", "openvino"):
            result["speech_backend"] = saved["speech_backend"]
        if saved.get("ai_device") in ("auto", "cpu", "cuda", "vulkan", "hip", "sycl", "metal"):
            result["ai_device"] = saved["ai_device"]
        if saved.get("caption_device") in ("cpu", "auto"):
            result["caption_device"] = saved["caption_device"]
        for field, low, high in (("idle_minutes", 1, 60), ("ai_cpu_threads", 0, 64), ("speech_cpu_threads", 0, 64),
                                 ("ai_gpu_layers", -1, 128), ("speech_vulkan_device", 0, 255), ("audio_cpu_threads", 0, 8)):
            value = saved.get(field)
            if type(value) is int and low <= value <= high:
                result[field] = value
    return result


def _busy(application) -> bool:
    from .processing import busy
    return busy(application) or application.state.engine.memory_status()["busy"]


def current_status(application) -> dict:
    from .audio_hardware import status as audio_status
    from .chat_runtime import runtime_status
    from .vulkan_backend import available_host_bytes
    ai = runtime_status(application.state.store)
    if ai.get("model_id"):
        from .chat import _entry
        try:
            ai = {**ai, "model_name": _entry(ai["model_id"], application.state.store).get("name")}
        except HTTPException:
            pass
    return {"settings": memory_settings(application.state.store),
            "speech": application.state.engine.memory_status(),
            "ai": ai, "audio": audio_status(application.state.store),
            "host_memory": {"available_bytes": available_host_bytes(),
                            "speech_auto_release_below_bytes": SPEECH_IDLE_LOW_MEMORY_BYTES},
            "busy": _busy(application), "cpu_count": max(1, os.cpu_count() or 1)}


def _apply(application, settings: dict) -> None:
    from .alignment import release_recognizer
    from .chat_runtime import apply_runtime_memory
    store = application.state.store
    if not application.state.engine.apply_memory_policy(settings):
        raise HTTPException(409, "Speech is busy. Wait for the current task, then retry changing model memory.")
    if not apply_runtime_memory(store, settings):
        raise HTTPException(409, "The AI model is busy. Wait for its current task, then retry changing model memory.")
    if settings['caption_device'] != memory_settings(store)['caption_device']:
        release_recognizer(store)


async def _owned_work(function):
    """Join the worker before the request can release shared model ownership."""
    worker = asyncio.create_task(asyncio.to_thread(function))
    interrupted = False
    while True:
        try:
            return await asyncio.shield(worker), interrupted
        except asyncio.CancelledError:
            interrupted = True
            if worker.done():
                return worker.result(), interrupted


async def _change(application, changes: dict | None):
    from .chat import _lock
    from .chat_runtime import unload_runtime

    store = application.state.store
    # Callers may await capability checks before coming here. Merge against
    # the current policy when we claim ownership, before the first await.
    previous = memory_settings(store)
    settings = {**previous, **changes} if changes is not None else None
    if settings == previous:
        return current_status(application)
    if _busy(application):
        raise HTTPException(409, "Processing is busy. Finish speech or AI work, or stop training, then try again.")
    mutex = _lock(store)
    if not mutex.acquire(blocking=False):
        raise HTTPException(409, "Local AI is busy. Wait for its current task, then try again.")
    application.state.processing_change = True
    acquired = False
    policy_applied = False
    try:
        try:
            await asyncio.wait_for(application.state.engine_access.acquire(), timeout=0.05)
            acquired = True
        except asyncio.TimeoutError as error:
            raise HTTPException(409, "Speech is busy. Finish the current task, then try again.") from error

        def release():
            if not unload_runtime(store):
                raise HTTPException(409, "The AI model is busy. Wait for it to finish, then release memory.")
            if not application.state.engine.release_model_memory():
                raise HTTPException(409, "Speech is busy. Wait for it to finish, then release memory.")

        if settings is None:
            _, interrupted = await _owned_work(release)
        else:
            # A failed/cancelled save may evict a cache, but never changes the
            # confirmed preference or allows new native work onto the models.
            policy_applied = True
            _, interrupted = await _owned_work(lambda: _apply(application, settings))
        if interrupted:
            raise asyncio.CancelledError
        if settings is not None:
            with store.lock:
                had_previous = SETTINGS_KEY in store.data
                raw_previous = store.data.get(SETTINGS_KEY)
                try:
                    store.data[SETTINGS_KEY] = settings
                    store.save()
                except BaseException:
                    if had_previous:
                        store.data[SETTINGS_KEY] = raw_previous
                    else:
                        store.data.pop(SETTINGS_KEY, None)
                    raise
        policy_applied = False
    except BaseException as error:
        if policy_applied:
            try:
                await _owned_work(lambda: _apply(application, previous))
            except Exception:
                # The next operation re-reads the unchanged saved policy. An
                # evicted model is always safe to load again on demand.
                pass
        if isinstance(error, (HTTPException, asyncio.CancelledError)):
            raise
        raise HTTPException(503, "Model memory could not be updated. Your previous settings are kept. Refresh and retry.") from error
    finally:
        if acquired:
            application.state.engine_access.release()
        application.state.processing_change = False
        mutex.release()
    return current_status(application)


@router.get("")
async def get_model_memory(request: Request):
    return current_status(request.app)


@router.get("/ai-devices")
async def detect_ai_devices(request: Request):
    from .chat_runtime import hardware_status

    return await asyncio.to_thread(hardware_status, request.app.state.store, refresh=True)


@router.put("")
async def set_model_memory(payload: ModelMemorySettings, request: Request):
    return await _change(request.app, payload.model_dump(exclude_unset=True))


@router.post("/release")
async def release_model_memory(request: Request):
    return await _change(request.app, None)
