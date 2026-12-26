"""Chat overlays use source time and immutable versions of explicitly imported messages."""
import json

from fastapi.testclient import TestClient
import pytest

from mymio_heart.app import create_app


SOURCE = "b" * 32
URL = f"/api/studio/video/sources/{SOURCE}/clip-chat"


@pytest.fixture
def studio(tmp_path):
    root = tmp_path / "data"
    folder = root / "studio-video" / "sources" / SOURCE
    folder.mkdir(parents=True)
    (folder / "source.json").write_text(json.dumps({"id": SOURCE, "duration": 120}))
    (folder / "source.media").touch()
    with TestClient(create_app(root)) as client:
        yield client


def test_versions_survive_reimport_until_user_clears_chat(studio):
    assert studio.get(URL).status_code == 200
    assert studio.get(URL).json()["entries"] == []
    payload = {"kind": "file", "content": "[00:01:01.20] Ania: Świetnie! 😁", "platform": "kick"}
    result = studio.post(URL, json=payload)
    assert result.status_code == 200, result.text
    original = result.json()
    assert original["entries"] == [{"time": 61.2, "author": "Ania", "text": "Świetnie! 😁", "platform": "kick"}]
    assert studio.post(URL, json=payload).json()["version"] == original["version"]
    shifted = studio.post(URL, json={**payload, "offset": -61}).json()
    assert shifted["entries"][0]["time"] == 0.2
    assert studio.get(URL).json()["version"] == shifted["version"] != original["version"]
    old = {"version": original["version"]}
    assert studio.get(URL, params=old).json() == original
    assert studio.get(URL, params={"version": "../source"}).status_code == 422
    assert studio.delete(URL).json()["entries"] == []
    assert studio.get(URL, params=old).status_code == 404


def test_native_twitch_comments_and_youtube_replay_messages(studio):
    comment = {"_id": "message", "content_offset_seconds": 4.5, "commenter": {"display_name": "Ela"},
               "message": {"body": "Hej!", "user_color": "#00aFd0"}}
    chat = studio.post(URL, json={"kind": "file", "content": json.dumps({"comments": [comment, comment]})})
    assert chat.status_code == 200
    assert chat.json()["entries"] == [
        {"time": 4.5, "platform": "twitch", "author": "Ela", "text": "Hej!", "color": "#00aFd0"}]
    runs = [{"text": "OK "}, {"emoji": {"shortcuts": [":wow:"]}}]
    message = {"authorName": {"simpleText": "Ania"}, "message": {"runs": runs}, "id": "1"}
    action = {"addChatItemAction": {"item": {"liveChatTextMessageRenderer": message}}}
    event = {"replayChatItemAction": {"videoOffsetTimeMsec": "3750", "actions": [action]}}
    content = json.dumps({"control": True}) + "\n" + json.dumps(event)
    result = studio.post(URL, json={"kind": "file", "content": content})
    assert result.json()["entries"] == [{"time": 3.75, "author": "Ania", "text": "OK :wow:", "platform": "youtube"}]


def test_twitch_fragment_messages_use_video_offset_and_keep_only_public_text(studio):
    comment = {"contentOffsetSeconds": 15.75, "createdAt": "2026-01-01T12:00:00Z",
               "commenter": {"displayName": "Łukasz", "login": "luke"},
               "message": {"userColor": "#ab0123", "fragments": [
                   {"text": "Ale "}, {"text": "akcja! "}, {"text": "KEKW", "emote": {"id": "1"}}]}}
    rows = [comment, {**comment, "contentOffsetSeconds": 19, "message": {
        "body": "PogChamp", "fragments": [{"text": "Ignore this duplicate"}]}},
        {**comment, "isDeleted": True}, {**comment, "isPrivate": True}]
    result = studio.post(URL, json={"kind": "file", "twitch_only": True, "content": json.dumps({"comments": rows})})
    assert result.status_code == 200, result.text
    assert result.json()["entries"] == [
        {"time": 15.75, "platform": "twitch", "author": "Łukasz", "text": "Ale akcja! KEKW", "color": "#ab0123"},
        {"time": 19, "platform": "twitch", "author": "Łukasz", "text": "PogChamp"}]
    assert result.json()["skipped"] == 2


def test_epoch_seconds_and_local_timeline_are_not_mixed(studio):
    data = [
        {"platform": "IG", "timestamp": 1704067205000, "username": "Jo", "comment": "Brawo"},
        {"platform": "kick", "created_at": "2024-01-01T00:00:03Z", "sender": {"username": "Bob"}, "content": "GG"},
        {"platform": "tiktok", "createTime": "1704067204", "uniqueId": "TT", "comment": "Hi!"},
        {"platform": "twitter", "time": "00:01", "author": {"name": "X"}, "message": "WHAT?!"},
        {"text": "No time", "author": "Someone"}, {"time": 200, "user": "Outside", "text": "Late"},
    ]
    result = studio.post(URL, json={"kind": "file", "content": json.dumps(data), "start_time": "2024-01-01T01:00:00+01:00"})
    assert result.status_code == 200, result.text
    assert [(r["time"], r["author"], r["platform"]) for r in result.json()["entries"]] == [
        (1, "X", "x"), (3, "Bob", "kick"), (4, "TT", "tiktok"), (5, "Jo", "instagram")]
    assert result.json()["skipped"] == 2


def test_csv_text_preserved_and_invalid_import_keeps_previous_snapshot(studio, monkeypatch):
    payload = {"kind": "file", "content": '\ufefftime,author,text,color\n0,Mira,"Hej, tam",url(bad)\n'}
    result = studio.post(URL, json=payload)
    assert result.status_code == 200
    assert result.json()["entries"] == [{"time": 0, "author": "Mira", "text": "Hej, tam", "platform": "twitch"}]
    for content in ("", "03:44", "wrong", '{"time": "NaN", "text": "bad"}', "[]", "[🤔]"):
        assert studio.post(URL, json={**payload, "content": content}).status_code in (400, 422)
    monkeypatch.setattr("mymio_heart.studio_clip_chat.MAX_STORAGE", 1)
    assert studio.post(URL, json={**payload, "offset": 1}).status_code == 507
    assert studio.get(URL).json()["entries"] == result.json()["entries"]


@pytest.mark.parametrize("delimiter", [",", "\t"])
def test_text_flags_keep_public_messages_and_exclude_private_and_deleted(studio, delimiter):
    content = ("time,author,text,platform,id,deleted,is_deleted,is_private\n"
               "1,A,first,youtube,1,FALSE,0, false \n"
               "2,B,second,twitch,2,0,false,0\n"
               "3,C,deleted,youtube,3,true,0,0\n"
               "4,D,removed,kick,4,0,1,0\n"
               "5,E,private,x,5,0,0,TRUE\n"
               "6,F,unknown,tiktok,6,0,0,unknown\n").replace(",", delimiter)
    result = studio.post(URL, json={"kind": "file", "content": content})
    assert result.status_code == 200, result.text
    assert [row["text"] for row in result.json()["entries"]] == ["first", "second"]


def test_recent_chat_keeps_only_current_public_rows(studio):
    feed = studio.app.state.integrations.launchpad_feed
    assert studio.post(URL, json={"kind": "recent"}).status_code == 400
    base = {"v": 1, "event": "message", "provider": "twitch", "channel": {"provider_id": "id"},
            "text": "Hello", "author": {"name": "Chatty", "id": "secret"}}
    for i in range(3):
        feed.receive_chat({"data": {**base, "id": str(i), "sent_at": f"2025-12-01T21:01:0{i}Z"}})
    feed.receive_chat({"data": {**base, "event": "message_deleted", "message_id": "1"}})
    assert studio.get(URL).json()["recent_count"] == 2
    result = studio.post(URL, json={"kind": "recent"})
    assert [e["time"] for e in result.json()["entries"]] == [0, 2]
    assert "secret" not in result.text
    assert result.json()["notice"]


def test_twitch_scan_import_filters_before_clock_alignment_and_preserves_prior_chat(studio):
    messages = [
        {"time": "2026-01-01T12:00:00Z", "author": "A", "text": "Earlier", "platform": "kick"},
        {"time": "2026-01-01T12:10:00Z", "author": "B", "text": "KEKW", "platform": "twitch"},
    ]
    request = {"kind": "file", "twitch_only": True, "content": json.dumps(messages)}
    result = studio.post(URL, json=request)
    assert result.status_code == 200, result.text
    assert result.json()["entries"] == [{"time": 0, "author": "B", "text": "KEKW", "platform": "twitch"}]
    other = studio.post(URL, json={**request, "content": json.dumps(messages[:1])})
    assert other.status_code == 400 and "Twitch" in other.json()["detail"]
    assert studio.get(URL).json()["version"] == result.json()["version"]


def test_twitch_scan_connected_chat_count_and_pull_are_twitch_only(studio):
    feed = studio.app.state.integrations.launchpad_feed
    for provider in ("kick","twitch"):
        feed.receive_chat({"data": {"v": 1, "event": "message", "provider": provider,
                           "channel": {"provider_id": "id"}, "text": "Hello",
                           "author": {"name": "Fan", "id": "1"}, "id": "m",
                           "sent_at": "2026-01-01T12:00:00Z"}})
    counts = studio.get(URL).json()
    assert counts["recent_count"] == 2 and counts["recent_twitch_count"] == 1
    pulled = studio.post(URL, json={"kind":"recent","twitch_only":True})
    assert pulled.status_code == 200
    assert [m["platform"] for m in pulled.json()["entries"]] == ["twitch"]


def test_replay_is_only_public_youtube_and_does_not_erase_a_good_import(studio, monkeypatch):
    for url in ["https://localhost/abc", "file:///abc", "https://youtube.com/", "https://youtu.be.fake/abcdefghijk"]:
        assert studio.post(URL, json={"kind": "replay", "url": url}).status_code == 400
    monkeypatch.setattr("mymio_heart.studio_clip_chat.downloader_python", lambda store: "python")
    def write_chat(command, *, cwd, **kwargs):
        if ("--skip-download" not in command or "--write-subs" not in command or "live_chat" not in command
                or command[-1] != "https://www.youtube.com/watch?v=abcdefghijk"):
            return ""
        (cwd / "chat.live_chat.json").write_text('{"time":10,"author":"Ann","text":"Hi!"}', encoding="utf-8")
        return ""
    monkeypatch.setattr("mymio_heart.studio_clip_chat.run_process", write_chat)
    payload = {"kind": "replay", "url": "https://youtu.be/abcdefghijk?si=PRIVATE"}
    response = studio.post(URL, json=payload)
    assert response.status_code == 200
    assert response.json()["entries"] == [{"time": 10, "author": "Ann", "text": "Hi!", "platform": "youtube"}]
    assert "PRIVATE" not in response.text
    monkeypatch.setattr("mymio_heart.studio_clip_chat.run_process", lambda *a, **kw: "")
    assert studio.post(URL, json=payload).status_code == 400
    assert studio.get(URL).json()["version"] == response.json()["version"]


def test_chat_changes_blocked_during_export(studio):
    from mymio_heart.studio_video import controls

    payload = {"kind": "file", "content": "seconds\tuser\ttext\n0\tGuest\tHello\n"}
    assert studio.post(URL, json=payload).status_code == 200
    controls(studio.app.state)["active"] = (SOURCE, None)
    try:
        assert studio.delete(URL).status_code == 409
        assert studio.post(URL, json=payload).status_code == 409
        assert studio.get(URL).json()["entries"][0]["author"] == "Guest"
    finally:
        del controls(studio.app.state)["active"]


def test_chat_replay_omits_deleted_messages_and_accepts_paid_chat(studio):
    def event(stamp, actions):
        return {"replayChatItemAction": {"videoOffsetTimeMsec": str(stamp), "actions": actions}}

    def message(key, text):
        body = {"authorName": {"simpleText": "Ola"}, "message": {"runs": [{"text": text}]}, "id": key}
        return {"addChatItemAction": {"item": {"liveChatPaidMessageRenderer": body}}}

    rows = [event(300, [message("bad", "moderated"), message("good", "visible")]),
            event(700, [{"markChatItemAsDeletedAction": {"targetItemId": "bad"}}])]
    chat = studio.post(URL, json={"kind": "file", "content": json.dumps(rows)})
    assert [e["text"] for e in chat.json()["entries"]] == ["visible"]


def test_resource_limits_keep_previous_chat(studio, monkeypatch):
    payload = {"kind": "file", "content": "time,name,text\n0,Joe,Hi"}
    assert studio.post(URL, json=payload).status_code == 200
    monkeypatch.setattr("mymio_heart.studio_clip_chat.MAX_MESSAGES", 1)
    assert studio.post(URL, json={**payload, "content": payload["content"] + "\n1,Mia,Hey"}).status_code == 413
    monkeypatch.setattr("mymio_heart.studio_clip_chat.MAX_FILE", 16)
    assert studio.post(URL, json=payload).status_code == 413
    assert len(studio.get(URL).json()["entries"]) == 1
