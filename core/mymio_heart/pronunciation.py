"""Bounded, deterministic pronunciation dictionaries and explicit money/clocks.

Only spoken text is prepared. Currency codes/symbols and clock-shaped tokens
are recognized; plain numbers, dates, versions, scores and URLs are not guessed.
The existing num2words cardinal converters supply number names. Unit inflection
is deliberately local: its currency API does not support every requested pair.
"""
from __future__ import annotations

from functools import lru_cache
import re
import unicodedata

import regex

LANGUAGES = ('en', 'pl', 'de', 'fr', 'it', 'sv', 'es')
OPAQUE = regex.compile(r'https?://\S+|www\.\S+|(?<![\p{L}\p{N}_])@[\p{L}\p{N}_]+|\[[^\[\]\r\n]{1,200}\]|\ue000\d+\ue001', regex.IGNORECASE)
# Unit tuples are singular, plural, gender, and optional Polish paucal.
UNITS = {
    'en': {
        'EUR': (('euro', 'euros', 'm'), ('cent', 'cents', 'm')),
        'PLN': (('Polish zloty', 'Polish zlotys', 'm'), ('grosz', 'groszy', 'm')),
        'GBP': (('British pound', 'British pounds', 'm'), ('penny', 'pence', 'm')),
        'USD': (('US dollar', 'US dollars', 'm'), ('cent', 'cents', 'm')),
        'SEK': (('Swedish krona', 'Swedish kronor', 'm'), ('öre', 'öre', 'm')),
    },
    'pl': {
        'EUR': (('euro', 'euro', 'm', 'euro'), ('cent', 'centów', 'm', 'centy')),
        'PLN': (('złoty', 'złotych', 'm', 'złote'), ('grosz', 'groszy', 'm', 'grosze')),
        'GBP': (('funt brytyjski', 'funtów brytyjskich', 'm', 'funty brytyjskie'), ('pens', 'pensów', 'm', 'pensy')),
        'USD': (('dolar amerykański', 'dolarów amerykańskich', 'm', 'dolary amerykańskie'), ('cent', 'centów', 'm', 'centy')),
        'SEK': (('korona szwedzka', 'koron szwedzkich', 'f', 'korony szwedzkie'), ('öre', 'öre', 'n', 'öre')),
    },
    'de': {
        'EUR': (('Euro', 'Euro', 'm'), ('Cent', 'Cent', 'm')),
        'PLN': (('Zloty', 'Zloty', 'm'), ('Grosz', 'Groszy', 'm')),
        'GBP': (('britisches Pfund', 'britische Pfund', 'n'), ('Penny', 'Pence', 'm')),
        'USD': (('US-Dollar', 'US-Dollar', 'm'), ('Cent', 'Cent', 'm')),
        'SEK': (('schwedische Krone', 'schwedische Kronen', 'f'), ('Öre', 'Öre', 'n')),
    },
    'fr': {
        'EUR': (('euro', 'euros', 'm'), ('centime', 'centimes', 'm')),
        'PLN': (('zloty', 'zlotys', 'm'), ('grosz', 'groszy', 'm')),
        'GBP': (('livre sterling', 'livres sterling', 'f'), ('penny', 'pence', 'm')),
        'USD': (('dollar américain', 'dollars américains', 'm'), ('cent', 'cents', 'm')),
        'SEK': (('couronne suédoise', 'couronnes suédoises', 'f'), ('öre', 'öre', 'm')),
    },
    'it': {
        'EUR': (('euro', 'euro', 'm'), ('centesimo', 'centesimi', 'm')),
        'PLN': (('zloty', 'zloty', 'm'), ('grosz', 'groszy', 'm')),
        'GBP': (('sterlina', 'sterline', 'f'), ('penny', 'penny', 'm')),
        'USD': (('dollaro statunitense', 'dollari statunitensi', 'm'), ('centesimo', 'centesimi', 'm')),
        'SEK': (('corona svedese', 'corone svedesi', 'f'), ('öre', 'öre', 'm')),
    },
    'sv': {
        'EUR': (('euro', 'euro', 'm'), ('cent', 'cent', 'm')),
        'PLN': (('polsk zloty', 'polska zloty', 'm'), ('grosz', 'groszy', 'm')),
        'GBP': (('brittiskt pund', 'brittiska pund', 'n'), ('penny', 'pence', 'm')),
        'USD': (('amerikansk dollar', 'amerikanska dollar', 'm'), ('cent', 'cent', 'm')),
        'SEK': (('svensk krona', 'svenska kronor', 'm'), ('öre', 'öre', 'n')),
    },
    'es': {
        'EUR': (('euro', 'euros', 'm'), ('céntimo', 'céntimos', 'm')),
        'PLN': (('zloty', 'zlotys', 'm'), ('grosz', 'groszy', 'm')),
        'GBP': (('libra esterlina', 'libras esterlinas', 'f'), ('penique', 'peniques', 'm')),
        'USD': (('dólar estadounidense', 'dólares estadounidenses', 'm'), ('centavo', 'centavos', 'm')),
        'SEK': (('corona sueca', 'coronas suecas', 'f'), ('öre', 'öre', 'm')),
    },
}
JOIN = dict(zip(LANGUAGES, ('and', 'i', 'und', 'et', 'e', 'och', 'y')))
MINUS = dict(zip(LANGUAGES, ('minus', 'minus', 'minus', 'moins', 'meno', 'minus', 'menos')))
PLUS = dict(zip(LANGUAGES, ('plus', 'plus', 'plus', 'plus', 'più', 'plus', 'más')))
_AMOUNT = r'[+\-\u2212]?(?:\d{1,3}(?:[.,\x20\u00a0\u202f]\d{3})+(?:[.,]\d{1,2})?|\d{1,9}(?:[.,]\d{1,2})?)'
_CURRENCY = r'(?:EUR|PLN|GBP|USD|SEK|zł|kr|€|£|\$)'
MONEY = regex.compile(r'(?<![\p{L}\p{N}_/@.,:+\-\u2212])(?:(?P<sign>[+\-\u2212])?(?P<prefix>'+_CURRENCY+r')\h*(?P<first>'+_AMOUNT+r')|(?P<second>'+_AMOUNT+r')\h*(?P<suffix>'+_CURRENCY+r'))(?![\p{L}\p{N}_/.,:])', regex.IGNORECASE)
CLOCK = regex.compile(r'(?<![\p{L}\p{N}_/.:+\-\u2212])(?P<hour>\d{1,2})(?:(?P<separator>[:h.])(?P<minute>[0-5]\d))?\h*(?P<period>[ap]\.?m\.?)?(?![\p{L}\p{N}_/:.])', regex.IGNORECASE)
_CLOCK_CUES = regex.compile(r'(?:\b(?:at|time|clock|o|godz|godzinie|um|uhr|à|heure|heures|alle|all|ora|kl|klockan|las|la|hora)\.?\s*)$', regex.IGNORECASE)
_NON_CLOCK = regex.compile(r'\b(?:score|scoreline|wynik|wersja|version|resultat|résultat|spielstand|marcador|punteggio|timer|timestamp|duration|czas\s+trwania)\b', regex.IGNORECASE)
_PL_HOURS = ('zerowa', 'pierwsza', 'druga', 'trzecia', 'czwarta', 'piąta', 'szósta', 'siódma', 'ósma', 'dziewiąta', 'dziesiąta', 'jedenasta', 'dwunasta', 'trzynasta', 'czternasta', 'piętnasta', 'szesnasta', 'siedemnasta', 'osiemnasta', 'dziewiętnasta', 'dwudziesta', 'dwudziesta pierwsza', 'dwudziesta druga', 'dwudziesta trzecia')


def normalized_source(text):
    """Canonicalize readable words while keeping URL/mention/protocol bytes."""
    pieces, cursor = [], 0
    for match in OPAQUE.finditer(text):
        pieces.extend((unicodedata.normalize('NFC', text[cursor:match.start()]), match.group()))
        cursor = match.end()
    pieces.append(unicodedata.normalize('NFC', text[cursor:]))
    return ''.join(pieces)


@lru_cache(maxsize=2048)
def number(value, language):
    from num2words import num2words
    return num2words(value, lang=language)


def quantity(value, unit, language):
    singular, plural, gender, *few = unit
    label = singular if value == 1 else few[0] if language == 'pl' and 2 <= value % 10 <= 4 and not 12 <= value % 100 <= 14 else plural
    words = number(value, language)
    if language == 'pl' and gender == 'f':
        words = 'jedna' if value == 1 else re.sub(r'\bdwa$', 'dwie', words)
    elif language == 'de' and value == 1:
        words = 'eine' if gender == 'f' else 'ein'
    elif language == 'fr' and gender == 'f':
        words = re.sub(r'\bun$', 'une', words)
    elif language == 'it' and words.endswith('uno'):
        words = words[:-3] + ('una' if gender == 'f' else 'un')
    elif language == 'sv' and gender != 'n' and words.endswith('ett'):
        words = words[:-3] + 'en'
    elif language == 'es':
        if gender == 'f':
            words = words.replace('cientos', 'cientas')
            words = re.sub(r'uno$', 'una', words)
        else:
            words = re.sub(r'veintiuno$', 'veintiún', words)
            words = re.sub(r'\buno$', 'un', words)
    return words + ' ' + label


def amount_parts(value):
    sign = value[:1] if value[:1] in '+-\u2212' else ''
    value = value[len(sign):]
    sign = '-' if sign == '\u2212' else sign
    if not value or len(value) > 20:
        return None
    compact = re.sub(r'[\u00a0\u202f]', ' ', value)
    separators = [index for index, char in enumerate(compact) if char in '.,']
    fraction, whole = '', compact
    if separators and len(compact)-separators[-1]-1 in (1, 2):
        whole, fraction = compact[:separators[-1]], compact[separators[-1]+1:]
        decimal = compact[separators[-1]]
        if decimal in whole:
            return None
    groups = re.split(r'[ .,]', whole)
    if len(groups) > 1 and (not 1 <= len(groups[0]) <= 3 or any(len(group) != 3 for group in groups[1:])):
        return None
    digits = ''.join(groups)
    if not digits.isascii() or not digits.isdigit() or len(digits) > 9:
        return None
    return sign, int(digits), int(fraction.ljust(2, '0') or '0')


def money_reading(match, language):
    token = match.group('prefix') or match.group('suffix')
    code = {'€': 'EUR', '$': 'USD', '£': 'GBP', 'ZŁ': 'PLN', 'KR': 'SEK'}.get(token.upper(), token.upper())
    if token.casefold() == 'kr' and language != 'sv':
        return None  # kr is not unambiguously SEK outside Swedish.
    parts = amount_parts(match.group('first') or match.group('second'))
    if parts is None:
        return None
    sign, major, minor = parts
    if match.group('sign') and sign:
        return None
    sign = match.group('sign') or sign
    sign = '-' if sign == '\u2212' else sign
    major_unit, minor_unit = UNITS[language][code]
    words = quantity(major, major_unit, language)
    if minor:
        words += ' ' + JOIN[language] + ' ' + quantity(minor, minor_unit, language)
    return ((MINUS[language] if sign == '-' else PLUS[language]) + ' ' if sign else '') + words


def clock_reading(match, language, source):
    hour, minute = int(match.group('hour')), int(match.group('minute') or 0)
    period = (match.group('period') or '').replace('.', '').lower()
    separator = match.group('separator')
    left = source[max(0, match.start()-40):match.start()]
    if _NON_CLOCK.search(left):
        return None
    cue = bool(_CLOCK_CUES.search(left))
    if not separator and not period or separator in ('.', 'h') and not cue and separator != 'h':
        return None
    if not period and (hour > 23 or not separator or len(match.group('hour')) < 2 and not cue):
        return None
    if period and not 1 <= hour <= 12:
        return None
    if period and language != 'en':
        hour = hour % 12 + (12 if period == 'pm' else 0)
    hour_words, minute_words = number(hour, language), number(minute, language)
    if language == 'pl':
        hour_words = _PL_HOURS[hour]
        if regex.search(r'\b(?:o|godzinie)\s*$', left, regex.IGNORECASE):
            hour_words = ' '.join(word[:-1]+'ej' if word.endswith('a') else word for word in hour_words.split())
        return hour_words + ((' zero ' if minute < 10 else ' ') + minute_words if minute else '')
    if language == 'de':
        return ('ein' if hour == 1 else hour_words) + ' Uhr' + (' '+minute_words if minute else '')
    if language == 'fr':
        return ('une' if hour == 1 else hour_words) + (' heure' if hour == 1 else ' heures') + (' '+minute_words if minute else '')
    if language == 'it':
        return ('una' if hour == 1 else hour_words) + (' e '+minute_words if minute else '')
    if language == 'es':
        return ('una' if hour == 1 else hour_words) + (' y '+minute_words if minute else '')
    if language == 'sv':
        return hour_words + ((' noll ' if minute < 10 else ' ')+minute_words if minute else '')
    words = hour_words + ((' oh ' if minute < 10 else ' ')+minute_words if minute else " o'clock")
    return words + (' '+('a m' if period == 'am' else 'p m') if period else '')


def selected_bank_rules(value, language):
    """Global legacy rules win; the first enabled matching-language bank wins."""
    used = {unicodedata.normalize('NFC', row['find']) for row in value.get('replacements', [])}
    selected = []
    for bank in value.get('pronunciation_banks', []):
        if not bank.get('enabled', True) or bank.get('language') != language:
            continue
        for row in bank.get('entries', []):
            term = unicodedata.normalize('NFC', row['find'])
            if term not in used:
                selected.append({**row, 'find': term, 'bank_id': bank['id']})
                used.add(term)
    return selected


def prepare_explicit_reading(text, value, language, protect, changed, warnings=None):
    """Runs after legacy aliases, before punctuation/symbol reading."""
    rules = selected_bank_rules(value, language)
    if not rules and value.get('currency_mode', 'preserve') != 'speak' and value.get('time_mode', 'preserve') != 'speak':
        return text
    normalized = normalized_source(text)
    changed('unicode_normalization', text, normalized)
    text = normalized
    # Opaque tokens are kept literal through later punctuation/symbol passes.
    # User global aliases already ran, preserving their explicit legacy priority.
    text = OPAQUE.sub(lambda match: match.group() if match.group().startswith('\ue000') else protect(match.group(), False), text)
    if rules:
        rules.sort(key=lambda row: len(row['find']), reverse=True)
        expressions = []
        for index, row in enumerate(rules):
            term = row['find']
            left = r'(?<![\p{L}\p{N}_])' if regex.match(r'[\p{L}\p{N}_]', term[0]) else ''
            right = r'(?![\p{L}\p{N}_])' if regex.match(r'[\p{L}\p{N}_]', term[-1]) else ''
            expressions.append(f'(?P<bank{index}>'+left+regex.escape(term)+right+')')
        protected = [match.span() for match in OPAQUE.finditer(text)]
        def alias(match):
            if any(start <= match.start() < end for start, end in protected):
                return match.group()
            row = rules[int(match.lastgroup[4:])]
            changed('pronunciation_bank', match.group(), row['replace'])
            adjacent_word = (match.start() > 0 and regex.match(r'[\p{L}\p{N}_]', text[match.start()-1])
                or match.end() < len(text) and regex.match(r'[\p{L}\p{N}_]', text[match.end()]))
            return protect(row['replace'], bool(row['replace'] and adjacent_word))
        text = regex.sub('|'.join(expressions), alias, text)
    for kind, pattern, converter in [('currency', MONEY, lambda match, source: money_reading(match, language)),
                                      ('clock_time', CLOCK, lambda match, source: clock_reading(match, language, source))]:
        if value.get('currency_mode' if kind == 'currency' else 'time_mode', 'preserve') != 'speak':
            continue
        source = text
        opaque = [match.span() for match in OPAQUE.finditer(source)]
        def expand(match):
            if any(start < match.end() and match.start() < end for start, end in opaque):
                return match.group()
            try:
                replacement = converter(match, source)
            except ImportError:
                message = 'Number reading is unavailable; the written value was kept. Run Setup / repair to restore its language package.'
                if warnings is not None and message not in warnings:
                    warnings.append(message)
                return match.group()
            except (NotImplementedError, ValueError, OverflowError):
                return match.group()
            if replacement is None:
                return match.group()
            changed(kind, match.group(), replacement)
            return protect(replacement, False)
        text = pattern.sub(expand, source)
    return text
