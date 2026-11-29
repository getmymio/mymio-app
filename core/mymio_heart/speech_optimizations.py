"""Explicit optional runtime provisioning and backend selection."""
import asyncio
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from .model_memory import _change, memory_settings
from .observability import operation, observe
from .request_receipts import owned_thread

router = APIRouter(prefix='/api/settings/speech-backend', tags=['Optional speech runtimes'])


class BackendPreference(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    speech_backend: Literal['pytorch', 'vulkan', 'openvino']
    vulkan_device: int | None = Field(default=None, ge=0, le=255)


class OpenVinoPreparation(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    trial_id: str = Field(min_length=1, max_length=80, pattern=r'^[A-Za-z0-9_-]+$')


class OpenVinoSelection(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    variant_id: str = Field(min_length=1, max_length=80, pattern=r'^[A-Za-z0-9_-]+$')


def _status(application):
    from .vulkan_backend import status
    from .openvino_backend import status as openvino_status
    store, engine = application.state.store, application.state.engine
    vulkan = status(store, engine)
    optimized = openvino_status(store, engine)
    optimized = {**optimized.get('preparation', {}), **optimized}
    # Preserve the legacy flat Vulkan fields; new consumers inspect the named
    # runtime while the requested preference is shared across all three.
    return {**vulkan, 'requested': memory_settings(store)['speech_backend'],
            'runtimes': {'vulkan': vulkan, 'openvino': optimized},
            'provisioning': bool(getattr(application.state, 'speech_backend_provisioning', False))}


@router.get('')
async def get_speech_backend(request: Request):
    return await owned_thread(_status, request.app)


@router.put('')
async def set_speech_backend(payload: BackendPreference, request: Request):
    application = request.app
    store = application.state.store
    changes = {'speech_backend': payload.speech_backend}
    if 'vulkan_device' in payload.model_fields_set:
        changes['speech_vulkan_device'] = payload.vulkan_device
    previous = memory_settings(store)
    if all(previous[key] == value for key, value in changes.items()):
        return await owned_thread(_status, application)
    if getattr(application.state, 'speech_backend_provisioning', False):
        raise HTTPException(409, 'The optional speech runtime is being prepared. Wait for it to finish.')
    if payload.speech_backend == 'vulkan':
        current = await owned_thread(_status, application)
        rows = current.get('devices', [])
        selection = changes.get('speech_vulkan_device', memory_settings(store)['speech_vulkan_device'])
        if selection is not None and not any(row.get('index') == selection for row in rows):
            raise HTTPException(409, 'The requested Vulkan GPU is unavailable. Check the connected devices and select Automatic or an available GPU.')
        if not current.get('available') and not (current.get('installed') and rows):
            raise HTTPException(409, current.get('message') or 'Prepare and check the Vulkan runtime before selecting it.')
    elif payload.speech_backend == 'openvino':
        current = await owned_thread(_status, application)
        optimized = current['runtimes']['openvino']
        if not optimized.get('available'):
            raise HTTPException(409, optimized.get('message') or 'Prepare an optimized OmniVoice model before selecting OpenVINO.')
    if getattr(application.state, 'speech_backend_provisioning', False):
        raise HTTPException(409, 'The optional speech runtime is being prepared. Wait for it to finish.')
    await _change(application, changes)
    return await owned_thread(_status, application)


@router.post('/provision')
async def provision_speech_backend(request: Request):
    return await _prepare_runtime(request, probe_only=False)


@router.post('/probe')
async def probe_speech_backend(request: Request):
    return await _prepare_runtime(request, probe_only=True)


@router.post('/openvino/provision')
async def prepare_openvino(payload: OpenVinoPreparation, request: Request):
    from .openvino_assets import prepare_trial_variant
    return await _openvino_change(request, lambda store: prepare_trial_variant(store, payload.trial_id),
                                  selecting=False)


@router.put('/openvino/variant')
async def select_openvino(payload: OpenVinoSelection, request: Request):
    from .openvino_assets import select_variant
    return await _openvino_change(request, lambda store: select_variant(store, payload.variant_id),
                                  selecting=True)


async def _openvino_change(request, action, *, selecting):
    from .processing import busy
    application = request.app
    if busy(application) or getattr(application.state, 'speech_backend_provisioning', False):
        raise HTTPException(409, 'Finish the current task before preparing or selecting an optimized speech model.')
    application.state.speech_backend_provisioning = True
    application.state.processing_change = True
    acquired = False
    try:
        try:
            await asyncio.wait_for(application.state.engine_access.acquire(), timeout=.05)
            acquired = True
        except asyncio.TimeoutError as error:
            raise HTTPException(409, 'Speech is busy. Finish the current task, then retry the optimized model selection.') from error
        with operation(application.state.store, 'openvino_variant_selection' if selecting else 'openvino_model_preparation',
                       'Selecting an optimized speech model' if selecting else 'Preparing an optimized speech model'):
            def change():
                # Preparation keeps the existing variant selected. An explicit
                # model selection evicts any old OpenVINO model before its
                # immutable artifact identity changes for the next request.
                if selecting and memory_settings(application.state.store)['speech_backend'] == 'openvino':
                    application.state.engine.release()
                return action(application.state.store)
            await owned_thread(change)
            observe(application.state.store, category='model',
                    event='openvino_variant_selected' if selecting else 'openvino_model_prepared',
                    message='The optimized model is selected for future OpenVINO speech.' if selecting else
                    'The optimized model is ready. The selected speech backend has not changed.')
        return {**await owned_thread(_status, application), 'provisioning': False}
    except HTTPException:
        raise
    except FileNotFoundError as error:
        raise HTTPException(404, str(error)) from error
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    except (OSError, RuntimeError) as error:
        raise HTTPException(503, 'The optimized model could not be prepared or selected. Your speech backend choice is kept. Open the logs, then retry.') from error
    finally:
        if acquired:
            application.state.engine_access.release()
        application.state.processing_change = False
        application.state.speech_backend_provisioning = False


async def _prepare_runtime(request, *, probe_only):
    from .processing import busy
    from .vulkan_backend import provision, probe
    application = request.app
    if busy(application) or getattr(application.state, 'speech_backend_provisioning', False):
        raise HTTPException(409, 'Finish the current task before preparing an optional speech runtime.')
    application.state.speech_backend_provisioning = True
    try:
        with operation(application.state.store, 'speech_backend_probe' if probe_only else 'speech_backend_install',
                       'Checking optional Vulkan devices' if probe_only else 'Preparing the optional Vulkan speech runtime'):
            observe(application.state.store, event='backend_probe_started' if probe_only else 'backend_install_started',
                    message='Checking installed Vulkan devices.' if probe_only else 'Preparing the pinned optional Vulkan runtime. Existing model weights are reused.')
            await owned_thread(probe if probe_only else provision, application.state.store)
            observe(application.state.store, event='backend_probe_completed' if probe_only else 'backend_install_completed',
                    message='The optional Vulkan device check finished.' if probe_only else 'The optional Vulkan runtime is prepared. The selected speech backend has not changed.')
        return {**await owned_thread(_status, application), 'provisioning': False}
    finally:
        application.state.speech_backend_provisioning = False
