import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient

from mymio_heart.app import create_app


def test_long_transcript_sequences_reopen_at_the_export_limit(tmp_path):
    source = "a" * 32
    folder = tmp_path / "studio-video" / "sources" / source
    folder.mkdir(parents=True)
    (folder / "source.media").write_bytes(b"source")
    (folder / "source.json").write_text(json.dumps({"id":source}), "utf-8")
    base = f"/api/studio/video/sources/{source}/versions/"
    with TestClient(create_app(tmp_path)) as client:
        for count in (33, 180, 181):
            cuts = [{"start":i, "end":i+1, "key":str(i)} for i in range(count)]
            draft = dict(sourceId=source, format="source", cuts=cuts)
            path = base + f"{count:032x}"
            r = client.put(path, json={"draft":draft, "name":f"Test {count}"})
            if count > 180:
                assert r.status_code == 400
            else:
                assert r.status_code == 200, r.text
                assert client.get(path).json()["draft"]["cuts"] == cuts


def test_versions_share_media_and_survive_restart(tmp_path):
    source_id = "c" * 32
    folder = tmp_path / "studio-video" / "sources" / source_id
    folder.mkdir(parents=True)
    (folder / "source.media").write_bytes(b"original")
    (folder / "source.json").write_text(json.dumps({"id": source_id}), "utf-8")
    path = f"/api/studio/video/sources/{source_id}/versions"
    version = path + "/" + "2" * 32
    draft = {"sourceId": source_id, "pending": None, "format": "vertical",
             "cuts": [{"start": 2.5, "end": 11, "key": "clip", "title": "Payoff"}],
             "chapters": {"titles": {"cut:clip": "Żółta kartka"}, "marks": [], "hidden": []},
             "cues": [{"text":"Hej, tu Łódź.", "words":[{"text":"Hej,"},{"text":" tu"},{"text":" Łódź."}]}]}
    payload = {"name": "Vertical Short", "draft": draft}
    with TestClient(create_app(tmp_path)) as client:
        assert client.get(path).json() == {"versions": []}
        with ThreadPoolExecutor(max_workers=2) as pool:
            copies = list(pool.map(lambda _: client.put(version, json=payload), range(2)))
        assert all(copy.status_code == 200 for copy in copies)
        assert copies[0].json() == copies[1].json()
        assert copies[0].json()["duration"] == 8.5
        assert "draft" not in client.get(path).json()["versions"][0]
        assert client.put(version, json={**payload, "name": "changed"}).status_code == 409
        assert client.put(path + "/" + "3"*32, json=payload).status_code == 409
        assert client.put(version, json={**payload, "draft": {**draft, "pending": {"id":"running"}}}).status_code == 400
    with TestClient(create_app(tmp_path)) as client:
        assert client.get(version).json()["draft"] == draft
        legacy = dict(draft, cues=[{"text":"Hej, tu Łódź.", "words":[{"text":"Hej,"},{"text":"tu"},{"text":"Łódź."}]}])
        with sqlite3.connect(folder / "versions.sqlite3") as conn:
            assert json.loads(conn.execute("SELECT draft FROM versions").fetchone()[0]) == draft
            conn.execute("UPDATE versions SET draft=?", (json.dumps(legacy),))
        assert client.get(version).json()["draft"] == draft
        assert client.put(version, json=payload).status_code == 200
        assert client.delete(version).status_code == 200
        assert client.get(version).status_code == 404
        assert client.get(path).json() == {"versions": []}
        assert (folder / "source.media").read_bytes() == b"original"
