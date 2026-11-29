"""Large model metadata is compressed without touching speech transports."""
import asyncio
import gzip
import json

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app
from mymio_heart.response_compression import CatalogCompressionMiddleware


BODY = json.dumps({"models": [{"name": "Polski głos — zażółć gęślą jaźń", "architecture": "F5TTS_Base"}] * 300}, ensure_ascii=False).encode("utf-8")


def capture(path="/api/catalog", *, encoding="gzip", method="GET", content_type="application/json", body=BODY, scope_type="http"):
    messages = []

    async def application(scope, receive, send):
        if scope["type"] == "websocket":
            await send({"type": "websocket.accept"})
            await send({"type": "websocket.send", "bytes": body})
            return
        await send({"type": "http.response.start", "status": 200, "headers": [
            (b"content-type", content_type.encode("ascii")), (b"content-length", str(len(body)).encode("ascii")), (b"vary", b"Origin")]})
        await send({"type": "http.response.body", "body": body})

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        messages.append(message)

    scope = {"type": scope_type, "method": method, "path": path,
             "headers": [(b"accept-encoding", encoding.encode("ascii"))]}
    asyncio.run(CatalogCompressionMiddleware(application)(scope, receive, send))
    return messages


@pytest.mark.parametrize("path", ["/api/catalog", "/api/checkpoints"])
def test_model_metadata_preserves_exact_json_bytes_and_negotiates_headers(path):
    identity = capture(path, encoding="identity")
    compressed = capture(path)
    raw = b"".join(message.get("body", b"") for message in compressed)
    headers = dict(compressed[0]["headers"])
    assert gzip.decompress(raw) == identity[1]["body"] == BODY
    assert json.loads(gzip.decompress(raw)) == json.loads(BODY)
    assert headers[b"content-encoding"] == b"gzip"
    assert int(headers[b"content-length"]) == len(raw) < len(BODY) / 10
    assert {part.strip().lower() for part in headers[b"vary"].split(b",")} == {b"origin", b"accept-encoding"}
    assert b"content-encoding" not in dict(identity[0]["headers"])


def test_small_metadata_is_not_compressed():
    result = capture(body=b'{"models":[]}')
    assert b"content-encoding" not in dict(result[0]["headers"])
    assert result[1]["body"] == b'{"models":[]}'


@pytest.mark.parametrize("path,method", [
    ("/api/audio/reference.wav", "GET"), ("/api/events", "GET"), ("/ws/stream", "GET"),
    ("/api/profiles", "GET"), ("/api/integrations", "GET"), ("/api/catalog/refresh", "POST"),
    ("/api/checkpoints/model/download", "POST"), ("/api/catalog", "POST"),
])
def test_other_routes_and_methods_bypass_compression(path, method):
    result = capture(path, method=method)
    assert b"content-encoding" not in dict(result[0]["headers"])
    assert dict(result[0]["headers"])[b"vary"] == b"Origin"
    assert result[1]["body"] == BODY


@pytest.mark.parametrize("content_type", ["audio/wav", "audio/pcm", "text/event-stream"])
def test_stock_media_exclusions_remain_intact(content_type):
    result = capture(content_type=content_type)
    assert b"content-encoding" not in dict(result[0]["headers"])
    assert result[1]["body"] == BODY


def test_websocket_messages_bypass_compression_even_on_metadata_path():
    assert capture(scope_type="websocket") == [
        {"type": "websocket.accept"}, {"type": "websocket.send", "bytes": BODY}]


def test_app_compression_preserves_origin_host_and_cors_checks(tmp_path, monkeypatch):
    # The installer reports free space on the model drive. Hold that live input
    # constant when comparing byte-for-byte representations of two requests.
    from mymio_heart import catalog
    available = catalog.shutil.disk_usage(tmp_path)
    monkeypatch.setattr(catalog.shutil, "disk_usage", lambda _: available)
    with TestClient(create_app(tmp_path)) as client:
        for path in ("/api/catalog", "/api/checkpoints"):
            identity = client.get(path, headers={"Accept-Encoding": "identity"})
            compressed = client.get(path, headers={"Accept-Encoding": "gzip", "Origin": "http://localhost:3001"})
            assert compressed.status_code == identity.status_code == 200
            assert compressed.content == identity.content
            assert compressed.headers["content-encoding"] == "gzip"
            assert compressed.headers["access-control-allow-origin"] == "http://localhost:3001"
            assert client.get(path, headers={"Origin": "https://outside.example", "Accept-Encoding": "gzip"}).status_code == 403
            assert client.get(path, headers={"Host": "outside.example", "Accept-Encoding": "gzip"}).status_code == 400
