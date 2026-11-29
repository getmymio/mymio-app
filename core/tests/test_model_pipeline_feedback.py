import hashlib
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient
from mymio_heart import alignment, chat, prefetch
from mymio_heart.app import create_app
from mymio_heart.asset_integrity import FileVerifier, sha256_file
from mymio_heart.storage import Store
from mymio_heart.training_checks import reserve_evaluation


def test_shared_checksum_and_changed_asset(tmp_path):
    path = tmp_path / "weights"
    path.write_bytes(b"good")
    digest = hashlib.sha256(b"good").hexdigest()
    verifier = FileVerifier()
    ready = threading.Barrier(4)
    calls = []
    def hash_once(asset):
        calls.append(asset)
        time.sleep(.04)
        return sha256_file(asset)
    def request(_):
        ready.wait()
        return verifier.matches(path, 4, digest, hash_once)
    with ThreadPoolExecutor(max_workers=4) as pool:
        assert all(pool.map(request, range(4)))
    assert len(calls) == 1
    path.write_bytes(b"oops")
    assert not verifier.matches(path, 4, digest, hash_once)
    assert len(calls) == 2


def test_empty_caption_assets_never_report_installed(tmp_path):
    store = Store(tmp_path)
    folder = alignment.model_folder(store)
    folder.mkdir(parents=True)
    for asset in alignment._manifest["files"]:
        (folder / asset["filename"]).touch()
    assert not alignment.installed(store)


def test_base_speech_prefetch_does_not_require_optional_word_timing(tmp_path, monkeypatch):
    store = Store(tmp_path)
    downloaded = []
    monkeypatch.setattr(sys, 'argv', ['prefetch'])
    monkeypatch.setattr(prefetch, 'Store', lambda: store)
    monkeypatch.setattr(prefetch, 'download_checkpoint', lambda current, checkpoint: downloaded.append((current, checkpoint)))
    def forbidden(_):
        raise AssertionError('Optional word timing must be installed independently.')
    monkeypatch.setattr(prefetch, 'download_alignment', forbidden, raising=False)
    prefetch.main()
    assert downloaded == [(store, 'omnivoice')]


def test_reserved_sentence_excludes_duplicate_takes_and_is_stable():
    samples = [{"id": str(i), "transcript": text} for i, text in enumerate(
        ["Hallo Welt!", "Hallo Welt", "Guten Tag", "Guten Tag.", "Auf Wiedersehen", "Auf Wiedersehen!", "Tschüss", "Tschüss."])]
    train, held = reserve_evaluation(samples, True)
    assert len(train) == 6 and len(held) == 2
    assert {row["id"] for row in held} == {row["id"] for row in reserve_evaluation(samples[::-1], True)[1]}
    assert reserve_evaluation(samples, False) == (samples, [])


def test_setup_assigns_only_the_current_reply_language(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        before = client.get("/api/chat/settings").json()
        model = "qwen3.5-0.8b-q4"
        monkeypatch.setattr(chat, "_ready", lambda *_: True)
        response = client.put("/api/chat/settings/reply-model", json={"language":before["language"], "model_id":model})
        assert response.status_code == 200, response.text
        after = client.get("/api/chat/settings").json()
        assert not after["enabled"]
        assert after == {**before, "model_selection":"per_language",
                         "model_by_language":{**before["model_by_language"], before["language"]:model}}
        assert client.put("/api/chat/settings/reply-model", json={"language":"pl","model_id":model}).status_code == 409
        assert client.put("/api/chat/settings/reply-model", json={"language":before["language"],"model_id":"ccore-qwen3.5-4b-3d-coder-q4"}).status_code == 422
