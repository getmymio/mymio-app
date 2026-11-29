"""Complete-bundle integrity, offline adoption and bounded public inspection."""
from __future__ import annotations
import copy
import hashlib
import json
import struct
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import unquote

import pytest
from mymio_heart import catalog, checkpoint_verification as inspection, discovery
from mymio_heart.catalog_verification import _manifest_valid
from mymio_heart.model_links import parse_model_link
from mymio_heart.storage import Store


def digest(value):
    return hashlib.sha256(value).hexdigest()


def tensor_file(key):
    header = json.dumps({key: {"dtype": "F32", "shape": [1], "data_offsets": [0, 4]}}).encode()
    return struct.pack("<Q", len(header)) + header + struct.pack("<f", 0.5)


@pytest.fixture
def bundle(monkeypatch):
    payload = {
        "config.json": b'{"model_type":"omnivoice","architectures":["OmniVoice"]}',
        "tokenizer.json": b'{"model":{"type":"BPE"}}',
        "tokenizer_config.json": b'{"tokenizer_class":"Qwen2Tokenizer"}',
        "audio_tokenizer/config.json": b'{"model_type":"higgs_audio_v2_tokenizer"}',
        "audio_tokenizer/preprocessor_config.json": b'{"sampling_rate":24000}',
        "model.safetensors": tensor_file("speech.weight"),
        "audio_tokenizer/model.safetensors": tensor_file("codec.weight"),
    }
    manifest = {
        "id": "omnivoice", "name": "OmniVoice test", "engine": "omnivoice", "model": "OmniVoice",
        "repo": "example/OmniVoice", "revision": "a" * 40, "filename": "model.safetensors",
        "languages": ["English", "Polish"], "language_codes": ["en", "pl"], "license": "Apache-2.0",
        "files": [{"filename": key, "size_bytes": len(value), "sha256": digest(value)} for key, value in payload.items()],
        "config_signatures": {key: inspection._digest(inspection._normalize_config(json.loads(value))) for key, value in payload.items() if key.endswith("config.json")},
        "header_signatures": {"model.safetensors": inspection._digest({"speech.weight": [[1], "float"]}), "audio_tokenizer/model.safetensors": inspection._digest({"codec.weight": [[1], "float"]})},
    }
    manifest["size_bytes"] = sum(len(v) for v in payload.values())
    monkeypatch.setattr(catalog, "CATALOG", [manifest])
    return manifest, payload


def write_bundle(folder, payload):
    for filename, value in payload.items():
        path = folder / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value)


def test_seed_is_one_complete_bundle_with_all_supported_languages():
    manifest = catalog.CATALOG[0]
    assert _manifest_valid(manifest)
    assert len(manifest["files"]) == 11
    assert len(manifest["languages"]) == 646
    assert manifest["revision"] == "c5fdb5ccb189668d56333f77ba2629f4cd7535f4"


def test_manifest_rejects_missing_codec_unsafe_paths_and_legacy_weights(bundle):
    manifest, _ = bundle
    assert catalog.valid_manifest(manifest)
    for change in [
        lambda m: m.update(model="F5TTS_v1_Base"),
        lambda m: m["files"].pop(),
        lambda m: m["files"][0].update(filename="../config.json"),
        lambda m: m["files"].append(copy.deepcopy(m["files"][0])),
        lambda m: m["files"][0].update(sha256="not-a-hash"),
    ]:
        value = copy.deepcopy(manifest)
        change(value)
        assert not catalog.valid_manifest(value)


def test_offline_adoption_checks_every_file_and_keeps_existing_metadata(tmp_path, bundle, monkeypatch):
    manifest, payload = bundle
    store = Store(tmp_path / "data")
    folder = tmp_path / "already-cached"
    write_bundle(folder, payload)
    monkeypatch.setattr("huggingface_hub.HfApi", lambda **kwargs: pytest.fail("Adoption must not contact the source"))
    record = catalog.register_local_checkpoint(store, folder)
    assert Path(record["path"]) == folder.resolve()
    assert catalog.get_catalog(store)[0]["availability"] == "ready"
    previous = copy.deepcopy(store.data["checkpoints"])
    # The size stays the same: this must exercise SHA verification, not size alone.
    (folder / "audio_tokenizer/model.safetensors").write_bytes(b"x" * len(payload["audio_tokenizer/model.safetensors"]))
    assert not catalog.requirements(manifest, store, record)["complete"]
    with pytest.raises(ValueError, match="integrity|SHA-256"):
        catalog.register_local_checkpoint(store, folder)
    assert store.data["checkpoints"] == previous


@pytest.mark.parametrize("corrupt_last", [False, True])
def test_install_registers_only_after_every_download_passes(tmp_path, bundle, monkeypatch, corrupt_last):
    manifest, payload = bundle
    store = Store(tmp_path / "data")
    old = {**manifest, "revision": "b" * 40, "path": str(tmp_path / "prior")}
    store.data["checkpoints"] = [old]
    store.save()
    siblings = [SimpleNamespace(rfilename=a["filename"], size=a["size_bytes"], lfs={"sha256": a["sha256"]}) for a in manifest["files"]]
    info = SimpleNamespace(sha=manifest["revision"], gated=False, private=False, siblings=siblings)
    monkeypatch.setattr("huggingface_hub.HfApi", lambda **kwargs: SimpleNamespace(model_info=lambda *args, **kwargs: info))
    calls = []
    def download(**kwargs):
        assert store.data["checkpoints"] == [old], "Do not expose an incomplete bundle"
        filename = kwargs["filename"]
        calls.append(filename)
        target = Path(kwargs["local_dir"]) / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        value = payload[filename]
        if corrupt_last and filename == manifest["files"][-1]["filename"]:
            value = b"!" * len(value)
        target.write_bytes(value)
        return str(target)
    monkeypatch.setattr("huggingface_hub.hf_hub_download", download)
    if corrupt_last:
        with pytest.raises(ValueError, match="SHA-256"):
            catalog.download_checkpoint(store, "omnivoice")
        assert store.data["checkpoints"] == [old]
    else:
        result = catalog.download_checkpoint(store, "omnivoice")
        assert set(calls) == set(payload)
        assert "versions" in Path(result["path"]).parts
        assert catalog.bundle_ready(store, result)
        assert store.find("checkpoints", "omnivoice") == result


def test_language_index_prioritizes_seven_but_keeps_all_646(tmp_path):
    index = catalog.catalog_index(Store(tmp_path))
    assert [item["id"] for item in index["languages"][:7]] == ["en", "pl", "de", "fr", "it", "sv", "es"]
    assert len(index["languages"]) == 646


def test_interrupted_install_reuses_verified_files_and_checks_remaining_space(tmp_path, bundle, monkeypatch):
    manifest, payload = bundle
    store = Store(tmp_path / "data")
    staging = store.root / "checkpoints" / "omnivoice" / "staging" / manifest["revision"]
    name = "model.safetensors"
    write_bundle(staging, {key: value for key,value in payload.items() if key != name})
    assets = [SimpleNamespace(rfilename=a["filename"],size=a["size_bytes"],lfs={"sha256":a["sha256"]}) for a in manifest["files"]]
    remote = SimpleNamespace(sha=manifest["revision"],gated=False,private=False,siblings=assets)
    monkeypatch.setattr("huggingface_hub.HfApi",lambda **_:SimpleNamespace(model_info=lambda *args,**kwargs:remote))
    space = lambda *_: SimpleNamespace(free=0)
    monkeypatch.setattr(catalog.shutil,"disk_usage",space)
    checks = []
    real_hash = catalog._hash
    def traced(path):
        checks.append(path)
        return real_hash(path)
    monkeypatch.setattr(catalog,"_hash",traced)
    with pytest.raises(ValueError,match="Free space"):
        catalog.download_checkpoint(store,"omnivoice")
    assert len(checks)==len(payload)-1
    monkeypatch.setattr(catalog.shutil,"disk_usage",lambda *_: SimpleNamespace(free=len(payload[name])))
    def download(*args,**kwargs):
        assert kwargs['filename']==name
        target=Path(kwargs['local_dir'])/name
        target.write_bytes(payload[name])
        return str(target)
    monkeypatch.setattr("huggingface_hub.hf_hub_download",download)
    updates=[]
    installed=catalog.download_checkpoint(store,"omnivoice",lambda message,percent:updates.append((message,percent)))
    assert Path(installed["path"]).is_dir() and len(checks)==len(payload)
    assert name in updates[0][0] and updates[-1][1]==99


def test_legacy_local_checkpoint_is_not_exposed_as_an_omnivoice_model(tmp_path):
    store = Store(tmp_path)
    store.data["checkpoints"].append({"id": "old-f5", "model": "F5TTS_Base", "path": "old.pt"})
    assert all(item["id"] != "old-f5" for item in catalog.get_catalog(store))
    assert store.data["checkpoints"][-1]["id"] == "old-f5", "Archival is an explicit migration, not catalog deletion"


def test_local_adapter_requires_its_own_hashed_files_and_reuses_shared_base(tmp_path, bundle):
    _, payload = bundle
    store = Store(tmp_path / "data")
    base = tmp_path / "shared-base"
    write_bundle(base, payload)
    original = catalog.register_local_checkpoint(store, base)
    adapter = tmp_path / "trained-adapter"
    pieces = {"adapter_config.json": b'{"peft_type":"LORA"}', "adapter_model.safetensors": tensor_file("lora.weight")}
    write_bundle(adapter, pieces)
    record = {**original, "id": "trained-voice", "adapter_path": str(adapter), "adapter_files": [
        {"filename": name, "size_bytes": len(value), "sha256": digest(value)} for name, value in pieces.items()]}
    store.data["checkpoints"].append(record)
    public = next(item for item in catalog.get_catalog(store) if item["id"] == "trained-voice")
    assert public["availability"] == "ready" and public["is_adapter"]
    assert "adapter_path" not in public and "path" not in public
    (adapter / "adapter_model.safetensors").unlink()
    public = next(item for item in catalog.get_catalog(store) if item["id"] == "trained-voice")
    assert public["availability"] != "ready"
    assert "LoRA adapter" in public["reason"]
    assert catalog.bundle_ready(store, original), "A missing adapter must not break the shared base"


def test_discovery_does_not_offer_codec_as_a_standalone_voice():
    source = {"id": "example/OmniVoiceCodec", "sha": "a" * 40, "siblings": [{"rfilename": "audio_tokenizer/model.safetensors"}]}
    result = discovery.candidates(source, {"pl": "Polish"})
    assert result[0]["availability"] == "unsupported"
    assert result[0]["filename"] is None


@pytest.mark.parametrize("bad_part,expected", [(None, "verified"), ("missing_codec", "needs_files"), ("tokenizer", "unsupported"), ("core_config", "unsupported"), ("remote_code", "error"), ("bad_tensor", "unsupported")])
def test_bounded_bundle_verification_requires_real_pairing(tmp_path, bundle, monkeypatch, bad_part, expected):
    manifest, payload = bundle
    values = dict(payload)
    if bad_part == "missing_codec": values.pop("audio_tokenizer/model.safetensors")
    if bad_part == "tokenizer": values["tokenizer.json"] = b'{"different":"vocabulary"}'
    if bad_part == "core_config": values["config.json"] = b'{"model_type":"something_else"}'
    if bad_part == "remote_code": values["config.json"] = b'{"model_type":"omnivoice","auto_map":{"AutoModel":"evil.py"}}'
    if bad_part == "bad_tensor": values["model.safetensors"] = tensor_file("other.weight")
    files = {name: {"rfilename": name, "size": len(value), "lfs": {"sha256": digest(value)}} for name, value in values.items()}
    class Reader:
        def __init__(self, *args): pass
        def metadata(self, *args): return ({"sha": manifest["revision"]}, files, "fixture")
        def file(self, repo, revision, filename, limit):
            assert filename.endswith("config.json"), "Never fetch the full weights or tokenizer"
            return values[filename]
        def read(self, url, limit, byte_range=None, total=None):
            filename = unquote(url.split("/resolve/" + manifest["revision"] + "/")[1])
            assert byte_range is not None and limit <= inspection.MAX_HEADER
            begin, end = byte_range
            return values[filename][begin:end+1]
    monkeypatch.setattr(inspection, "_Reader", Reader)
    result = inspection.verify_candidate(Store(tmp_path), manifest)
    assert result["status"] == expected
    if expected == "verified":
        assert _manifest_valid(result["manifest"])
        assert len(result["manifest"]["files"]) == 7


@pytest.mark.parametrize("link", ["http://huggingface.co/example/model", "https://example.com/model", "https://huggingface.co/example/model?token=secret", "https://huggingface.co/example/model/blob/main/../model.safetensors"])
def test_model_link_rejects_remote_targets_credentials_and_traversal(link):
    with pytest.raises(ValueError): parse_model_link(link)
