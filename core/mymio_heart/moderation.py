"""One Unicode-preserving moderation pipeline for previews and accepted tips."""
import unicodedata

import regex

from .schemas import ModerationSettings


def validate_patterns(patterns: list[str]) -> None:
    """Validate saved filters before they can affect live donation admission."""
    for pattern in patterns:
        if len(pattern) > 250:
            raise ValueError("Filter patterns can be at most 250 characters.")
        try:
            regex.compile(pattern)
        except regex.error as error:
            raise ValueError(f"Invalid word-filter pattern: {pattern}") from error


def ordinary_text(grapheme: str) -> bool:
    if grapheme.isspace():
        return True
    # Diacritics stay attached to their letters. Keycap emoji must still be
    # explicitly allowed as symbols rather than passing as the digit beneath.
    if "\u20e3" in grapheme:
        return False
    return bool(regex.fullmatch(r"[\p{L}\p{N}\p{M}]+", grapheme) and regex.search(r"[\p{L}\p{N}]", grapheme))


def filtered_text(text: str, settings: ModerationSettings, *, native_speech: bool = False, native_sounds: bool = False) -> str:
    text = unicodedata.normalize("NFC", text)
    if not settings.filtering_enabled:
        if not text.strip():
            raise ValueError("The message is empty.")
        return text
    if settings.special_char_mode != "allow_all":
        from .native_controls import NONVERBAL_TAGS, protected_spans
        controls = protected_spans(text) if native_speech or native_sounds else []
        if native_sounds and not native_speech:
            controls = [(start, end) for start, end in controls if text[start:end] in NONVERBAL_TAGS]
        symbols = {cluster for cluster in regex.findall(r"\X", unicodedata.normalize("NFC", settings.special_characters)) if not ordinary_text(cluster)}
        output = []
        for match in regex.finditer(r"\X", text):
            cluster = match.group()
            control = any(start <= match.start() and match.end() <= end for start, end in controls)
            forbidden = not control and not ordinary_text(cluster) and (cluster in symbols if settings.special_char_mode == "block_list" else cluster not in symbols)
            if forbidden:
                if settings.filter_mode == "reject":
                    raise ValueError("This message contains a symbol blocked by your character rules.")
            else:
                output.append(cluster)
        text = "".join(output)
    # Strip disallowed symbols first, then filter words, so removing a symbol
    # cannot accidentally construct a banned word after the word check.
    for word in settings.banned_words:
        pattern = rf"(?<![\p{{L}}\p{{N}}\p{{M}}_]){regex.escape(word)}(?![\p{{L}}\p{{N}}\p{{M}}_])"
        compiled = regex.compile(pattern, regex.IGNORECASE | regex.FULLCASE)
        if compiled.search(text) and settings.filter_mode == "reject":
            raise ValueError("This message was blocked by your banned words.")
        text = compiled.sub("[filtered]", text)
    for pattern in settings.patterns:
        if len(pattern) > 250:
            raise ValueError("Filter patterns can be at most 250 characters.")
        try:
            compiled = regex.compile(pattern, regex.IGNORECASE)
            matched = compiled.search(text, timeout=0.03)
            if matched and settings.filter_mode == "reject":
                raise ValueError("This message was blocked by your word filter.")
            text = compiled.sub("[filtered]", text, timeout=0.03)
        except TimeoutError as error:
            raise ValueError("A word filter took too long. Simplify the pattern before retrying.") from error
        except regex.error as error:
            raise ValueError("One of your word filters is invalid.") from error
    if not text.strip():
        raise ValueError("The message is empty after filtering.")
    return text
