"""Clip Farm names clips locally and keeps the suggested title when an editor renames one."""
import json
from urllib.parse import unquote

import pytest

from mymio_heart.studio_clip_schema import clip_schema
from test_studio_clip_brain import cue, discover, event, model, selection
from test_studio_clip_chat_ranking import reaction
from test_studio_clip_screens_api import BATCH, KEY, SOURCE, SPEC, URL, studio


def test_title_in_same_scoring_pass_and_cached(monkeypatch, tmp_path):
    async def infer(store, messages, *args, **kwargs):
        schema = clip_schema(messages)["properties"]["clips"]["items"]
        assert "title" in schema["properties"]
        return {"text": json.dumps({"clips": [dict(selection(1, 2, 2, "tip", 91),
                                                     title="Jak wyłączyć echo w mikrofonie?")]})}

    model(monkeypatch, infer)
    options = dict(cues=[cue(15, "Słychać echo w mikrofonie?"), cue(18, "Wyłącz drugie wejście.")],
                   language="pl", categories=["tip"], use_ai=True, cache_dir=tmp_path)
    [clip] = discover(**options)["clips"]
    assert clip["title"] == clip["suggested_title"] == "Jak wyłączyć echo w mikrofonie?"
    retry = discover(**options)
    assert retry["cached_windows"] == 1 and retry["clips"] == [clip]


@pytest.mark.parametrize("bad", [None, 23, " ", "See https://example.org/echo", "A secret password",
                                 "Echo at the 2025 finals", "Echo" * 100])
def test_unusable_title_does_not_lose_a_good_pick(monkeypatch, bad):
    async def infer(*args, **kwargs):
        return {"text": json.dumps({"clips": [dict(selection(1, 1, 1, "tip", 81), title=bad)]})}

    model(monkeypatch, infer)
    [clip] = discover(cues=[cue(30, "Fix microphone echo in settings.")],
                      categories=["tip"], use_ai=True)["clips"]
    assert clip["ai"] and clip["score"] == 81
    assert clip["title"] == "Fix microphone echo in settings."


def test_offline_titles_skip_greetings_and_markup_and_remain_distinct():
    rows = [cue(10, "Słuchajcie!"), cue(12, "<i>Ostatni skok na jednym życiu!</i>"),
            cue(40, "Słuchajcie, ostatni skok na jednym życiu!")]
    a, b = discover(cues=rows, language="pl", categories=["trigger"], triggers=["słuchajcie"])["clips"]
    assert a["suggested_title"] == a["title"] == "Ostatni skok na jednym życiu!"
    assert a["title"] != b["title"] and "jednym życiu" in b["title"]
    assert "słuchajcie" not in b["title"].lower()


def test_audio_and_chat_titles_use_in_cut_context_then_localized_signal():
    clips = discover([cue(17, "Co się stało z moją klawiaturą?"), cue(90, "Poza klipem")],
                     [event(19, "Laughter"), event(49, "Scream")], language="pl-PL",
                     categories=["laughter", "scream"], chat_peaks=[reaction(70)])["clips"]
    titles = {c["peak"]: c["suggested_title"] for c in clips}
    assert titles[19] == "Co się stało z moją klawiaturą?"
    assert "krzyk" in titles[49].lower() and "0:49" in titles[49]
    assert "czat" in titles[70].lower() and "śmie" in titles[70].lower()


def test_trimmed_word_timestamps_keep_other_topics_out_of_the_title():
    row = cue(0, "Earlier topic " * 4 + "The perfect dodge!" + " Unrelated ending" * 4, 30)
    row["words"] = [cue(1, "Earlier topic", 1), cue(12, "The perfect dodge!", 1), cue(27, "Unrelated ending", 1)]
    [clip] = discover([row], [event(13, "Laughter")], min_seconds=6, max_seconds=6)["clips"]
    assert clip["title"] == "The perfect dodge!"


def test_long_titles_are_distinct_after_truncation():
    shared = "Hey chat! " + "This is the challenge " * 3
    a, b = discover([cue(4, shared + "undefeatedchampionship"), cue(90, shared + "unsolvedchampionship")])["clips"]
    assert len(a["title"]) <= 84 and len(b["title"]) <= 84
    assert a["title"] != b["title"]


def test_rename_old_review_preserves_file_suggestion_and_revision_lock(studio, tmp_path):
    folder = tmp_path / "data" / "studio-video" / "sources" / SOURCE / "clip-farm" / BATCH
    path = folder / "review.json"
    review = json.loads(path.read_text())
    review["clips"][0]["title"] = "First title"
    path.write_text(json.dumps(review))
    route = f"{URL}/{BATCH}/clips/{KEY}"
    saved = studio.post(route, json=dict(spec=SPEC, revision=0, status="accepted")).json()
    assert saved["suggested_title"] == "First title"
    review = json.loads(path.read_text())
    job = "d" * 32
    (folder / job).mkdir()
    (folder / job / (KEY + ".mp4")).write_bytes(b"saved")
    review["clips"][0]["files"] = dict(job=job, srt=False)
    # An older render omitted today's default track number in its saved settings.
    review["clips"][0]["spec"].pop("audio_track")
    path.write_text(json.dumps(review))
    request = dict(spec=saved["spec"], title="  Szybki   żółw! ", revision=1, status="accepted")
    for title in (" ", "t" * 85, "bad\x00title"):
        assert studio.post(route, json={**request, "title": title}).status_code == 422
    assert studio.post(route, json=request).status_code == 200
    assert studio.post(route, json=request).status_code == 409
    [renamed] = studio.get(URL, params={"batch": BATCH}).json()["batch"]["clips"]
    assert renamed["title"] == "Szybki żółw!" and renamed["suggested_title"] == "First title"
    assert renamed["files"]["job"] == job
    response = studio.get(f"{URL}/{BATCH}/files/{KEY}/mp4")
    assert response.content == b"saved"
    assert "Szybki żółw" in unquote(response.headers["content-disposition"])


def test_title_and_revised_cut_can_replace_obsolete_render_settings(studio, tmp_path):
    path = tmp_path / "data" / "studio-video" / "sources" / SOURCE / "clip-farm" / BATCH / "review.json"
    review = json.loads(path.read_text())
    review["clips"][0].update(title="Earlier", status="accepted", files={"job": "d"*32},
                              spec={**SPEC, "obsolete_field": True})
    path.write_text(json.dumps(review))
    request = dict(spec=SPEC, title="Corrected", revision=0, status="accepted")
    result = studio.post(f"{URL}/{BATCH}/clips/{KEY}", json=request).raise_for_status().json()
    assert result["title"] == "Corrected" and result["files"] is None
