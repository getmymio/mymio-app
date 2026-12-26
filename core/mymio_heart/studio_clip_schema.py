"""Shared constraints for Clip Farm and the isolated local inference worker."""
import json


MODE = "studio-clips"
MAX_PICKS = 3
MAX_LINES = 64
MAX_TOKENS = 384
TITLE_LIMIT = 84
SEMANTIC_CATEGORIES = {
    "joke": "Jokes", "fun": "Funny moments", "excitement": "Excitement", "sadness": "Sadness",
    "anger": "Anger", "ragequit": "Rage quit", "bait": "Bait and trolling", "jumpscare": "Jump scares",
    "hot_take": "Hot takes", "clutch": "Clutch plays", "reaction": "Reactions", "fail": "Fails",
    "tip": "Tips and tricks", "story": "Stories", "wholesome": "Wholesome moments",
}


def pick_limit(seconds):
    # Tiny models tend to fill the array when given a very short transcript.
    return min(MAX_PICKS, 1 + int(seconds >= 30) + int(seconds >= 65))


def clip_schema(messages):
    """Constrain all generated IDs and categories to the current caption window."""
    payload = json.loads(messages[-1]["content"])
    kinds = payload["categories"]
    rows = payload["captions"]
    if (not isinstance(kinds, list) or not 1 <= len(kinds) <= len(SEMANTIC_CATEGORIES)
            or any(not isinstance(k, str) or k not in SEMANTIC_CATEGORIES for k in kinds)
            or not isinstance(rows, list) or not 1 <= len(rows) <= MAX_LINES):
        raise ValueError("Invalid clip selection window.")
    row = {"type": "integer", "enum": list(range(1, len(rows)+1))}
    fields = {"category": {"type": "string", "enum": kinds},
              "first": row, "peak": row, "last": row,
              "score": {"type": "integer", "enum": list(range(101))},
              "title": {"type": "string", "maxLength": TITLE_LIMIT}}
    clip = {"type": "object", "properties": fields, "required": list(fields), "additionalProperties": False}
    count = payload["limit"]
    if type(count) is not int or not 1 <= count <= MAX_PICKS:
        raise ValueError("Invalid window limit.")
    return {"type": "object", "properties": {"clips": {"type": "array", "items": clip, "maxItems": count}},
            "required": ["clips"], "additionalProperties": False}
