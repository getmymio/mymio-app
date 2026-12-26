"""Use only the chosen Twitch reactions, without publishing viewer messages."""
from threading import Event

from pydantic import ValidationError
import pytest

from mymio_heart.studio_clip_chat_scan import ChatScan, analyze
from mymio_heart.voice_import_source import ImportCancelled


VERSION = "a" * 32


@pytest.mark.parametrize("values", [
    {"version": "../chat"}, {"mode": "other"}, {"min_viewers": 0}, {"min_viewers": True},
    {"min_viewers": 51}, {"delay": -1}, {"delay": 30.1}, {"offset": 14401}, {"offset": float("nan")},
    {"signals": []}, {"signals": ["spam"]}, {"signals": ["custom"]}, {"phrases": ["   "]},
    {"phrases": ["x" * 61]}, {"phrases": ["word"] * 31}, {"disable": True},
])
def test_invalid_scan_fails_before_analysis(values):
    with pytest.raises(ValidationError):
        ChatScan(**{"version": VERSION, **values})


def chat(time, author, text, platform="twitch"):
    return {"time": time, "author": author, "text": text, "platform": platform}


def scan(entries, duration=120, **kwargs):
    return analyze(entries, ChatScan(version=VERSION, **kwargs), duration, Event())


def test_two_viewers_laugh_across_a_window_boundary_and_delay_never_changes_the_actual_chat_time():
    messages = [chat(11, "Alicja", "KEKW KEKW KEKW"), chat(13, "Ben", "kekw")]
    hit, = scan(messages, offset=2)
    assert hit["signal"] == "Chat laughter"
    assert hit["messages"] == hit["viewers"] == 2
    assert 65 <= hit["score"] <= 100
    assert hit["chat_time"] == 15
    assert hit["time"] == 12
    assert "2" in hit["reason"]
    assert "Alicja" not in str(hit) and "kekw" not in str(hit).lower()


def test_explicit_single_viewer_requests_respect_bounds():
    messages = [chat(1, "A", "!clip"), chat(39, "B", "clip it"), chat(119, "C", "!clip")]
    hits = scan(messages, min_viewers=1, signals=["clip"], offset=1)
    assert [h["time"] for h in hits] == [0, 37]
    assert all(h["score"] >= 65 for h in hits)
    assert scan(messages, signals=["clip"]) == []


@pytest.mark.parametrize("kind,a,b", [
    ("hype", "PogChamp", "JAZDAAA!!!"),
    ("hype", "POGGGG", "PogPog"),
    ("hype", "🔥🔥", "Let's gooooo"),
    ("laughter", "xDDDD", "Hahaha 😂"),
    ("laughter", "KEKWKEKW", "LULW LULW"),
    ("surprise", "Nie wierzę!", "NO WAY"),
    ("surprise", "!!!???", "COOO?!"),
    ("clip", "Klipujcie to!", "!clip"),
])
def test_english_and_polish_reactions_are_selectable_and_do_not_cross_signals(kind, a, b):
    rows = [chat(20, "Ola", a), chat(21, "Kasia", b)]
    hit, = scan(rows, signals=[kind])
    assert hit["score"] >= 65
    assert scan(rows, signals=[other for other in ("clip", "laughter", "surprise", "hype") if other != kind]) == []


def test_custom_matching_is_literal_and_only_complete_words_count():
    rows = [chat(7, "Viewer1", "clock"), chat(7, "Viewer2", "clock"), chat(8, "Viewer3", "x"),
            chat(37, "Viewer4", "ŻÓŁTY   SER!"), chat(38, "Viewer5", "zolty ser"), chat(61, "Viewer6", "W")]
    hit, = scan(rows, signals=["custom"], phrases=["w", ".*", "Żółty ser", "lock"])
    assert hit["chat_time"] == 38
    assert "ser" not in str(hit).casefold()


def test_excludes_known_bots_commands_and_non_twitch_messages():
    rows = [chat(7, "a", "KEKW"), chat(8, "A", "KEKW"), chat(8, "b", "KEKW", "youtube"),
            chat(8, "Nightbot", "KEKW"), chat(8, "StreamElements", "!clip KEKW"),
            chat(8, "c", "!music KEKW"), chat(8, "d", "!lurk")]
    assert scan(rows) == []


def test_author_spam_is_not_more_valuable_than_one_vote():
    rows = [chat(5, "a", "POG"), chat(6, "b", "pog")]
    hit, = scan(rows)
    flood = [chat(5, "a", "POG") for _ in range(600)]
    assert not scan(flood)
    louder, = scan(flood + rows)
    assert louder["score"] == hit["score"] and louder["viewers"] == 2
    assert not scan(flood + rows, min_viewers=3)


def test_busy_channel_scores_a_spike_but_not_constant_traffic():
    steady = [chat(t + .2, str(t), "chatting") for t in range(120)]
    assert not scan(steady, signals=["activity"])
    burst = [chat(63 + n / 100, str(n + 500), "unusual moment") for n in range(30)]
    hit, = scan(steady + burst, signals=["activity"])
    assert hit["signal"] == "Chat spike" and 63 <= hit["chat_time"] <= 69
    assert hit["viewers"] >= 30 and hit["score"] > 65


def test_steady_short_stream_is_not_its_own_activity_spike():
    entries = [chat(t / 2, str(t), "ordinary conversation") for t in range(24)]
    assert scan(entries, duration=12, signals=["activity"]) == []


@pytest.mark.parametrize("duration", [8.03, 12])
def test_short_recording_counts_the_entire_reaction_across_a_six_second_boundary(duration):
    entries = [chat(4, "Ola", "KEKW"), chat(5, "Ben", "KEKW"), chat(6, "Cat", "KEKW"),
               chat(6, "NightBot", "!clip")]
    peak, = scan(entries, duration=duration)
    assert (peak["signal"], peak["viewers"], peak["time"], peak["chat_time"]) == ("Chat laughter", 3, 3, 6)


def test_only_custom_words_treat_other_commands_as_reactions():
    rows = [chat(4, "a", "!song clip it"), chat(5, "b", "!song clip it")]
    assert not scan(rows)
    hit, = scan(rows, signals=["custom"], phrases=["!song"])
    assert hit["signal"] == "Custom chat phrase"


def test_merge_coincident_reactions_keep_distinct_moments_and_allow_negative_offset():
    rows = [chat(1, "aa", "!clip"), chat(15, "a", "KEKW"), chat(16, "b", "lol"),
            chat(17, "c", "PogChamp"), chat(18, "d", "POG"), chat(50, "a", "clip it"), chat(51, "d", "!clip")]
    hits = scan(rows, offset=-2, delay=0)
    assert len(hits) == 2 and 14 <= hits[0]["time"] <= 16 and hits[1]["time"] == 49
    assert scan(rows[::-1], offset=-2, delay=0) == hits


@pytest.mark.parametrize("same_viewers", [False, True])
def test_continuous_clip_requests_keep_later_highlights(same_viewers):
    rows = [chat(t + i * .2, str(i if same_viewers else t + i), "!clip")
            for t in range(0, 90, 5) for i in range(2)]
    hits = scan(rows, duration=90, signals=["clip"], delay=0)
    assert hits[0]["time"] < 6
    assert any(30 <= h["time"] < 55 for h in hits)
    assert hits[-1]["time"] >= 75
    assert len(scan(rows[:4], duration=90, signals=["clip"])) == 1


def test_cancellation_before_and_during_collection():
    stop = Event()
    def rows():
        for n in range(5000):
            if n == 1500:
                stop.set()
            if n == 4000:
                pytest.fail("Still scanning long after cancellation")
            yield chat(n/100, str(n), "pog")
    with pytest.raises(ImportCancelled):
        analyze(rows(), ChatScan(version=VERSION), 120, stop)
    with pytest.raises(ImportCancelled):
        analyze([], ChatScan(version=VERSION), 120, stop)
