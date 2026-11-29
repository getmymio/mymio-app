import unicodedata

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from mymio_heart.training_evaluation import TextEvaluationRequest, compare_transcripts, edit_counts, router


def client():
    application = FastAPI()
    application.include_router(router)
    return TestClient(application)


def test_polish_accents_are_retained_but_unicode_case_and_punctuation_are_normalized():
    expected = "Zażółć gęślą jaźń! Dziękuję."
    actual = unicodedata.normalize("NFD", expected.upper()).replace("!", "?")
    result = compare_transcripts(TextEvaluationRequest(expected=expected, actual=actual, language_id="pl"))
    assert result["source"] == "supplied_transcript"
    assert result["wer"]["rate"] == result["cer"]["rate"] == 0
    without_accents = compare_transcripts(TextEvaluationRequest(expected="gęślą", actual="gesla"))
    assert without_accents["wer"]["substitutions"] == 1
    assert without_accents["cer"]["errors"] == 3


def test_edit_counts_identify_missing_and_added_words_without_capping_rate():
    missing = edit_counts(["jeden", "dwa", "trzy"], ["jeden", "trzy"])
    assert missing == {"errors": 1, "substitutions": 0, "deletions": 1, "insertions": 0, "reference_length": 3, "rate": 1 / 3}
    added = edit_counts(["hej"], ["hej", "tam", "jest", "ktoś"])
    assert added["insertions"] == 3
    assert added["rate"] == 3


def test_empty_heard_transcript_means_every_word_was_missing():
    result = client().post("/api/training/evaluation/text", json={"expected": "Witaj ponownie", "actual": "", "language_id": "pl"})
    assert result.status_code == 200
    assert result.json()["wer"]["rate"] == 1
    assert result.json()["wer"]["deletions"] == 2
    assert result.json()["cer"]["rate"] == 1


@pytest.mark.parametrize("expected,actual", [
    ("Hej, världen!", "hej världen"),
    ("L'été commence.", "L’été commence"),
    ("Das ist schön.", "das ist schön"),
    ("¡Gracias por venir!", "gracias por venir"),
    ("Buongiorno, amico!", "BUONGIORNO AMICO"),
])
def test_european_language_punctuation_does_not_create_false_errors(expected, actual):
    response = client().post("/api/training/evaluation/text", json={"expected": expected, "actual": actual})
    assert response.status_code == 200
    assert response.json()["wer"]["errors"] == response.json()["cer"]["errors"] == 0


@pytest.mark.parametrize("payload", [
    {"expected": "!!!"}, {"expected": "   "}, {"expected": ""}, {"expected": 123},
    {"expected": "hello", "actual": None}, {"expected": "x" * 2001},
    {"expected": "hello", "actual": "x" * 2001},
    {"expected": "hello", "download_model": True}, {"expected": "hello", "language_id": "../pl"},
])
def test_metric_input_is_bounded_and_does_not_accept_model_options(payload):
    assert client().post("/api/training/evaluation/text", json=payload).status_code == 422
