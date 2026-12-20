"""Exact-text phrase grouping and explicit punctuation cues for speech delivery."""
import math
import re
from .native_controls import mask_controls

MAX_GROUPS = 24
DEFAULT_GROUPS = 12
_CLAUSE = re.compile(r'(?:\.{3,}|…+|[!?！？]+|[,;:，；：。]|\.(?=\s|$)|\n+)[\"\u201d\u2019\)\]]*\s*')
_ENDING = re.compile(r'[\s\"\u201d\u2019\)\]]+$')
# These are conservative fallback cues, not substitutes for semantic analysis.
_CLEAR_FRUSTRATION = re.compile(
    r'\b(?:i(?: am|.m) (?:angry|furious)|i hate|i can.t stand|stop doing that|this is unacceptable|'
    r'przesta[ńn]|mam do[śs][ćc]|jestem w[śs]ciek\w*|nienawid\w*|wkur[zw]\w*|znowu oszukujesz|jak mo[zż]na|'
    r'hör auf|ich bin wütend|ich hasse|arr[êe]te|j.en ai marre|je déteste|'
    r'smettila|sono furios\w*|mi fa arrabbiare|sluta|jag är arg|jag hatar|'
    r'estoy (?:furios\w*|enfadad\w*)|basta ya)\b', re.IGNORECASE)
_GRATITUDE = re.compile(r'\b(?:thank you|thanks|dziękuj\w*|dziekuj\w*|dzięki|dzieki|danke|merci|grazie|tack|gracias)\b', re.IGNORECASE)
_THANKING_FOR = re.compile(r'[\s¡]*(?:(?:thank you|thanks) for|(?:dziękuj\w*|dziekuj\w*|dzięki|dzieki) za|'
    r'danke f[üu]r|merci pour|grazie per|tack f[öo]r|gracias por)\b', re.IGNORECASE)
_NEGATIVE_THANKS = re.compile(r'\b(?:nothing|nic|nichts|rien|niente|ingenting|nada)\b', re.IGNORECASE)
# Narrow literal contexts prevent a celebratory fallback for bereavement or a
# stated panic attack. These rules do not attempt a general sentiment model;
# ambiguous statements still belong to the semantic model or stay neutral.
_CLEAR_GRIEF = re.compile(
    r'\b(?:'
    r'(?:my|our) (?:dad|father|mum|mom|mother|brother|sister|friend|grandfather|grandmother) '
    r'(?:(?:has )?(?:died|passed away)|is dead)|'
    r'(?:i (?:just )?lost my|we (?:just )?lost our) (?:dad|father|mum|mom|mother|brother|sister|friend|grandfather|grandmother)|'
    r'strac(?:i[łl]em|i[łl]am|ili[śs]my|i[łl]y[śs]my) (?:(?:mojego|moj[ąa]|naszego|nasz[ąa]) )?'
    r'(?:tat[ęe]|ojca|mam[ęe]|matk[ęe]|brata|siostr[ęe]|przyjaciela|przyjaci[oó][łl]k[ęe]|babci[ęe]|dziadka)|'
    r'zmar[łl] (?:m[óo]j|nasz) (?:tata|ojciec|brat|przyjaciel|dziadek)|'
    r'zmar[łl]a (?:moja|nasza) (?:mama|matka|siostra|babcia)|'
    r'(?:m[óo]j|moja|nasz|nasza) (?:tata|mama|ojciec|matka|brat|siostra|przyjaciel|babcia|dziadek) '
    r'(?:zmar[łl][ao]?|umar[łl][ao]?|nie [żz]yje)|'
    r'(?:mein|meine|unser|unsere) (?:vater|mutter|bruder|schwester|freund(?:in)?|oma|opa) '
    r'(?:ist )?(?:gestorben|verstorben)|'
    r'(?:mon|ma|notre) (?:p[èe]re|m[èe]re|fr[èe]re|s(?:œ|oe)ur|ami(?:e)?|grand-p[èe]re|grand-m[èe]re) '
    r'est (?:mort(?:e)?|d[ée]c[ée]d[ée]e?)|'
    r'(?:mio|mia|nostro|nostra) (?:padre|madre|fratello|sorella|amico|amica|nonno|nonna) '
    r'[èe] (?:morto|morta|deceduto|deceduta)|'
    r'(?:min|v[åa]r) (?:pappa|mamma|far|mor|bror|syster|v[äa]n|mormor|morfar|farmor|farfar) '
    r'(?:har (?:d[öo]tt|g[åa]tt bort)|dog)|'
    r'(?:mi|nuestro|nuestra) (?:padre|madre|hermano|hermana|amigo|amiga|abuelo|abuela) '
    r'(?:(?:ha )?(?:muerto|fallecido)|muri[oó])'
    r')\b', re.IGNORECASE)
_CLEAR_DISTRESS = re.compile(
    r'\b(?:i am having a panic attack|i am terrified|mam atak paniki|ich habe (?:eine panikattacke|panik)|'
    r'je fais une crise de panique|ho un attacco di panico|jag har panik|tengo un ataque de p[áa]nico)\b',
    re.IGNORECASE)
# Restrict these Fish corrections to a complete, literal clause. Mentions,
# conditionals and reported speech still belong to contextual analysis.
_FISH_NEGATED_ANGER = re.compile(
    r"(?:i(?: am|['’]m) not (?:angry|mad|furious)|"
    r'nie jestem (?:z[łl][ay]|w[śs]ciek[łl][ay]|zdenerwowan[ay])|nie (?:gniewam si[ęe]|z[łl]oszcz[ęe] si[ęe])|'
    r'ich bin nicht (?:wütend|sauer|ärgerlich)|je (?:ne )?suis pas (?:en colère|furieu(?:x|se)|fâch[ée]e?)|'
    r'non sono (?:arrabbiat[oa]|furios[oa])|jag är inte (?:arg|förbannad|ilsken)|'
    r'no estoy (?:enfadad[oa]|enojad[oa]|furios[oa]|molest[oa]))', re.IGNORECASE)
_FISH_REASSURANCE = re.compile(
    r"(?:(?:it|everything)(?: will|['’]ll) be (?:okay|all right|fine)|"
    r'(?:wszystko )?b[ęe]dzie dobrze|(?:es|alles) wird (?:wieder )?gut|tout (?:ira bien|va bien se passer)|[çc]a va aller|'
    r'andr[àa] tutto bene|(?:(?:allt|det) )?(?:kommer att bli bra|kommer att ordna sig|ordnar sig)|'
    r'(?:todo )?(?:va a estar|estar[áa]|saldr[áa]|va a salir) bien)', re.IGNORECASE)
_FISH_GENTLE_CHECK_IN = re.compile(
    r'(?:are you (?:okay|all right)|is everything (?:okay|all right)|'
    r'(?:czy )?wszystko w porz[ąa]dku|(?:czy )?nic ci nie jest|(?:ist )?alles in ordnung|geht es dir gut|'
    r'(?:est-ce que )?[çc]a va|tu vas bien|(?:tutto (?:bene|a posto)|stai bene)|'
    r'(?:är )?allt okej|mår du bra|(?:est[áa]s bien|(?:est[áa] )?todo bien))', re.IGNORECASE)
_DIRECT_CUE_NEGATION = re.compile(
    r'''(?<!\w)(?:nie|not|non|no|nicht|inte|pas)\s*(?:["'“„«‘]\s*)*$''',
    re.IGNORECASE)
_DECLINED_THANKS = re.compile(
    r'''(?<!\w)(?:no|not|nie|nein|nicht|non|pas|nej|inte)\s*[,;:]?\s*(?:["'“„«‘]\s*)*$''',
    re.IGNORECASE)
# Deliberately limited to direct requests at the beginning of a phrase. These
# are delivery directions, not a keyword sentiment classifier. Negation in a
# following purpose clause ("Sussurra per non svegliare...") is not a denial.
_POLITE_REQUEST = r'\s*(?:(?:please|prosz[ęe]|bitte|s[’\x27]il te pla[îi]t|per favore|sn[äa]lla|por favor)\s*[,;:]?\s+)?'
_WHISPER_REQUEST = re.compile(_POLITE_REQUEST + r'(?:'
    r'(?:(?:can|could|would) you (?:please )?)?(?:whisper|speak (?:softly|quietly|in a whisper))|'
    r'(?:m[oó]w (?:szeptem|cicho)|szepcz)|'
    r'(?:fl[üu]stere|fluestere|sprich leise)|'
    r'(?:chuchote|parle (?:tout )?bas)|'
    r'(?:sussurra|parla (?:piano|sottovoce))|'
    r'(?:viska|tala tyst)|(?:susurra|habla (?:bajo|en voz baja)))\b', re.IGNORECASE)
_SHOUT_REQUEST = re.compile(_POLITE_REQUEST + r'(?:'
    r'(?:(?:can|could|would) you (?:please )?)?(?:shout|yell|speak loudly)|'
    r'(?:krzycz|m[oó]w g[łl]o[śs]no)|(?:schreie?|sprich laut)|'
    r'(?:crie|parle fort)|(?:grida|urla|parla forte)|'
    r'(?:skrik|ropa|tala h[öo]gt)|(?:grita|habla fuerte))\b', re.IGNORECASE)
_CHANT_REQUEST = re.compile(_POLITE_REQUEST + r'(?:'
    r'(?:(?:can|could|would) you (?:please )?)?chant(?=\s+(?:with me|together|after me|this|these)\b|\s*:)|'
    r'skanduj|skandier(?:e)?|scande|scandisci|skandera|corea(?=\s+(?:conmigo|con nosotros|estas|esto|en voz alta)\b|\s*:))'
    r'\b(?!\s+(?:(?:bitte\s+)?nicht|pas|inte)\b)', re.IGNORECASE)
_NEGATED_STYLE_REQUEST = re.compile(_POLITE_REQUEST + r'(?:'
    r'(?:do not|don[’\x27]t|never) (?:whisper|shout|yell|speak (?:softly|quietly|loudly|in a whisper))|'
    r'nie (?:szepcz|krzycz|m[oó]w (?:szeptem|cicho|g[łl]o[śs]no))|'
    r'(?:nicht (?:fl[üu]stern|fluestern|schreien)|(?:fl[üu]stere|fluestere|schreie?|sprich (?:leise|laut)) (?:bitte )?nicht)|'
    r'(?:ne )?(?:(?:chuchote|crie) pas|parle pas (?:bas|fort)|parle (?:bas|fort) pas)|'
    r'non (?:sussurrare|gridare|urlare|parlare (?:piano|sottovoce|forte))|'
    r'(?:viska|skrik|ropa|tala (?:tyst|h[öo]gt)) inte|'
    r'no (?:susurres|grites|hables (?:bajo|fuerte|en voz baja)))\b', re.IGNORECASE)
_QUIET_MENTION = re.compile(r'\b(?:whisper\w*|szept\w*|szepcz\w*|fl[üu]ster\w*|fluester\w*|chuchot\w*|sussurr\w*|sottovoce|visk\w*|susurr\w*)\b', re.IGNORECASE)
_STYLE_DEFINITION = re.compile(r'\s+(?:is|means|ist|bedeutet|jest|znaczy|est|signifie|è|significa|är|betyder|es)\b', re.IGNORECASE)


def _requested_speech_type(text: str) -> str | None:
    if _NEGATED_STYLE_REQUEST.match(text):
        return 'normal'
    for pattern, style in ((_WHISPER_REQUEST, 'whisper'), (_SHOUT_REQUEST, 'shout'), (_CHANT_REQUEST, 'chant')):
        match = pattern.match(text)
        if match and not _STYLE_DEFINITION.match(text[match.end():]):
            return style
    return None


def _has_literal_cue(pattern: re.Pattern, text: str) -> bool:
    """Require an affirmative literal match, not a directly denied quotation.

    Scope is deliberately local: an immediately preceding negator, optionally
    followed by opening quotes, denies this cue. A comma/colon/sentence break
    ends that scope; ``No, my father died`` still expresses loss. Negation
    within a known positive cue (Polish ``mój tata nie żyje``) stays meaningful.
    More distant context belongs to the semantic model, not a regex guess.
    """
    return any(not _DIRECT_CUE_NEGATION.search(text[:match.start()])
               for match in pattern.finditer(text))


def punctuation_cues(text: str) -> dict:
    ending = _ENDING.sub('', text)
    tail = re.search(r'[.!?…。！？,;:，；：]+$', ending)
    punctuation = tail.group() if tail else ''
    intonation = 'question' if '?' in punctuation or '？' in punctuation else 'exclamation' if '!' in punctuation or '！' in punctuation else 'statement'
    pause = (480 if '...' in punctuation or '…' in punctuation else
             180 if punctuation.endswith((',', '，')) else
             260 if punctuation.endswith((';', ':', '；', '：')) else
             240 if intonation == 'question' else
             200 if punctuation else 240 if '\n' in text[-3:] else 0)
    return {'intonation': intonation, 'pause_after_ms': pause}


def literal_fish_delivery(span: dict) -> str | None:
    clause = ' '.join(span['text'].split()).strip(' .!?…。！？¡¿')
    if span.get('intonation') == 'question':
        return 'reassurance' if _FISH_GENTLE_CHECK_IN.fullmatch(clause) else None
    if _FISH_NEGATED_ANGER.fullmatch(clause):
        return 'anger_denied'
    if _FISH_REASSURANCE.fullmatch(clause):
        return 'reassurance'
    return None


def split_groups(text: str, maximum: int = DEFAULT_GROUPS) -> list[dict]:
    """Keep every original code point, including leading/trailing whitespace.

    Clause punctuation wins over the approximate ten-word limit. Excess groups
    are combined evenly, so a bounded plan never discards or hides its tail.
    Numeric separators and URL schemes are not clause boundaries.
    """
    maximum = max(1, min(MAX_GROUPS, maximum))
    clauses, offset = [], 0
    for match in _CLAUSE.finditer(mask_controls(text)):
        at = match.start()
        if (at and at + 1 < len(text) and text[at - 1].isdigit() and text[at + 1].isdigit()
                or text[at:at + 3] == '://'):
            continue
        piece = text[offset:match.end()]
        if piece.strip():
            clauses.append(piece)
            offset = match.end()
    if offset < len(text):
        tail = text[offset:]
        if tail.strip() or not clauses:
            clauses.append(tail)
        else:
            clauses[-1] += tail
    pieces = []
    for clause in clauses:
        words = list(re.finditer(r'\S+', mask_controls(clause)))
        count = max(1, math.ceil(len(words) / 10))
        start = 0
        for group in range(count):
            word_end = (group + 1) * len(words) // count
            end = words[word_end].start() if word_end < len(words) else len(clause)
            pieces.append(clause[start:end])
            start = end
    if len(pieces) > maximum:
        pieces = [''.join(pieces[i * len(pieces) // maximum:(i + 1) * len(pieces) // maximum]) for i in range(maximum)]
    spans, offset = [], 0
    for index, piece in enumerate(pieces):
        spans.append({'index': index, 'start_char': offset, 'end_char': offset + len(piece),
                      'text': piece, **punctuation_cues(piece)})
        offset += len(piece)
    return spans


def punctuation_labels(span: dict, labels: dict | None = None, *, preceding_text: str = '', fish: bool = False) -> dict:
    """Punctuation guides reference selection; labels are not native emotion knobs."""
    value = dict(labels or {'emotion': 'neutral', 'speech_type': 'normal', 'pace': 'normal'})
    original = dict(value)
    cue = span.get('intonation', 'statement')
    literal_delivery = literal_fish_delivery(span) if fish else None
    grief = _has_literal_cue(_CLEAR_GRIEF, span['text'])
    distress = _has_literal_cue(_CLEAR_DISTRESS, span['text'])
    thanks = list(_GRATITUDE.finditer(span['text']))
    sincere_thanks = any(not _DECLINED_THANKS.search(preceding_text[-80:] + span['text'][:match.start()]) for match in thanks)
    # A polite refusal ("no, thanks") or "thanks for nothing" is not a
    # positive fallback cue. This only suppresses a lexical promotion; the
    # semantic model still owns sarcasm and wider conversational context.
    negative_thanks = bool(thanks) and (not sincere_thanks or bool(_NEGATIVE_THANKS.search(span['text'])))
    # Tiny local models can copy a neutral/excited format example. Strong,
    # literal cues constrain those labels; ambiguous/sarcastic wording stays
    # with the contextual model. These are delivery hints, never moderation.
    if literal_delivery == 'anger_denied':
        if value['emotion'] in ('angry', 'happy', 'excited', 'sad'):
            value['emotion'] = 'neutral'
    elif literal_delivery == 'reassurance' and cue != 'question':
        if value['emotion'] in ('neutral', 'sad', 'angry'):
            value['emotion'] = 'calm'
    elif grief and value['emotion'] in ('neutral', 'happy', 'excited'):
        value['emotion'] = 'sad'
    elif distress:
        if value['emotion'] in ('happy', 'excited'):
            value['emotion'] = 'neutral'
    elif _CLEAR_FRUSTRATION.search(span['text']) and value['emotion'] in ('neutral', 'happy', 'excited'):
        value['emotion'] = 'angry'
    elif sincere_thanks and not negative_thanks and value['emotion'] == 'neutral':
        value['emotion'] = 'happy'
    if cue == 'question' and value['speech_type'] == 'normal':
        value['speech_type'] = 'conversation'
    if cue == 'exclamation':
        if value['emotion'] == 'neutral' and not literal_delivery and not grief and not distress and not negative_thanks:
            value['emotion'] = 'excited'
        # Semantic pace is a real part of the model result. Punctuation already
        # controls emphasis and pauses; do not turn a sad/calm phrase or a
        # deliberate normal-speed model suggestion into hurried speech.
        if labels is None and value['pace'] == 'normal' and value['emotion'] in ('happy', 'excited', 'angry'):
            value['pace'] = 'brisk'
    if '...' in span['text'].rstrip()[-6:] or '…' in span['text'].rstrip()[-4:]:
        if labels is None and value['pace'] == 'normal':
            value['pace'] = 'slow'
    requested_style = _requested_speech_type(span['text'])
    if requested_style is not None:
        value['speech_type'] = requested_style
    elif (value['speech_type'] in ('shout', 'chant') and value['emotion'] in ('neutral', 'happy', 'tender')
          and not preceding_text.strip() and _THANKING_FOR.match(span['text']) and not negative_thanks
          and not (_SHOUT_REQUEST.search(span['text']) or _CHANT_REQUEST.search(span['text']))
          and not span['text'].isupper() and not re.search(r'[!！]{2,}', span['text'])):
        # The small model often shouts an ordinary opening "Thanks for your
        # help!" A single exclamation already carries emphasis. Protect direct
        # performance requests, uppercase cheers and repeated exclamations.
        value['speech_type'] = 'normal'
    elif negative_thanks and value['speech_type'] == 'whisper' and not _QUIET_MENTION.search(span['text']):
        # A plain refusal must not inherit a whisper from an unrelated few-shot
        # example. Wider quiet contexts remain the semantic model's decision.
        value['speech_type'] = 'normal'
    value['label_source'] = 'llm' if labels is not None and value == original else 'punctuation' if value != original or span.get('pause_after_ms') else 'neutral'
    return value
