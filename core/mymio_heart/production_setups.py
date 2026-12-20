"""Save and switch reusable show setups without starting OBS outputs."""
from __future__ import annotations

import asyncio
from copy import deepcopy
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import Field, StringConstraints

from .obs import OBSRequestRejected
from .production_readiness import obs_read, workstation
from .request_receipts import fingerprint
from .schemas import LiveSettings
from .storage import new_id
from .stream_intelligence import Strict, commit


router = APIRouter(prefix="/api/production/setups", tags=["Show setups"])
KEY = "production_setups"
LINKS = ("cue_plan", "board", "output_plan", "voice", "look")
MANUAL = {
    "picture": "Check the opening shot, camera framing and overlays",
    "sound": "Listen to the microphone, scene audio and an alert",
    "controls": "Check the cues and buttons you plan to use",
    "destinations": "Review the recording and broadcast destinations",
}
HUMAN_LINKS = {"cue_plan": "Cue Cards plan", "board": "Launchpad board", "output_plan": "output plan",
               "voice": "default voice", "look": "default alert look"}
Name = Annotated[str, StringConstraints(min_length=1, max_length=512, pattern=r"^[^\x00-\x1f\x7f]+$")]
Identifier = Annotated[str, StringConstraints(min_length=1, max_length=96, pattern=r"^[a-zA-Z0-9_-]+$")]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80,
                                        pattern=r"^[^\x00-\x1f\x7f]+$")]


class Choices(Strict):
    cue_plan: Identifier | None = None
    board: Identifier | None = None
    output_plan: Identifier | None = None
    voice: Identifier | None = None
    look: Identifier | None = None
    profile: Name | None = None
    collection: Name | None = None
    scene: Name | None = None


class Setup(Strict):
    name: Title
    choices: Choices


class Edit(Setup):
    expected: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")] | None = None


class Checklist(Strict):
    items: list[Literal["picture", "sound", "controls", "destinations"]] = Field(max_length=4)
    expected: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]


class Switch(Strict):
    setup: Identifier | Literal["previous"]
    token: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]


def saved(state):
    return state.store.data.get(KEY, {"setups": [], "active": None, "previous": None, "recovery": False})


def save_changes(store, **changes):
    try:
        commit(store, **changes)
    except OSError as error:
        detail = "Mymio could not save the show setup. Check that the workspace is writable and has free space."
        if store.data.get(KEY, {}).get("recovery"):
            detail += " Review OBS and restore the previous setup when storage is available."
        raise HTTPException(503, detail) from error


def resources(state):
    store = state.store.data
    return {
        "cue_plan": _named(store.get("cue_cards", {}).get("plans", [])),
        "board": _named(state.launchpad._boards()),
        "output_plan": _named(state.broadcast_outputs.plans()),
        "voice": _named(store.get("profiles", [])),
        "look": _named(store.get("live_settings", {}).get("appearances", [])),
    }


def _named(rows):
    return [{"id": row["id"], "name": row.get("name") or row.get("title") or row["id"]} for row in rows]


def problems(choices, available):
    return [f"The linked {HUMAN_LINKS[key]} is missing. Edit this setup and choose one that is available."
            for key in LINKS if choices[key] is not None and
            not any(row["id"] == choices[key] for row in available[key])]


def setup_by_id(data, identifier):
    row = next((row for row in data["setups"] if row["id"] == identifier), None)
    if row:
        return row
    raise HTTPException(404, "This show setup could not be found.")


def public(row):
    return {**row, "version": fingerprint(row)}


def _names(value):
    return [name for name in value if isinstance(name, str)] if isinstance(value, list) else []


async def read_obs(obs, socket):
    profile, collection, scenes = await asyncio.gather(*(
        obs_read(obs, socket, kind) for kind in ("GetProfileList", "GetSceneCollectionList", "GetSceneList")
    ))
    current = {
        "profile": profile.get("currentProfileName"),
        "collection": collection.get("currentSceneCollectionName"),
        "scene": scenes.get("currentProgramSceneName"),
    }
    if not all(isinstance(name, str) and name for name in current.values()):
        raise HTTPException(409, "OBS could not confirm its current profile, scene collection and program scene.")
    return {"current": current, "profile": _names(profile.get("profiles")),
            "collection": _names(collection.get("sceneCollections")),
            "scene": _names([row.get("sceneName") for row in (scenes.get("scenes") or []) if isinstance(row, dict)])}


async def guard_outputs(state, socket):
    if getattr(getattr(state, "obs_audio_mixer", None), "privacy_active", False):
        raise HTTPException(409, "End Privacy Shield before changing show setups.")
    obs = state.obs
    stream, record, camera, replay, custom = await asyncio.gather(*(
        output_status(obs, socket, kind) for kind in
        ("GetStreamStatus", "GetRecordStatus", "GetVirtualCamStatus", "GetReplayBufferStatus", "GetOutputList")
    ))
    outputs = custom.get("outputs")
    if not isinstance(outputs, list) or any(type(row.get("outputActive")) is not bool
                                           for row in (stream, record, camera, replay)):
        raise HTTPException(409, "OBS could not confirm its output status. Check OBS before switching.")
    if (any(row["outputActive"] for row in (stream, record, camera, replay))
            or stream.get("outputReconnecting")
            or any(row.get("outputActive") for row in outputs if isinstance(row, dict))):
        raise HTTPException(409, "Stop active broadcasts, recordings, replay buffer and virtual camera before switching setups.")


async def output_status(obs, socket, kind):
    try:
        return await obs_read(obs, socket, kind)
    except OBSRequestRejected as error:
        # OBS returns InvalidResourceState for an unavailable virtual camera or
        # disabled replay buffer. Unknown failures still block the switch.
        if error.obs_code == 604 and kind in ("GetVirtualCamStatus", "GetReplayBufferStatus"):
            return {"outputActive": False}
        raise


def current_choices(state, data, obs):
    active = data["active"]
    live = state.store.data.get("live_settings", {})
    return Choices(**{key: active["choices"][key] if active else None for key in LINKS[:3]},
                   voice=live.get("default_profile_id"), look=live.get("default_appearance_id"),
                   **(obs["current"] if obs else {})).model_dump()


def requirements(choices, obs):
    required = {key: choices[key] for key in ("profile", "collection", "scene") if choices[key]}
    if not required:
        return []
    if not obs:
        return ["Connect OBS to apply the saved profile, collection and scene."]
    missing = [f"The saved OBS {key} “{required[key]}” is unavailable."
               for key in ("profile", "collection") if key in required and required[key] not in obs[key]]
    if "scene" in required and required.get("collection", obs["current"]["collection"]) == obs["current"]["collection"]:
        if required["scene"] not in obs["scene"]:
            missing.append(f"The saved OBS scene “{required['scene']}” is unavailable in this collection.")
    return missing


async def read_workspace(state):
    obs = state.obs
    view = None
    blocked = None
    try:
        socket = obs._connected_socket()
        view = await read_obs(obs, socket)
        await guard_outputs(state, socket)
    except HTTPException as error:
        blocked = str(error.detail)
    return view, blocked


def read_payload(state, view, blocked):
    data = saved(state)
    current = current_choices(state, data, view)
    return {"setups": [public(row) for row in data["setups"]],
            "active": data["active"], "previous": data["previous"], "recovery": data["recovery"],
            "current": current, "resources": resources(state), "obs": view, "blocked": blocked,
            "checklist_labels": MANUAL}


def destination(data, target):
    if target == "previous":
        if data["previous"]:
            return data["previous"]
        raise HTTPException(404, "There is no previous setup to restore.")
    if data["recovery"]:
        raise HTTPException(409, "Review and restore the previous setup before switching to a different show.")
    row = setup_by_id(data, target)
    return {key: row[key] for key in ("id", "name", "choices")}


def needs_obs(target, current, data):
    return (any(target[key] for key in ("profile", "collection", "scene"))
            or any(current[key] for key in ("profile", "collection", "scene"))
            or bool(data.get("active") and any(data["active"]["choices"].get(key)
                                              for key in ("profile", "collection", "scene"))))


def available_rollback(row, available, obs):
    choices = row["choices"].copy()
    notes = []
    for key in LINKS:
        if choices[key] and not any(value["id"] == choices[key] for value in available[key]):
            choices[key] = None
            notes.append(f"The previous {HUMAN_LINKS[key]} is unavailable. This selection will be cleared.")
    if obs:
        obs_labels = {"profile": "profile", "collection": "scene collection", "scene": "opening scene"}
        for key, label in obs_labels.items():
            if key == "scene" and choices["collection"] not in (None, obs["current"]["collection"]):
                continue
            if choices[key] and choices[key] not in obs[key]:
                choices[key] = obs["current"][key]
                if key == "collection":
                    choices["scene"] = obs["current"]["scene"]
                    notes.append("The previous OBS scene collection is unavailable. The current collection and scene will be kept.")
                else:
                    notes.append(f"The previous OBS {label} is unavailable. The current {label} will be kept.")
    return {**row, "choices": choices}, notes


def comparison(state, target, view, blocked):
    data = saved(state)
    row = destination(data, target)
    current = current_choices(state, data, view)
    available = resources(state)
    notes = []
    if target == "previous":
        row, notes = available_rollback(row, available, view)
    wanted = row["choices"]
    reasons = problems(wanted, available) + requirements(wanted, view)
    if needs_obs(wanted, current, data) and blocked:
        reasons.insert(0, blocked)
    if getattr(getattr(state, "obs_audio_mixer", None), "privacy_active", False) and not reasons:
        reasons.append("End Privacy Shield before changing show setups.")
    changes = [{"key": key, "before": current[key], "after": value}
               for key, value in wanted.items() if (key in LINKS or value is not None) and value != current[key]]
    if wanted["collection"] and wanted["collection"] != current["collection"] and not wanted["scene"]:
        notes.append("OBS will open its stored scene for the selected collection.")
    return {"target": row, "changes": changes, "reasons": reasons, "notes": notes,
            "token": fingerprint([current, data["active"], data["previous"], data["recovery"], row])}


@router.get("")
async def list_setups(request: Request):
    state = workstation(request)
    view, blocked = await read_workspace(state)
    return read_payload(state, view, blocked)


@router.get("/selection")
async def active_selection(request: Request):
    return show_selections(workstation(request))


def show_selections(state):
    row = saved(state)["active"]
    return {key: row["choices"][key] if row else None for key in LINKS[:3]}


@router.get("/review/{target}")
async def review(target: Identifier, request: Request):
    state = workstation(request)
    view, blocked = await read_workspace(state)
    return comparison(state, target, view, blocked)


@router.post("")
@router.put("/{identifier}")
async def save_setup(value: Edit, request: Request, identifier: Identifier | None = None):
    state = workstation(request, True)
    choices = value.choices.model_dump()
    if choices["scene"] and not choices["collection"]:
        raise HTTPException(422, "Choose an OBS scene collection before choosing a scene.")
    with state.store.lock:
        data = saved(state)
        missing = problems(choices, resources(state))
        if missing:
            raise HTTPException(409, " ".join(missing))
        old = setup_by_id(data, identifier) if identifier else None
        if old and fingerprint(old) != value.expected:
            raise HTTPException(409, "This setup changed. Refresh it before saving.")
        if len(data["setups"]) >= 40 and not old:
            raise HTTPException(409, "Remove an unused setup before saving a new one.")
        updated = {"id": identifier or new_id(), "name": value.name, "choices": choices,
                   "checked": old["checked"] if old and old["choices"] == choices else []}
        rows = [updated if row["id"] == identifier else row for row in data["setups"]] if old else [*data["setups"], updated]
        save_changes(state.store, **{KEY: {**data, "setups": rows}})
    return public(updated)


@router.delete("/{identifier}")
async def remove_setup(identifier: Identifier, expected: str, request: Request):
    state = workstation(request, True)
    with state.store.lock:
        data = saved(state)
        if fingerprint(setup_by_id(data, identifier)) != expected:
            raise HTTPException(409, "This setup changed. Refresh it before removing it.")
        if data["active"] and data["active"]["id"] == identifier:
            raise HTTPException(409, "Switch to another setup before removing this saved setup.")
        previous = data["previous"]
        if previous and previous["id"] == identifier:
            previous = {**previous, "id": None}
        save_changes(state.store, **{KEY: {**data, "previous": previous,
                                          "setups": [row for row in data["setups"] if row["id"] != identifier]}})
    return {"removed": True}


@router.put("/{identifier}/checklist")
async def update_checklist(identifier: Identifier, value: Checklist, request: Request):
    state = workstation(request, True)
    with state.store.lock:
        data = saved(state)
        row = setup_by_id(data, identifier)
        if fingerprint(row) != value.expected:
            raise HTTPException(409, "This setup changed. Refresh the checklist before continuing.")
        active = data["active"]
        if data["recovery"] or not active or active["id"] != identifier or active["choices"] != row["choices"]:
            raise HTTPException(409, "Apply this show setup before updating its rehearsal checklist.")
        updated = {**row, "checked": [key for key in MANUAL if key in value.items]}
        rows = [updated if item["id"] == identifier else item for item in data["setups"]]
        save_changes(state.store, **{KEY: {**data, "setups": rows}})
    return public(updated)


async def change_obs(state, socket, initial, choices):
    obs = state.obs
    current = initial
    steps = (("profile", "SetCurrentProfile", "profileName"),
             ("collection", "SetCurrentSceneCollection", "sceneCollectionName"),
             ("scene", "SetCurrentProgramScene", "sceneName"))
    for key, command, field in steps:
        value = choices[key]
        if value is None or current["current"][key] == value:
            continue
        if value not in current[key]:
            raise HTTPException(409, f"The saved OBS {key} “{value}” is unavailable.")
        if obs._connected_socket() is not socket:
            raise HTTPException(409, "OBS reconnected during the switch. Review the current setup before restoring.")
        await guard_outputs(state, socket)
        try:
            await obs_read(obs, socket, command, {field: value})
        except HTTPException as error:
            # The OBS connection deliberately invalidates in-flight commands on
            # collection-change events. The event can precede the request reply.
            if key != "collection" or error.status_code != 503 or getattr(obs, "socket", None) is not socket:
                raise
        for attempt in range(16):
            if not getattr(obs, "refreshing_collection", False):
                if obs._connected_socket() is not socket:
                    raise HTTPException(409, "OBS reconnected during the switch. Review the current setup before restoring.")
                current = await read_obs(obs, socket)
                if current["current"][key] == value:
                    break
            if attempt < 15:
                await asyncio.sleep(0.25)
        else:
            raise HTTPException(409, f"OBS did not confirm the selected {key}.")
    return current


def settings_with_choices(store, choices):
    values = deepcopy(store.data.get("live_settings", {}))
    values.update(default_profile_id=choices["voice"], default_appearance_id=choices["look"])
    LiveSettings.model_validate(values)
    return values


async def _apply(state, value):
    view, blocked = await read_workspace(state)
    store = state.store
    with store.lock:
        result = comparison(state, value.setup, view, blocked)
        if result["token"] != value.token:
            raise HTTPException(409, "The current or selected setup changed. Review the changes again before switching.")
        if result["reasons"]:
            raise HTTPException(409, " ".join(result["reasons"]))
        data = saved(state)
        current = current_choices(state, data, view)
        active = data["active"]
        outgoing = {"id": active["id"] if active else None,
                    "name": active["name"] if active else "Previous workspace", "choices": current}
        target = result["target"]
        wanted = target["choices"]
        if active == target and not result["changes"] and not data["recovery"]:
            return read_payload(state, view, blocked)
        settings_with_choices(store, wanted)
        originals = deepcopy(data)
        changing_obs = any(wanted[key] and wanted[key] != current[key] for key in ("profile", "collection", "scene"))
        if changing_obs:
            # Record a way back before OBS receives its first write. A process restart
            # or connection loss can leave OBS on a partially changed setup.
            recovery = data["previous"] if data["recovery"] else outgoing
            save_changes(store, **{KEY: {**data, "previous": recovery, "recovery": True}})
    if changing_obs:
        socket = state.obs._connected_socket()
        try:
            view = await change_obs(state, socket, view, wanted)
        except HTTPException as error:
            raise HTTPException(409, f"{error.detail} Review the current OBS state and use Restore previous setup.") from error
    with store.lock:
        data = saved(state)
        if value.setup != "previous":
            try:
                unchanged = destination({**data, "recovery": False}, value.setup) == target
            except HTTPException:
                unchanged = False
            if not unchanged:
                raise HTTPException(409, "The selected setup changed during the switch. Review OBS and restore the previous setup.")
        missing = problems(wanted, resources(state))
        if missing:
            raise HTTPException(409, " ".join(missing))
        if data["recovery"] and not changing_obs and value.setup != "previous":
            raise HTTPException(409, "Restore the previous setup before continuing.")
        saved_settings = settings_with_choices(store, wanted)
        previous = None if originals["recovery"] else outgoing
        save_changes(store, live_settings=saved_settings,
                     **{KEY: {**data, "active": target, "previous": previous, "recovery": False}})
    return read_payload(state, view, blocked)


@router.post("/apply")
async def apply(value: Switch, request: Request):
    state = workstation(request, True)
    async with state.obs.commands:
        payload = await _apply(state, value)
    if events := getattr(state, "events", None):
        await events.publish({"type": "live_rules_changed", "profile_id": payload["current"]["voice"]})
    if transport := getattr(state, "launchpad_connection", None):
        transport.notify()
    return payload
