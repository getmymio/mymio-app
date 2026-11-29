"""Versioned F5-to-OmniVoice profile migration; recording bytes are never touched."""
from copy import deepcopy
import json

ENGINE_ID = "omnivoice"
MIGRATION_VERSION = 1
_LEGACY_MODELS = {"F5TTS_Base", "F5TTS_v1_Base", "E2TTS_Base"}
_LANGUAGES = {"english": "en", "polish": "pl", "german": "de", "french": "fr", "italian": "it", "swedish": "sv", "spanish": "es"}


def migrate_speech(store):
    state = store.data.get("speech_engine") or {}
    if state.get("id") == ENGINE_ID and state.get("migration_version", 0) >= MIGRATION_VERSION:
        return False
    checkpoints = {item["id"]: item for item in store.data.get("checkpoints", [])}
    legacy = {key: item for key, item in checkpoints.items() if item.get("model") in _LEGACY_MODELS}
    profiles = [item for item in store.data.get("profiles", []) if item.get("checkpoint_id") in legacy or str(item.get("checkpoint_id", "")).startswith("f5-")]
    if legacy or profiles:
        backup = store.root / "migrations" / "before-omnivoice.json"
        backup.parent.mkdir(parents=True, exist_ok=True)
        if not backup.exists():
            # The pre-migration object includes relationships, financial history
            # and model settings, so a rollback has a complete metadata record.
            temporary = backup.with_suffix(".tmp")
            temporary.write_text(json.dumps(store.data, ensure_ascii=False, indent=2), encoding="utf-8")
            temporary.replace(backup)
        archive = store.data.setdefault("legacy_speech", {})
        archive.setdefault("checkpoints", deepcopy(list(legacy.values())))
        archive.setdefault("profiles", deepcopy(profiles))
    for profile in profiles:
        old_id = profile["checkpoint_id"]
        source = checkpoints.get(old_id, {})
        old_options = profile.get("generation") or {}
        language = old_options.get("language_id")
        codes = source.get("language_codes") or []
        names = source.get("languages") or []
        if not language and len(codes) == 1:
            language = codes[0]
        if not language and len(names) == 1:
            language = _LANGUAGES.get(names[0].casefold())
        profile["checkpoint_id"] = ENGINE_ID
        profile["previous_checkpoint_id"] = old_id
        controls = {"num_step": 32, "seed": old_options.get("seed", -1)}
        if language:
            controls["language_id"] = language
        from .schemas import GenerationOptions
        profile["generation"] = GenerationOptions.model_validate(controls).model_dump(exclude_none=True)
    store.data["checkpoints"] = [item for key, item in checkpoints.items() if key not in legacy]
    store.data["speech_engine"] = {"id": ENGINE_ID, "migration_version": MIGRATION_VERSION,
                                   "migrated_profile_count": len(profiles)}
    return True
