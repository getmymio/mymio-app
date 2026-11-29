"""Opt-in public reference lookup for time-sensitive persona questions."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import hashlib
from http.client import HTTPException
import re
import threading
import time
import unicodedata
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from weakref import WeakKeyDictionary
import xml.etree.ElementTree as ET


EDITIONS = {'en': ('GB', 'en-GB'), 'pl': ('PL', 'pl'), 'sv': ('SE', 'sv'),
            'fr': ('FR', 'fr'), 'it': ('IT', 'it'), 'es': ('ES', 'es'), 'de': ('DE', 'de')}
MAX_SOURCES = 3
NEWS_CANDIDATES = 16
MAX_BODY = 256 * 1024
LOOKUP_SECONDS = 2.8
BING_LOOKUP_SECONDS = 1.5
LIVE_NEWS_LOOKUP_SECONDS = 8.0
WIKIPEDIA_RESERVE_SECONDS = 1.5
NEWS_PROVIDER = 'bing_news'
CACHE_SECONDS = 300
CACHE_ENTRIES = 64
_cache = WeakKeyDictionary()
_inflight = WeakKeyDictionary()
_cache_lock = threading.Lock()
_requests = threading.BoundedSemaphore(3)
_clock = time.monotonic
_blocked_until = 0.0

# Recognize public news requests without searching ordinary conversation.
# Matching ignores accents, but the public query preserves the viewer's language.
_ASK = re.compile(
    r"^(?:(?:please\s+)?(?:can\s+you\s+)?(?:tell\s+me|check|look\s+up)\s+|"
    r"(?:prosze\s+)?(?:powiedz\s+mi|sprawdz)\s+)?"
    r"(?:who|what|which|when|where|why|how|did|has|is|are|kto|co|ile|jaki\w*|ktor\w*|kiedy|gdzie|dlaczego|czemu|jak|czy|"
    r"vem|vad|vilke[nt]|vilka|nar|var|varfor|hur|ar|qui|quoi|quel\w*|quand|ou|pourquoi|comment|est-ce|"
    r"chi|che|quale|quali|quando|dove|perche|come|quien(?:es)?|que|cual(?:es)?|cuando|donde|por que|como|"
    r"wer|was|welch\w*|wann|wo|warum|wie|ist|hat)\b"
)
_NEWS_REQUEST = re.compile(
    r"^(?:please\s+)?(?:find me|give me|tell me|show me|summarize|look up|check|znajdz(?: mi)?|podaj|podsumuj|sprawdz|"
    r"donne-moi|resume|riassumi|dimmi|dame|zeig mir|fass|sammanfatta|beratta)\s+"
    r".{0,70}\b(?:latest|newest|recent|najnowsz\w*|ostatni\w*|senaste|dernier\w*|ultim\w*|neueste\w*)\b"
)
_HEADLINE_REQUEST = re.compile(
    r"^(?:(?:latest|newest|(?:most\s+)?recent)\s+(?:news|headlines|updates)|najnowsz\w*\s+(?:wiadomosci|informacje|aktualnosci)|"
    r"senaste\s+nyheter\w*|dernier\w*\s+nouvelles|ultim\w*\s+(?:notizie|noticias)|neueste\w*\s+nachrichten)\b"
)
_DIRECT_NEWS = re.compile(
    r"^(?:(?:please\s+)?(?:any\s+|search\s+(?:the\s+)?|find\s+(?:me\s+)?)?(?:news|headlines|updates)\s+(?:on|about|from|for)|"
    r"(?:(?:jakies|daj(?:\s+mi)?|poszukaj)\s+)?(?:wiesci|newsy|wiadomosci|aktualnosci)\s+(?:o|na\s+temat|z)|"
    r"(?:nyheter|uppdateringar)\s+om|(?:nouvelles|actualites)\s+sur|(?:notizie|aggiornamenti)\s+su|"
    r"(?:noticias|novedades)\s+(?:de|sobre)|(?:nachrichten|neuigkeiten)\s+(?:zu|uber))\s+"
)
_EVENT_QUESTION = re.compile(
    r"^(?:(?:any\s+idea\s+)?what(?:'s|\s+is)\s+(?:going\s+on|up)\s+(?:with|at|in)|"
    r"what\s+happened\s+(?:to|with|between|at|in|during)|what\s+are\s+people\s+saying\s+about|"
    r"co\s+sie\s+(?:stalo|dzieje)\s+(?:z|na|w)|(?:o\s+)?co\s+chodzi\s+z|co\s+tam\s+(?:z|u|w)|"
    r"vad\s+hand(?:e|er)\s+(?:med|i)|que\s+s[' ]est-il\s+passe\s+(?:avec|chez|a)|"
    r"cos[' ]e\s+successo\s+(?:a|con)|que\s+(?:paso|pasa)\s+con|was\s+ist\s+(?:los\s+mit|passiert\s+bei))\s+"
)
_OUTCOME_QUESTION = re.compile(
    r"^(?:who\s+won|what\s+(?:is|was)\s+the\s+(?:result|score|schedule)|"
    r"when\s+(?:is|does|will)\s+|where\s+(?:can\s+(?:i|you)\s+watch|to\s+watch)|"
    r"kto\s+wygral|jaki\s+(?:jest|byl)\s+wynik|kiedy\s+(?:jest|startuje|bedzie|zaczyna)|gdzie\s+(?:obejrzec|ogladac)|"
    r"vem\s+vann|qui\s+a\s+gagne|chi\s+ha\s+vinto|quien\s+gano|wer\s+hat\s+gewonnen)\b"
)
_PUBLIC_SUBJECT = re.compile(
    r"\b(?:twitch(?:a|u|em|owi)?|youtube(?:a|u|em|owi)?|riot\s+games|league\s+of\s+legends|"
    r"rift\s+legends|worlds(?:ow|y|ach|ami)?|emea\s+masters|"
    r"formula\s*1|formule\s*1|f1|nasa|olympics|igrzysk\w*\s+olimpijsk\w*|world\s+cup|"
    r"steam\s+(?:next\s+fest|game\s+fest)|bundesliga|premier\s+league|"
    r"(?:australian|french|us)\s+open|wimbledon)\b"
)
_PUBLIC_EVENT = re.compile(
    r"\b(?:election\w*|wybor\w*|eleccion\w*|elezion\w*|wahl\w*|"
    r"tournament\w*|turniej\w*|tournoi\w*|torneo\w*|turnier\w*|turnering\w*|"
    r"qualifier\w*|kwalifikacj\w*|qualification\w*|clasificatori\w*|qualificazion\w*|"
    r"semifinal\w*|polfinal\w*|halbfinal\w*|play[- ]?off\w*|roster\w*|transfer\w*|"
    r"championship\w*|cup|f[yi]nal\w*|"
    r"patch\s+[\d.]+|grand\s+prix|mistrzostw\w*)\b"
)
_OPINION = re.compile(
    r"^(?:what\s+do\s+you\s+think\s+(?:about|of|on)|what(?:'s|\s+(?:is|are))\s+your\s+(?:opinions?|thoughts?)\s+(?:about|of|on)|"
    r"co\s+(?:sadzisz|myslisz)\s+(?:na\s+temat|o)|jakie\s+masz\s+zdanie\s+(?:na\s+temat|o)|jak\s+oceniasz|"
    r"vad\s+tycker\s+du\s+om|que\s+penses-tu\s+(?:de|du|des)|qu[' ]est-ce\s+que\s+tu\s+penses\s+(?:de|du|des)|"
    r"che\s+ne\s+pensi\s+(?:di|del|della)|que\s+opinas\s+(?:de|del|sobre)|was\s+haltst\s+du\s+von)\s+"
)
_REFERENCE_OPINION = re.compile(r"(?:what do you think|thoughts|co o tym (?:sadzisz|myslisz)|jak to oceniasz)\b")
_DISPUTE = re.compile(
    r"\b(?:dram(?:a|y|ie|e|en|as|at)|controvers\w*|skandal\w*|scandal\w*|escandal\w*|"
    r"afer\w*|querell\w*|polemi(?:c|qu)\w*|kontrovers\w*|zwist\w*|feud\w*|disput\w*|tvist\w*|streit\w*|konflikt\w*)\b"
)
_DISPUTE_CONTEXT = re.compile(
    r"\b(?:esport\w*|e-sport\w*|politic\w*|politycz\w*|politisk\w*|politiqu\w*|"
    r"twitch|youtube|worlds|turniej\w*|tournament\w*|liga|league|studio|stream\w*|"
    r"public\w*|offentlig\w*|offentlich\w*|gobierno|regier\w*|riksdag\w*|parlament\w*)\b"
)
_BETWEEN = re.compile(r"\b(?:between|(?:po)?mi[ęe]dzy|mellan|entre|fra|tra|zwischen)\b", re.IGNORECASE)
_PARTIES = re.compile(r"\b(?:and|i|a|och|et|e|y|und|oraz)\b", re.IGNORECASE)
_LOCAL_CONTEXT = re.compile(r"\b(?:private|group chat|at school|in class|classmate\w*|roommate\w*|colleague\w*|"
                            r"prywatn\w*|klasow\w*|w szkole|w klasie|z pracy)\b")
_HISTORICAL_YEAR = re.compile(r'\b(?:19|20)\d{2}\b')
_RECENT = re.compile(
    r"\b(?:latest|newest|up[-\s]to[-\s]date|current(?:ly)?|today|yesterday|tomorrow|tonight|now|recent(?:ly)?|this\s+(?:week|month|year|season)|as\s+of|"
    r"najnowsz\w*|obecn\w*|aktualn\w*|dzis(?:iaj)?|wczoraj|jutro|teraz|ostatnio|w\s+tym\s+roku|"
    r"senaste|aktuell\w*|nuvarande|idag|igar|imorgon|just\s+nu|i\s+ar|"
    r"actuel\w*|aujourd'hui|hier|demain|maintenant|dernier\w*|cette\s+annee|"
    r"attual\w*|oggi|ieri|domani|adesso|ultim\w*|quest'anno|"
    r"actual(?:mente)?|hoy|ayer|manana|ahora|reciente\w*|este\s+ano|"
    r"derzeitig\w*|derzeit|gegenwartig\w*|heute|gestern|morgen|jetzt|neueste\w*|dieses\s+jahr)\b"
)
_OFFICE = re.compile(
    r"^(?:who\s+is|kto\s+jest|vem\s+ar|qui\s+est|chi\s+e|quien\s+es|wer\s+ist)\b"
    r".{1,65}\b(?:president\w*|prezydent\w*|premier\w*|prime\s+minister|statsminister|"
    r"premier\s+ministre|ministro\w*|bundeskanzler\w*)\b"
)
_BACKGROUND = re.compile(
    r"^(?:who\s+(?:is|was)|what\s+(?:is|are|was)|define|explain\s+the\s+(?:term|concept)|"
    r"kim\s+(?:jest|byl[ao]?)|czym\s+(?:jest|byl[ao]?)|co\s+to(?:\s+jest)?|co\s+oznacza|"
    r"zdefiniuj|wyjasnij\s+(?:pojecie|termin)|"
    r"vem\s+(?:ar|var)|vad\s+(?:ar|var|betyder)|definiera|"
    r"qui\s+(?:est|etait)|qu'est-ce\s+que|que\s+signifie|definis|"
    r"chi\s+(?:e|era|fu)|(?:che\s+)?cos'e|cosa\s+(?:e|significa)|definisci|"
    r"quien\s+(?:es|era|fue)|que\s+(?:es|significa)|"
    r"wer\s+(?:ist|war)|was\s+(?:ist|war|bedeutet)|definiere)\s+"
)
_PRIVATE = re.compile(
    r"@|\b(?:https?|ftp|file|data|smb|ssh)\s*:|www\.|\b[\w.-]+\.(?:com|org|net|edu|gov|io|pl|de|fr|it|se|es|tv|"
    r"uk|dev|app|test|local|biz|ai|gg)\b|"
    r"\b\d{7,}\b|\b\d{3}[ .-]\d{3}[ .-]\d{3,4}\b|(?<!\w)\+\d(?:[ .()-]*\d){6,}|"
    r"\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[a-f0-9]{24,}\b|"
    r"\b(?:address|password|api\s+key|token|email|e-mail|phone|social\s+security|pesel|haslo|adres|"
    r"telefono|correo|clave|adresse|mot\s+de\s+passe|passwort|telefon|losenord|indirizzo)\b"
)
_PERSONAL = re.compile(
    r"\b(?:my|you|your|we|our|ty|ciebie|tobie|moj\w*|twoj\w*|nasz\w*|wasz\w*|mitt|min|din|ditt|mon|ton|notre|votre|"
    r"mna|mnie|nami|mio|mia|tuo|tua|nuestro|mi|mein\w*|dein\w*|unser\w*)\b"
)
_LEADING_TAG = re.compile(r'^\s*(?:\[(?:q|question)\]|#question\b|!ask\b)\s*', re.IGNORECASE)
_POLITE = re.compile(
    r"^(?:(?:please\s+)?(?:can\s+you\s+)?(?:find\s+me|tell\s+me|check|look\s+up)|"
    r"(?:prosze\s+)?(?:znajdz(?:\s+mi)?|powiedz\s+mi|sprawdz))\s+")
_WORD = re.compile(r"[^\W_]+(?:['-][^\W_]+)*", re.UNICODE)
_POLISH_ENDINGS = re.compile(r'(?:owi|ami|ach|iego|ego|em|om|ie|ow|ze|a|u|y)$')


def public_term_forms(term, language):
    forms = {term}
    if language == 'pl':
        stem = _POLISH_ENDINGS.sub('', term)
        if len(stem) >= 5:
            forms.add(stem)
        if term.endswith('ier') and len(term) >= 7:
            forms.add(term[:-3] + 'r')
    return forms
_SEGMENT_BOUNDARY = re.compile(r'"[^"]*"|“[^”]*”|«[^»]*»|„[^”]*”|‘[^’]*’|(?<=[?!])\s+|[;\r\n]')
_ARTICLE_PATH = re.compile(r'/rss/articles/[A-Za-z0-9_-]{8,2048}\Z')
_UNSAFE_XML = re.compile(r'<!\s*(?:DOCTYPE|ENTITY)\b', re.IGNORECASE)
_YEAR = re.compile(r'\b20\d{2}\b')
_SPOKEN_MARKER = re.compile(
    r'\[/?(?:INST|SYS|THINK)\]|<\|[A-Za-z0-9_]{1,60}\|>|<<\/?SYS>>|</?(?:public_reference_data|think)>', re.IGNORECASE)
_FEED_LINK_OR_CUE = re.compile(r'https?://\S+|www\.\S+|\[/?[a-z][a-z0-9_-]{0,40}\]', re.IGNORECASE)
_SEARCH_FILLER = frozenset('''who what which when where how did has have is are was were won wins the a an of on in to for by with at and or
    what's who's it why does do find tell check please you give me show summarize look up latest newest up-to-date most current currently now recent recently today this as about regarding
    news newsworthy headlines update updates between involving
    kto co ile jaki jaka jakie ktory ktora ktore kiedy gdzie jak czy to jest sa byl byla wygral wygrala wygralo w we na po i oraz
    znajdz mi podaj podsumuj sprawdz informacje informacja informacjach wiadomosci aktualnosci naglowki o miedzy pomiedzy
    teraz aktualny aktualna aktualne aktualnie obecnie dzis dzisiaj najnowszy najnowsza najnowsze
    vem vad vilken vilket vilka nar var hur ar den det de och i av for senaste vann nyheter nyheterna mellan
    qui quoi quel quelle quels quelles quand ou comment est sont le la les l de du des en et actuel actuellement gagne remporte nouvelles
    chi che quale quali quando dove come e il lo gli la le dei di nel in attuale ultima ultimo vinto notizie novita su fra tra
    quien que cual cuales cuando donde como es el la los las de del en y actual actualmente ultima ultimo gano noticia noticias sobre entre
    wer was welche welcher welches wann wo wie ist sind die der das im in und fur aktuell derzeit neueste gewonnen nachrichten zur zwischen'''.split())
_ESPORT_QUALIFIER = re.compile(r'e-?sport\w*')
_FORMULA_ONE = re.compile(r'\bformul[ae]\s*(?:one|1)\b')


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_opener = build_opener(_NoRedirect())


class _BoundedFeed(ET.TreeBuilder):
    def __init__(self):
        super().__init__()
        self.depth = self.elements = 0

    def start(self, tag, attrs):
        self.depth += 1
        self.elements += 1
        if self.depth > 16 or self.elements > 2500:
            raise ValueError('The news feed exceeds its XML structure limits.')
        return super().start(tag, attrs)

    def end(self, tag):
        self.depth -= 1
        return super().end(tag)


def _now():
    return datetime.now(timezone.utc)


def _fold(text):
    plain = unicodedata.normalize('NFKD', text.casefold()).replace('ł', 'l').replace('’', "'")
    return ''.join(char for char in plain if not unicodedata.combining(char))


def _segments(text):
    start = 0
    for match in _SEGMENT_BOUNDARY.finditer(text):
        if not match[0].startswith(('"', '“', '«', '„', '‘')):
            yield text[start:match.start()]
            start = match.end()
    yield text[start:]


def _public_dispute(topic, original, now):
    if not _DISPUTE.search(topic):
        return False
    years = [int(year) for year in _HISTORICAL_YEAR.findall(topic)]
    if years and max(years) < now.year - 1:
        return False
    if _DISPUTE_CONTEXT.search(topic):
        return True
    # A named dispute can be a public event even when it lacks a category
    # word. Require two named participants rather than matching casual drama.
    between = _BETWEEN.search(original)
    if not between:
        return False
    sides = _PARTIES.split(original[between.end():], maxsplit=1)
    return len(sides) == 2 and all(any(word[0].isupper() for word in _WORD.findall(side)) for side in sides)


def _untag(text):
    return _LEADING_TAG.sub('', unicodedata.normalize('NFKC', text).strip(), count=1)


def _public_event(topic, original, prefix, now):
    years = [int(year) for year in _HISTORICAL_YEAR.findall(topic)]
    if years and max(years) < now.year - 1:
        return False
    if _PUBLIC_SUBJECT.search(topic):
        return True
    # A competition, transfer or election needs a named subject. Generic
    # explanations and an event at the viewer's school stay in local chat.
    words = _WORD.findall(original)[len(_WORD.findall(prefix[0])):]
    return bool(_PUBLIC_EVENT.search(topic) and any(word[0].isupper() for word in words))


def _news_question(text, now):
    # Extract the first standalone question about a fresh fact. Never append
    # neighbouring sentences to a search query, even when the reply uses them.
    for segment in _segments(text[:1200]):
        segment = segment.strip().lstrip('¿').strip()
        normalized = _fold(segment)
        years = [int(year) for year in _YEAR.findall(normalized)]
        recent_year = any(now.year - 1 <= year <= now.year + 2 for year in years)
        opinion = _OPINION.match(normalized)
        topic = normalized[opinion.end():] if opinion else normalized
        event_question = _EVENT_QUESTION.match(normalized)
        outcome_question = _OUTCOME_QUESTION.match(normalized)
        ask = _ASK.match(normalized)
        if (_HEADLINE_REQUEST.match(normalized) or _NEWS_REQUEST.match(normalized) or _DIRECT_NEWS.match(normalized)
                or ((opinion or event_question or ask) and (_RECENT.search(topic) or _OFFICE.search(topic)
                    or recent_year or _public_dispute(topic, segment, now)))
                or ((event_question or outcome_question) and _public_event(topic, segment, event_question or outcome_question, now))):
            return segment, opinion
    return None, None


def is_news_opinion(text: str, *, explicit_reference: bool = False) -> bool:
    """Identify opinion requests that need current facts first."""
    text = _untag(text)
    if explicit_reference:
        for segment in _segments(text[:1200]):
            normalized = _fold(segment.strip().lstrip('¿').rstrip('?.!'))
            if _OPINION.match(normalized + ' ') or _REFERENCE_OPINION.match(normalized):
                return True
        return False
    _, opinion = _news_question(text, _now())
    return opinion is not None


def is_news_request(text: str) -> bool:
    """Recognize untagged news wording even without ending punctuation."""
    question, _ = _news_question(_untag(text), _now())
    return question is not None


def _lookup_safe(text):
    return (len(text) <= 500 and not _PRIVATE.search(_fold(text))
            and not any(unicodedata.category(char) in {'Cf', 'Cs'} for char in text))


def _background_query(text):
    """Extract an encyclopedia topic from a short who/what/definition question."""
    text = _untag(text)
    question = next(_segments(text)).strip().lstrip('¿').strip().replace('’', "'")
    normalized = _fold(question)
    prefix = _BACKGROUND.match(normalized)
    if not prefix or not _lookup_safe(text) or _LOCAL_CONTEXT.search(normalized):
        return None
    words = _WORD.findall(question)[len(_WORD.findall(prefix[0])):]
    query = ' '.join(words)
    topic = _fold(query)
    if (not 3 <= len(query) <= 128 or not 1 <= len(words) <= 10
            or _PERSONAL.search(topic) or _DISPUTE.search(topic) or _RECENT.search(topic)):
        return None
    return query


def is_background_request(text: str) -> bool:
    return _background_query(text) is not None


def _public_query(text, now):
    """Return (asks for a current fact, public search terms or None)."""
    text = _untag(text)
    question, opinion = _news_question(text, now)
    if not question:
        return False, None
    if not _lookup_safe(text):
        return True, None
    normalized = _fold(question)
    prefix = (opinion or _DIRECT_NEWS.match(normalized) or _EVENT_QUESTION.match(normalized)
              or _OUTCOME_QUESTION.match(normalized) or _POLITE.match(normalized))
    # A non-ASCII prefix may occupy a different folded length. Match
    # through token counts so the first public term is never truncated.
    count = len(_WORD.findall(prefix[0])) if prefix else 0
    words = _WORD.findall(question)[count:]
    if _PERSONAL.search(' '.join(map(_fold, words))) or _LOCAL_CONTEXT.search(normalized):
        return True, None
    terms = []
    for word in words:
        folded = _fold(word)
        if (len(word) > 1 or word.isdecimal()) and folded not in _SEARCH_FILLER and not _RECENT.fullmatch(folded):
            terms.append(word)
    query = ' '.join(terms[:10])
    return True, query if 3 <= len(query) <= 128 else None


def _timestamp(value):
    if not isinstance(value, str) or len(value) > 35:
        return None
    try:
        date = parsedate_to_datetime(value)
        return date.astimezone(timezone.utc).isoformat() if date.tzinfo else None
    except (TypeError, ValueError, OverflowError):
        return None


def _article_link(value):
    if not isinstance(value, str) or len(value) > 2200 or any(char.isspace() for char in value):
        return None
    try:
        url = urlsplit(value)
    except ValueError:
        return None
    if url.scheme != 'https' or url.netloc != 'news.google.com' or not _ARTICLE_PATH.fullmatch(url.path):
        return None
    # The feed may use a display hint. Rebuild only the allowlisted article
    # address and never resolve or follow it on the server.
    return 'https://news.google.com' + url.path


def _feed_text(value, limit):
    clean = ''.join(char for char in value if char.isspace() or unicodedata.category(char) not in {'Cc', 'Cf', 'Cs'})
    return ' '.join(clean.split())[:limit]


def _feed_sources(data, *, limit=MAX_SOURCES):
    xml = data.decode('utf-8-sig')
    if _UNSAFE_XML.search(xml):
        raise ValueError('The news feed has unsupported declarations.')
    try:
        root = ET.fromstring(xml, parser=ET.XMLParser(target=_BoundedFeed()))
    except (ET.ParseError, LookupError) as error:
        raise ValueError('The news service returned an invalid feed.') from error
    channel = root.find('channel') if root.tag == 'rss' else None
    if channel is None:
        raise ValueError('The news service returned an invalid feed.')
    sources = []
    titles, links = set(), set()
    for item in channel.iterfind('item'):
        url = _article_link(item.findtext('link'))
        date = _timestamp(item.findtext('pubDate'))
        publisher = _feed_text(item.findtext('source', ''), 80)
        title = _feed_text(item.findtext('title', ''), 300)
        if publisher:
            title = title.removesuffix(' - ' + publisher)
        title = title.strip()[:220]
        if not url or not date or not title or title.casefold() in titles or url in links:
            continue
        links.add(url)
        titles.add(title.casefold())
        sources.append({'title': title, 'url': url, 'published_at': date, 'publisher': publisher or 'Google News'})
        if len(sources) >= limit:
            break
    return sources


def _news_words(text):
    return [word.removesuffix("'s") for word in _WORD.findall(_FORMULA_ONE.sub('f1', _fold(text)))]


def _rank_news_sources(sources, query, language, now):
    query_words = set(_news_words(query)) - _SEARCH_FILLER
    dispute = any(_DISPUTE.fullmatch(word) for word in query_words)
    if dispute:
        query_words = {word for word in query_words if not _DISPUTE.fullmatch(word) and not _ESPORT_QUALIFIER.fullmatch(word)}
    if not query_words:
        return []

    expected = [public_term_forms(word, language) for word in query_words]
    required = len(expected) if dispute or len(expected) <= 3 else (2 * len(expected) + 2) // 3
    numbers = {word for word in query_words if word.isdecimal()}
    oldest = now - timedelta(days=30 if _YEAR.search(query) else 7)
    ranked = []
    for source in sources[:NEWS_CANDIDATES]:
        try:
            published = datetime.fromisoformat(source['published_at'])
        except (KeyError, TypeError, ValueError):
            continue
        if published.tzinfo is None or not oldest <= published <= now:
            continue
        title = _spoken_feed_text(source.get('title', ''), 220)
        excerpt = _spoken_feed_text(source.get('excerpt', ''), 260)
        title_words = _news_words(title)
        excerpt_words = _news_words(excerpt)
        if not numbers.issubset(set(title_words) | set(excerpt_words)):
            continue
        title_forms = {form for word in title_words for form in public_term_forms(word, language)}
        context_forms = title_forms | {form for word in excerpt_words for form in public_term_forms(word, language)}
        covered = sum(bool(forms & context_forms) for forms in expected)
        in_title = sum(bool(forms & title_forms) for forms in expected)
        if covered < required or in_title == 0:
            continue
        if dispute and len(expected) == 1 and not _DISPUTE.search(_fold(f'{title} {excerpt}')):
            continue
        ranked.append(((covered, in_title, published), tuple(title_words), source))

    result, titles = [], set()
    for _, title, source in sorted(ranked, key=lambda row: row[0], reverse=True):
        if title not in titles:
            titles.add(title)
            result.append(source)
        if len(result) >= MAX_SOURCES:
            break
    return result


def _fetch_google_sources(language, query, *, timeout=LOOKUP_SECONDS):
    global _blocked_until

    if language not in EDITIONS or not _requests.acquire(blocking=False):
        raise ValueError('The news service is busy.')
    try:
        with _cache_lock:
            if _clock() < _blocked_until:
                raise ValueError('The reference service asked us to pause.')
        # Only this fixed host receives the short topic. Never fetch publisher
        # pages, feed-provided URLs, images or article bodies.
        country, locale = EDITIONS[language]
        span = '30d' if _YEAR.search(query) else '7d'
        params = {'q': f'{query} when:{span}', 'hl': locale, 'gl': country, 'ceid': f'{country}:{language}'}
        url = 'https://news.google.com/rss/search?' + urlencode(params)
        request = Request(url, headers={'Accept': 'application/rss+xml, application/xml', 'Accept-Encoding': 'identity',
                                       'User-Agent': 'Mymio/0.1 (local persona news lookup)'})
        deadline = _clock() + timeout
        with _opener.open(request, timeout=timeout) as response:
            data = bytearray()
            while True:
                if _clock() >= deadline:
                    raise TimeoutError('Reference lookup timed out.')
                chunk = response.read1(min(8192, MAX_BODY + 1 - len(data)))
                if not chunk:
                    break
                data.extend(chunk)
                if len(data) > MAX_BODY:
                    raise ValueError('Reference response exceeded its size limit.')
        return _feed_sources(data, limit=NEWS_CANDIDATES)
    except HTTPError as error:
        if error.code == 429:
            retry_after = error.headers.get('Retry-After', '') if error.headers else ''
            try:
                delay = int(retry_after) if retry_after.isdecimal() else (parsedate_to_datetime(retry_after) - _now()).total_seconds()
            except (TypeError, ValueError, OverflowError):
                delay = 30
            with _cache_lock:
                _blocked_until = max(_blocked_until, _clock() + max(0, delay))
        raise
    finally:
        _requests.release()


def _fetch_sources(language, query, *, attempts):
    from .bing_news import fetch_sources

    deadline = _clock() + LOOKUP_SECONDS
    attempts.append(NEWS_PROVIDER)
    try:
        sources = fetch_sources(language, query, timeout=min(BING_LOOKUP_SECONDS, deadline - _clock()))
    except (OSError, HTTPException, ValueError, RecursionError):
        sources = []
    sources = _rank_news_sources(sources, query, language, _now())
    if sources:
        return sources
    remaining = deadline - _clock()
    if remaining <= 0:
        raise TimeoutError('The news search exceeded its time limit.')
    attempts.append('google_news')
    google = _fetch_google_sources(language, query, timeout=remaining)
    return [{**source, 'provider': 'google_news'} for source in _rank_news_sources(google, query, language, _now())]


def _fetch_references(links, attempts, *, deadline):
    from .persona_public_sources import fetch_reference, reference_provider

    sources = []
    failed = 0
    for index, url in enumerate(links):
        remaining = min(LOOKUP_SECONDS, deadline - _clock()) / (len(links) - index)
        if remaining <= 0:
            break
        provider = reference_provider(url)
        if provider and provider not in attempts:
            attempts.append(provider)
        try:
            records = fetch_reference(url, timeout=remaining)
        except (OSError, HTTPException, ValueError, RecursionError):
            failed += 1
            continue
        capacity = MAX_SOURCES - len(sources) - (len(links) - index - 1)
        sources.extend(records[:capacity])
        if len(sources) >= MAX_SOURCES:
            break
    if failed == len(links):
        raise ValueError('The public reference could not be read.')
    return sources[:MAX_SOURCES]


def video_search_available(store):
    from .persona_video_search import available

    return available(store)


def _result(status, *, requested, date, checked_at=None, sources=None):
    sources = sources or []
    provider = sources[0].get('provider') if sources else None
    return {'status': status, 'requested': requested, 'date': date, 'checked_at': checked_at, 'sources': sources,
            **({'provider': provider} if provider else {})}


@dataclass
class _LookupFlight:
    task: asyncio.Task
    readers: int = 0


async def lookup(store, text, language, *, enabled, private=False, references=()):
    """Check short public questions only when the operator enabled lookup."""
    now = _now()
    date = now.date().isoformat()
    if private:
        from .persona_public_sources import references as find_references

        links = tuple(references) or find_references(text)
    else:
        links = ()
    requested, query = (True, None) if links else _public_query(text, now)
    background = False
    if not requested:
        query = _background_query(text)
        background = requested = query is not None
    metadata = {'kind': 'background'} if background else {}
    if not requested:
        return _result('not_requested', requested=False, date=date)
    if not enabled:
        return {**_result('off', requested=True, date=date), 'explicit_reference': bool(links), **metadata}
    if (query is None and not links) or language not in EDITIONS:
        return {**_result('skipped', requested=True, date=date), **metadata}

    owner = getattr(store, 'runtime_owner', store)
    key_text = '\x1e'.join(links) if links else query.casefold()
    query_key = hashlib.sha256(key_text.encode('utf-8')).digest()
    # Private tests and on-air replies have separate lookup caches.
    news_search = not links and not background
    video_fallback = news_search and video_search_available(owner)
    key = (language, query_key, private, video_fallback, background)
    loop = asyncio.get_running_loop()
    flight_key = (loop, key)

    async def fetch_and_cache():
        result, ttl = await _lookup_sources(owner, language, query, links=links, now=now, private=private,
                                           background=background, video_fallback=video_fallback)
        with _cache_lock:
            memory[key] = (_clock() + ttl, deepcopy(result))
            memory.move_to_end(key)
            while len(memory) > CACHE_ENTRIES:
                memory.popitem(last=False)
        return result

    with _cache_lock:
        memory = _cache.setdefault(owner, OrderedDict())
        current = _clock()
        for expired in [item for item, (expires, _) in memory.items() if expires <= current]:
            del memory[expired]
        cached = memory.get(key)
        if cached:
            memory.move_to_end(key)
            return {**deepcopy(cached[1]), 'date': date}
        flights = _inflight.setdefault(owner, {})
        flight = flights.get(flight_key)
        if flight is None:
            flight = flights[flight_key] = _LookupFlight(loop.create_task(fetch_and_cache()))
        flight.readers += 1

    try:
        return {**deepcopy(await asyncio.shield(flight.task)), 'date': date}
    finally:
        with _cache_lock:
            flight.readers -= 1
            if not flight.readers:
                flights.pop(flight_key, None)
                if not flight.task.done():
                    flight.task.cancel()


async def _lookup_sources(owner, language, query, *, links, now, private, background, video_fallback):
    news_search = not links and not background
    attempts = []
    started = _clock()
    deadline = started + LIVE_NEWS_LOOKUP_SECONDS if news_search and not private else float('inf')
    try:
        if background:
            from .wikipedia import fetch_sources

            attempts.append('wikipedia')
            worker = asyncio.to_thread(fetch_sources, language, query, timeout=LOOKUP_SECONDS)
        elif links:
            worker = asyncio.to_thread(_fetch_references, links, attempts, deadline=started + LOOKUP_SECONDS)
        else:
            worker = asyncio.to_thread(_fetch_sources, language, query, attempts=attempts)
        sources = await asyncio.wait_for(worker, timeout=LOOKUP_SECONDS)
        status, ttl = ('matched' if sources else 'no_sources'), CACHE_SECONDS
    except (OSError, HTTPException, ValueError, RecursionError):
        sources, status, ttl = [], 'unavailable', 20
    if not sources and video_fallback:
        from . import persona_video_search

        # Preserve time for the final background lookup even on a slow video search.
        video_seconds = min(persona_video_search.LOOKUP_SECONDS, deadline - _clock() - WIKIPEDIA_RESERVE_SECONDS)
        if video_seconds > 0:
            attempts.append('youtube')
            try:
                sources = await asyncio.wait_for(
                    asyncio.to_thread(persona_video_search.search, owner, language, query, now=now, timeout=video_seconds),
                    timeout=min(video_seconds + .5, deadline - _clock() - WIKIPEDIA_RESERVE_SECONDS),
                )
                status, ttl = ('matched' if sources else 'no_sources'), CACHE_SECONDS
            except (OSError, ValueError, RecursionError):
                ttl = 20
    wiki_seconds = min(LOOKUP_SECONDS, deadline - _clock())
    if not sources and news_search and wiki_seconds > 0:
        from .wikipedia import fetch_sources

        attempts.append('wikipedia')
        try:
            sources = await asyncio.wait_for(
                asyncio.to_thread(fetch_sources, language, query, timeout=wiki_seconds),
                timeout=wiki_seconds,
            )
            status, ttl = ('matched' if sources else 'no_sources'), CACHE_SECONDS
        except (OSError, HTTPException, ValueError, RecursionError):
            ttl = 20
    result = _result(status, requested=True, date=now.date().isoformat(), checked_at=_now().isoformat(), sources=sources)
    result.update(lookup_ms=round((_clock() - started) * 1000), attempted_providers=attempts.copy(),
                  explicit_reference=bool(links), **({'kind': 'background'} if background else {}))
    return result, ttl


def public_sources(result):
    keys = ('title', 'url', 'published_at', 'publisher', 'provider', 'excerpt')
    return {'status': result['status'], 'checked_at': result['checked_at'],
            'sources': [{key: row[key] for key in keys
                         if key in row and not (row.get('provider') == 'x' and key == 'excerpt')}
                        for row in result['sources']],
            **{key: result[key] for key in ('provider', 'kind', 'lookup_ms', 'attempted_providers') if key in result}}


def _spoken_feed_text(value, limit):
    return _feed_text(_FEED_LINK_OR_CUE.sub('', _SPOKEN_MARKER.sub('', value)), limit)
