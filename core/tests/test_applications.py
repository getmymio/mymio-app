from fastapi.testclient import TestClient

from mymio_heart import applications, storage
from mymio_heart.app import create_app


def test_independent_builds_share_the_same_api_and_keep_asset_boundaries(tmp_path, monkeypatch):
    for app in ("studio", "live", "web"):
        folder = tmp_path / app
        (folder / "_next").mkdir(parents=True)
        (folder / "index.html").write_text(f"<h1>{app}</h1>")
        (folder / "_next" / "bundle.js").write_text(f"window.app='{app}'")
        monkeypatch.setenv(f"MYMIO_{app.upper()}_DIR", str(folder))
    with TestClient(create_app(tmp_path / "data")) as client:
        assert "<h1>studio</h1>" in client.get("/studio/").text
        assert "<h1>live</h1>" in client.get("/live/").text
        assert "app='studio'" in client.get("/studio/_next/bundle.js").text
        assert "app='live'" in client.get("/live/_next/bundle.js").text
        assert client.get("/api/health").json()["status"] == "ok"
        assert client.get("/api/profiles").json() == []
        assert client.get("/api/missing").status_code == 404
        # Custom root deployments retain their supplied index.
        assert "<h1>web</h1>" in client.get("/").text


def test_both_app_development_origins_can_use_the_shared_heart(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        for origin in ("http://127.0.0.1:3001", "http://127.0.0.1:3002"):
            response = client.get("/api/profiles", headers={"Origin": origin})
            assert response.status_code == 200
            assert response.headers["access-control-allow-origin"] == origin


def test_launcher_opens_my_voices_in_the_configured_live_export(tmp_path, monkeypatch):
    checkout = tmp_path / "checkout"
    monkeypatch.setattr(applications, "__file__", str(checkout / "core/mymio_heart/applications.py"))
    monkeypatch.delenv("MYMIO_WEB_DIR", raising=False)
    live = tmp_path / "installed-live"
    (live / "voices").mkdir(parents=True)
    (live / "index.html").write_text("<h1>Mymio Live</h1>")
    (live / "voices/index.html").write_text("<h1>My voices</h1>")
    monkeypatch.setenv("MYMIO_LIVE_DIR", str(live))

    with TestClient(create_app(tmp_path / "data")) as client:
        home = client.get("/", follow_redirects=False)
        assert home.status_code == 307
        assert home.headers["location"] == "/live/voices/"
        landing = client.get("/")
        assert landing.status_code == 200
        assert "<h1>My voices</h1>" in landing.text


def test_launcher_can_open_the_legacy_workspace_after_an_incomplete_export(tmp_path, monkeypatch):
    monkeypatch.setattr(applications, "__file__", str(tmp_path / "core/mymio_heart/applications.py"))
    for app in ("LIVE", "WEB"):
        monkeypatch.delenv(f"MYMIO_{app}_DIR", raising=False)
    for app in ("live", "web"):
        export = tmp_path / "apps" / app / "out"
        export.mkdir(parents=True)
        (export / "index.html").write_text(f"<h1>{app}</h1>")

    with TestClient(create_app(tmp_path / "data")) as client:
        home = client.get("/")
        assert home.status_code == 200
        assert "<h1>web</h1>" in home.text


def test_fresh_live_workspace_ignores_empty_data_and_missing_legacy_web_override(tmp_path, monkeypatch):
    checkout = tmp_path / "Yap! Łódź"
    voices = checkout / "apps/live/out/voices"
    voices.mkdir(parents=True)
    (voices / "index.html").write_text("<h1>My voices</h1>", encoding="utf-8")
    addons = checkout / "apps/live/out/addons"
    addons.mkdir()
    (addons / "index.html").write_text("<h1>Add-ons</h1>", encoding="utf-8")
    unrelated = tmp_path / "shortcut working directory"
    unrelated.mkdir()
    monkeypatch.chdir(unrelated)
    monkeypatch.setattr(applications, "__file__", str(checkout / "core/mymio_heart/applications.py"))
    monkeypatch.setattr(storage, "DEFAULT_DATA", checkout / "data")
    monkeypatch.delenv("MYMIO_LIVE_DIR", raising=False)
    monkeypatch.delenv("MYMIO_STUDIO_DIR", raising=False)
    monkeypatch.setenv("MYMIO_DATA_DIR", "")
    monkeypatch.setenv("MYMIO_WEB_DIR", str(tmp_path / "old build"))
    app = create_app()
    with TestClient(app) as client:
        assert app.state.store.root == checkout / "data"
        assert client.get("/").text == "<h1>My voices</h1>"
        assert client.get("/api/health").json()["status"] == "ok"
        assert client.get("/api/profiles").json() == []
        assert client.get("/studio/", follow_redirects=False).headers["location"] == "/live/addons/"
        assert client.get("/studio/editor/").text == "<h1>Add-ons</h1>"
    assert not list(unrelated.iterdir())
