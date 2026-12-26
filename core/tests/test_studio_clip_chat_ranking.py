"""Twitch evidence joins Clip Farm's existing offline ranking and cut rules."""
import json

import pytest

from test_studio_clip_brain import cue, discover, event, model, selection


def reaction(at, score=78, delay=3):
    return dict(time=at, chat_time=at+delay, messages=9, viewers=5, score=score,
                signal="Chat laughter", reason="5 viewers laughed in 9 messages.")


def test_chat_only_keeps_the_setup_and_the_delayed_reaction_without_ai():
    peak = reaction(28)
    result = discover(categories=[], chat_peaks=[peak], min_seconds=6, max_seconds=6, use_ai=True)
    assert result["total_windows"] == 0 and not result["warnings"]
    [clip] = result["clips"]
    assert clip["peak"] == 28 and clip["start"] < 28 < 31 < clip["end"]
    assert clip["end"] - clip["start"] == pytest.approx(6)
    assert clip["score"] == 78 and clip["category"] == "chat" and not clip["ai"]
    assert clip["signals"] == ["Chat laughter"] and clip["chat_peak"] == peak
    assert "5 viewers" in clip["reason"]


@pytest.mark.parametrize("at,delay", [(0, 3), (1.5, 8), (10, 9.999), (19.999, 0)])
def test_short_clip_preserves_event_even_when_the_delay_exceeds_the_cut(at, delay):
    [clip] = discover(categories=[], duration=20, chat_peaks=[reaction(at, delay=delay)],
                      min_seconds=1, max_seconds=1)["clips"]
    assert 0 <= clip["start"] <= at < clip["end"] <= 20
    assert clip["end"]-clip["start"] == pytest.approx(1)


def test_compensating_for_delayed_chat_preserves_exact_fractional_cut_length():
    peak = dict(reaction(39.532), chat_time=43.701)
    [clip] = discover(categories=[], duration=60, chat_peaks=[peak],
                      min_seconds=5.2, max_seconds=5.2)["clips"]
    assert clip["start"] < peak["time"] < peak["chat_time"] < clip["end"]
    assert clip["end"] - clip["start"] == pytest.approx(5.2)


def test_reaction_in_last_millisecond_uses_the_end_of_the_recording():
    peak = dict(reaction(21.184), chat_time=32.689)
    [clip] = discover(categories=[], duration=32.69, chat_peaks=[peak],
                      min_seconds=12, max_seconds=12)["clips"]
    assert clip["start"] < peak["time"] and clip["end"] == 32.69


def test_chat_follows_threshold_nonoverlap_and_limit_and_does_not_vote_for_itself():
    inputs = [reaction(40, 80), reaction(42, 90), reaction(15, 82), reaction(70, 64), reaction(89, 65)]
    args = dict(categories=[], chat_peaks=inputs)
    clips = discover(**args)["clips"]
    assert [(c["peak"], c["score"]) for c in clips] == [(42, 90), (15, 82), (89, 65)]
    assert discover(**args, limit=1)["clips"] == clips[:1]
    assert discover(**args, threshold=91)["clips"] == []


def test_combined_reaction_corroborates_once_and_keeps_transcript_and_sound():
    args = dict(cues=[cue(20, "Hey chat!"), cue(120, "Hey chat!")],
                moments=[event(60, "Laughter")], categories=["trigger", "laughter"])
    original = discover(**args)
    assert discover(**args, chat_peaks=[]) == original
    result = discover(**args, chat_peaks=[reaction(20, 69), reaction(22), reaction(61)])
    first, other, audio = result["clips"]
    assert first["peak"] == 21 and first["category"] == "trigger"
    assert first["title"] == "Hey chat!" and first["chat_peak"]["time"] == 22
    assert first["signals"].count("Chat laughter") == 1
    assert other["peak"] == 121 and other == original["clips"][1]
    assert audio["peak"] == 60 and audio["category"] == "laughter"
    assert 84 < audio["score"] < first["score"] <= 100 and audio["chat_peak"]["viewers"] == 5


def test_only_strong_reactions_help_candidates_pass_the_threshold():
    inputs = dict(cues=[cue(20, "Hot take!")], categories=["hot_take"], threshold=72)
    assert not discover(**inputs, chat_peaks=[reaction(21, 49)])["clips"]
    [clip] = discover(**inputs, chat_peaks=[reaction(21, 67)])["clips"]
    assert clip["category"] == "hot_take" and 72 <= clip["score"] <= 78


def test_chat_cannot_change_ai_prompts_or_persist_viewer_identities(monkeypatch):
    async def infer(store, messages, *args, **kwargs):
        payload = json.loads(messages[-1]["content"])
        assert payload["categories"] == ["joke"]
        assert payload["captions"] == ["1. A joke."]
        assert "Chat laughter" not in str(messages) and "Secret" not in str(messages)
        return {"text": json.dumps({"clips": [selection(1, 1, 1, "joke", 91)]})}

    model(monkeypatch, infer)
    peak = dict(reaction(14), author="SecretViewer", text="SecretText")
    result = discover(cues=[cue(13, "A joke.")], categories=["joke"], use_ai=True, chat_peaks=[peak])
    [clip] = result["clips"]
    assert clip["ai"] and clip["category"] == "joke" and clip["chat_peak"] == reaction(14)
    assert "Secret" not in str(result)
