from fastapi.testclient import TestClient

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
