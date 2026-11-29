"""Small, offline text-accuracy checks for the guided listening comparison.

These are transcript edit metrics, not speaker similarity or naturalness models.
No audio, model downloads, or persistent state are accessed by this endpoint.
"""
from __future__ import annotations

import unicodedata

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field, field_validator


router = APIRouter(prefix="/api/training/evaluation", tags=["Voice evaluation"])


def normalized_words(value: str) -> list[str]:
    """Ignore case/punctuation while keeping meaningful language characters."""
    normalized = unicodedata.normalize("NFC", value).casefold()
    characters = []
    for character in normalized:
        if unicodedata.category(character)[0] in {"L", "M", "N"}:
            characters.append(character)
        elif character not in {"'", "’"}:
            characters.append(" ")
    return "".join(characters).split()


def edit_counts(expected: list[str], actual: list[str]) -> dict[str, int | float]:
    """Levenshtein S/D/I counts with linear memory and bounded caller inputs.

    Equal-cost alignments prefer substitution, then deletion, then insertion.
    The error rate can exceed 1 when the output contains many insertions.
    """
    previous = [(index, 0, 0, index) for index in range(len(actual) + 1)]
    for row, expected_item in enumerate(expected, 1):
        current = [(row, 0, row, 0)]
        for column, actual_item in enumerate(actual, 1):
            if expected_item == actual_item:
                current.append(previous[column - 1])
                continue
            cost, substitutions, deletions, insertions = previous[column - 1]
            substitute = (cost + 1, substitutions + 1, deletions, insertions)
            cost, substitutions, deletions, insertions = previous[column]
            delete = (cost + 1, substitutions, deletions + 1, insertions)
            cost, substitutions, deletions, insertions = current[column - 1]
            insert = (cost + 1, substitutions, deletions, insertions + 1)
            current.append(min((substitute, delete, insert), key=lambda item: item[0]))
        previous = current
    errors, substitutions, deletions, insertions = previous[-1]
    return {"errors": errors, "substitutions": substitutions, "deletions": deletions,
            "insertions": insertions, "reference_length": len(expected),
            "rate": errors / len(expected)}


class TextEvaluationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected: str = Field(min_length=1, max_length=2000, strict=True)
    actual: str = Field(default="", max_length=2000, strict=True)
    language_id: str | None = Field(default=None, pattern=r"^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$", max_length=30)

    @field_validator("expected")
    @classmethod
    def spoken_text(cls, value: str) -> str:
        if not normalized_words(value):
            raise ValueError("Enter the expected spoken words, rather than punctuation alone.")
        return value


def compare_transcripts(payload: TextEvaluationRequest) -> dict:
    expected, actual = normalized_words(payload.expected), normalized_words(payload.actual)
    return {"language_id": payload.language_id, "source": "supplied_transcript",
            "normalization": "Unicode NFC; case and punctuation ignored; accents retained; CER ignores spaces.",
            "normalized_expected": " ".join(expected), "normalized_actual": " ".join(actual),
            "wer": edit_counts(expected, actual),
            "cer": edit_counts(list("".join(expected)), list("".join(actual)))}


@router.post("/text")
def evaluate_text(payload: TextEvaluationRequest):
    return compare_transcripts(payload)
