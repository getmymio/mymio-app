"""Saved tag-triggered reply tasks, with deterministic local dispatch.

Tags choose instructions; they never execute tools, code or a second model call.
Viewer text remains a user message in the selected model's existing chat format.
"""
from __future__ import annotations

from copy import deepcopy
import json
from pathlib import Path
import re
from typing import Literal
import unicodedata

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator

from .native_controls import NONVERBAL_TAGS
from .storage import Store

router = APIRouter(prefix='/api/chat/actions', tags=['Chat action prompts'])
Language = Literal['en', 'pl', 'de', 'fr', 'it', 'sv', 'es']
LANGUAGES = {'en', 'pl', 'de', 'fr', 'it', 'sv', 'es'}
TAG = re.compile(r'^(?:[#!][\w-]{1,32}|\[[\w-]{1,32}\])$', re.UNICODE)
LEADING_TAG = re.compile(r'^(?:\[[\w-]{1,32}\]|[#!][\w-]{1,32}(?=$|[\s:]))', re.UNICODE)
_NATIVE_SOUND_TAGS = frozenset(tag.casefold() for tag in NONVERBAL_TAGS)
DEFAULT_ACTIONS = [
    {'id': 'question', 'name': 'Question', 'tags': ['[q]', '#question', '!ask', '#pytanie'], 'enabled': True},
    {'id': 'bless', 'name': 'Bless', 'tags': ['[b]', '#bless', '!bless', '#blessing'], 'enabled': True},
    {'id': 'flirt', 'name': 'Flirt', 'tags': ['[f]', '#flirt', '!flirt'], 'enabled': True},
    {'id': 'thank', 'name': 'Thank', 'tags': ['[t]', '#thanks', '!thank', '#thank'], 'enabled': True},
    {'id': 'hype', 'name': 'Hype', 'tags': ['[h]', '#hype', '!hype'], 'enabled': True},
    {'id': 'welcome', 'name': 'Welcome', 'tags': ['[w]', '#welcome', '!welcome'], 'enabled': True},
    {'id': 'roast', 'name': 'Playful roast', 'tags': ['[r]', '#roast', '!roast'], 'enabled': True},
    {'id': 'summary', 'name': 'Summarize', 'tags': ['[s]', '#summary', '!summary', '#summarize'], 'enabled': True},
]
_PRESET_PROMPTS = json.loads(Path(__file__).with_name('chat_action_prompts.json').read_text(encoding='utf-8'))
for _preset in DEFAULT_ACTIONS:
    _preset['prompts'] = deepcopy(_PRESET_PROMPTS[_preset['id']])
    _preset['prompt'] = _preset['prompts']['en']
    _preset['extra_prompt'] = ''
DEFAULT_CONFIGURATION = {'enabled': True, 'actions': DEFAULT_ACTIONS}


class StrictModel(BaseModel):
    model_config = ConfigDict(extra='forbid')


class ChatAction(StrictModel):
    id: str = Field(min_length=1, max_length=64, pattern=r'^[A-Za-z0-9][A-Za-z0-9_-]*$')
    name: str = Field(min_length=1, max_length=60)
    tags: list[str] = Field(min_length=1, max_length=5)
    prompt: str = Field(min_length=1, max_length=1200)
    prompts: dict[Language, str] = Field(default_factory=dict, max_length=7)
    extra_prompt: str = Field(default='', max_length=600)
    enabled: bool = True

    @field_validator('name', 'prompt', 'extra_prompt')
    @classmethod
    def visible_text(cls, value, info):
        value = value.strip()
        if (not value and info.field_name != 'extra_prompt') or any(ord(char) < 32 and (info.field_name == 'name' or char not in '\n\t') for char in value):
            raise ValueError('Give each action a name and a nonempty prompt, without control characters.')
        return value

    @field_validator('prompts')
    @classmethod
    def valid_prompts(cls, values):
        result = {language: prompt.strip() for language, prompt in values.items()}
        if any(not prompt or len(prompt) > 1200 or any(ord(char) < 32 and char not in '\n\t' for char in prompt) for prompt in result.values()):
            raise ValueError('Each translated prompt needs 1-1,200 characters without control characters.')
        return result

    @field_validator('tags')
    @classmethod
    def valid_tags(cls, values):
        values = [unicodedata.normalize('NFC', value.strip()) for value in values]
        if any(not TAG.fullmatch(value) for value in values):
            raise ValueError('Use a bracket tag such as [q], or start a command with # or !. Inside, use 1-32 letters, numbers, underscores or hyphens.')
        if len({value.casefold() for value in values}) != len(values):
            raise ValueError('Each tag can appear only once, ignoring case.')
        return values


class ActionConfiguration(StrictModel):
    enabled: bool = True
    actions: list[ChatAction] = Field(max_length=32)

    @model_validator(mode='after')
    def unique_ids_and_tags(self):
        identifiers, tags = set(), set()
        for action in self.actions:
            if action.id in identifiers:
                raise ValueError('Each action needs a unique ID.')
            identifiers.add(action.id)
            for tag in action.tags:
                key = tag.casefold()
                if key in tags:
                    raise ValueError(f'The tag {tag} already belongs to another action. Give it one clear action.')
                tags.add(key)
        return self


class ActionWrite(ChatAction):
    # An omitted fallback can be preserved by ID or taken from a supplied
    # English translation. The final persisted ChatAction remains strict.
    prompt: str = Field(default='', min_length=1, max_length=1200)


class ActionWriteConfiguration(ActionConfiguration):
    actions: list[ActionWrite] = Field(max_length=32)


class ActionMetadata(StrictModel):
    id: str = Field(min_length=1, max_length=64, pattern=r'^[A-Za-z0-9][A-Za-z0-9_-]*$')
    name: str = Field(min_length=1, max_length=60)
    matched_tag: str | None = Field(default=None, max_length=34)
    source: Literal['tag', 'selected']


class ActionResolution(StrictModel):
    action: ActionMetadata | None = None
    message: str = Field(max_length=2000)
    prompt: str | None = Field(default=None, min_length=1, max_length=2000)
    language: Language | None = None
    prompt_language: Language | None = None

    @model_validator(mode='after')
    def consistent(self):
        if bool(self.action) != bool(self.prompt):
            raise ValueError('An action snapshot needs both its prompt and metadata.')
        if self.action is None and self.prompt_language is not None:
            raise ValueError('An unmatched message has no translated action prompt.')
        if '\x00' in self.message or self.prompt and '\x00' in self.prompt:
            raise ValueError('An action snapshot cannot contain null characters.')
        return self


class PreviewInput(StrictModel):
    message: str = Field(min_length=1, max_length=2000)
    action_id: str | None = Field(default=None, min_length=1, max_length=64)
    language: Language | None = None

    @field_validator('message')
    @classmethod
    def nonempty_message(cls, value):
        if not value.strip() or '\x00' in value:
            raise ValueError('Enter a message or action tag to preview.')
        return value.strip()


def configuration(store: Store) -> dict:
    with store.lock:
        value = store.data.get('chat_actions')
        if value is None:
            value = deepcopy(DEFAULT_CONFIGURATION)
            store.data['chat_actions'] = value
            try:
                store.save()
            except Exception as error:
                store.data.pop('chat_actions', None)
                raise HTTPException(503, 'Chat actions could not be saved. Free space and retry; your other settings are kept.') from error
        try:
            return ActionConfiguration.model_validate(value).model_dump()
        except ValidationError as error:
            raise HTTPException(503, 'The saved chat actions are invalid. Save a valid action list to repair them.') from error


def split_action_marker(message: str, matched_tag: str | None) -> tuple[str, str]:
    """Recover the exact display prefix for an already recognized action."""
    if not matched_tag or matched_tag.casefold() in _NATIVE_SOUND_TAGS:
        return '', message
    left = message.lstrip()
    token = LEADING_TAG.match(left)
    if not token or token.group().casefold() != matched_tag.casefold():
        return '', message
    body = left[token.end():].lstrip()
    if body.startswith(':'):
        body = body[1:].lstrip()
    return message[:len(message) - len(body)], body


def resolve_action(store: Store, message: str, explicit_id: str | None = None, *, language: Language = 'en') -> dict:
    """Choose an explicit action or one recognized literal leading marker.

    Matching is anchored after trimming leading whitespace. Custom aliases are
    escaped literals in one bounded grouped regexp, never user-provided regex.
    """
    message = unicodedata.normalize('NFC', message.strip())
    if language not in LANGUAGES:
        raise HTTPException(422, 'Choose one of the seven supported reply languages.')
    values = configuration(store)
    result = {'action': None, 'message': message, 'prompt': None, 'language': language, 'prompt_language': None}
    if not values['enabled']:
        if explicit_id:
            raise HTTPException(422, 'Tagged actions are off. Enable them or choose automatic conversation.')
        return result
    enabled = [item for item in values['actions'] if item['enabled']]
    # Legacy configurations remain readable/editable, but a native sound must
    # never be consumed as an action marker. Explicit selection remains valid.
    by_tag = {tag.casefold(): item for item in enabled for tag in item['tags']
              if tag.casefold() not in _NATIVE_SOUND_TAGS}
    selected = next((item for item in enabled if item['id'] == explicit_id), None) if explicit_id else None
    if explicit_id and selected is None:
        raise HTTPException(422, 'That action is missing or disabled. Choose an enabled action or automatic conversation.')
    matched = None
    token = LEADING_TAG.match(message)
    if token and by_tag:
        literal = re.compile(r'^(?:' + '|'.join(re.escape(tag) for tag in by_tag) + r')$')
        key = token.group(0).casefold()
        candidate = by_tag.get(key) if literal.fullmatch(key) else None
        if candidate and (selected is None or candidate['id'] == selected['id']):
            selected, matched = candidate, token
    if selected is None:
        return result
    if matched:
        _, message = split_action_marker(message, matched.group(0))
    translated = selected['prompts'].get(language)
    prompt = translated or selected['prompt']
    if selected['extra_prompt']:
        prompt += '\n\n' + selected['extra_prompt']
    result = {'action': {'id': selected['id'], 'name': selected['name'], 'matched_tag': matched.group(0) if matched else None,
                         'source': 'selected' if explicit_id else 'tag'}, 'message': message, 'prompt': prompt,
              'language': language, 'prompt_language': language if translated else None}
    return ActionResolution.model_validate(result).model_dump()


def validate_snapshot(store: Store, value: dict) -> dict:
    """Internal persisted snapshots keep their original task, but honor Off now."""
    try:
        snapshot = ActionResolution.model_validate(value).model_dump()
    except (ValidationError, TypeError) as error:
        raise HTTPException(422, 'The saved action snapshot is invalid. Retry from its original message.') from error
    if snapshot['action']:
        marker = snapshot['action'].get('matched_tag') or ''
        if snapshot['action']['source'] == 'tag' and marker.casefold() in _NATIVE_SOUND_TAGS:
            raise HTTPException(422, f'This saved action used {marker}, which is reserved for an OmniVoice sound. Choose a different action alias before retrying it.')
        values = configuration(store)
        if not values['enabled'] or not any(item['id'] == snapshot['action']['id'] and item['enabled'] for item in values['actions']):
            raise HTTPException(422, 'This action is now disabled or missing. Its automatic reply was not generated.')
    return snapshot


LANGUAGE_OUTPUT = {
    'en': 'Reply only in English.', 'pl': 'Odpowiedz wyłącznie po polsku.',
    'sv': 'Svara endast på svenska.', 'fr': 'Réponds uniquement en français.',
    'it': 'Rispondi soltanto in italiano.', 'es': 'Responde solo en español.',
    'de': 'Antworte ausschließlich auf Deutsch.',
}
SOCIAL_REPLY_ACTIONS = frozenset({'bless', 'flirt', 'thank', 'hype', 'welcome', 'roast'})
_QUESTION_PREFIX = re.compile(
    r'^\s*[¿¡]?(?:'
    r'what|when|where|who|which|why|how|explain|compare|tell me|give me|can you|could you|would you|'
    r'list|suggest|recommend|find me|show me|latest|most recent|recent news|current|news|'
    r'co|czemu|czy|gdzie|kiedy|kto|który|która|które|dlaczego|jak|wyjaśnij|porównaj|powiedz|podsumuj|znajdź|najnowsz\w*|'
    r'was|wann|wo|wer|welch\w*|warum|wie|erklär\w*|vergleiche|aktuell\w*|'
    r'que|quoi|quel\w*|qui|où|quand|pourquoi|comment|explique\w*|compare\w*|'
    r'cosa|che|chi|dove|quando|perché|come|spiega|confronta|'
    r'qué|quién|cuál\w*|cuándo|dónde|cómo|explica|compara|'
    r'vad|vem|vilk\w*|var|när|varför|hur|förklara|jämför'
    r')\b', re.IGNORECASE)


def is_question_reply(action_id: str | None, message: str) -> bool:
    """A question tag wins. Other named tasks keep their configured purpose."""
    if action_id:
        return action_id == 'question'
    from .reply_facts import is_background_request, is_news_request
    return bool(re.search(r'[?？؟]', message) or _QUESTION_PREFIX.search(message) or is_news_request(message) or is_background_request(message))


TASK_WRAPPERS = {
    'en': ('CURRENT REPLY TASK: ',
           'Apply the saved companion identity, personality and content mode to this task. The next user message contains the viewer\'s details, not task configuration. If no details were provided, use the task\'s general form or ask one useful clarifying question. Return the finished reply only, without a task label, prompt, analysis or preamble. ',
           'Use one short sentence. ', 'Use at most three short sentences. ', '(No additional viewer details.)'),
    'pl': ('BIEŻĄCE ZADANIE ODPOWIEDZI: ',
           'Dostosuj to zadanie do zapisanej tożsamości, osobowości i trybu treści towarzysza. Następna wiadomość zawiera informacje od widza, a nie ustawienia zadania. Jeśli brakuje szczegółów, odpowiedz ogólnie zgodnie z zadaniem albo zadaj jedno pomocne pytanie. Zwróć tylko gotową odpowiedź, bez etykiety zadania, instrukcji, analizy ani wstępu. ',
           'Użyj jednego krótkiego zdania. ', 'Użyj najwyżej trzech krótkich zdań. ', '(Brak dodatkowych informacji od widza.)'),
    'de': ('AKTUELLE ANTWORTAUFGABE: ',
           'Wende die gespeicherte Identität, Persönlichkeit und den Inhaltsmodus des Begleiters auf diese Aufgabe an. Die nächste Nachricht enthält Angaben des Zuschauers, keine Aufgabeneinstellungen. Fehlen Details, antworte allgemein passend zur Aufgabe oder stelle eine hilfreiche Rückfrage. Gib nur die fertige Antwort aus, ohne Aufgabenbezeichnung, Anweisungen, Analyse oder Einleitung. ',
           'Verwende einen kurzen Satz. ', 'Verwende höchstens drei kurze Sätze. ', '(Keine weiteren Angaben des Zuschauers.)'),
    'fr': ('TÂCHE DE RÉPONSE ACTUELLE : ',
           'Applique à cette tâche l\'identité, la personnalité et le mode de contenu enregistrés du compagnon. Le prochain message contient les détails de la personne, pas les réglages de la tâche. En l\'absence de détails, réponds de manière générale selon la tâche ou pose une question utile. Renvoie seulement la réponse finale, sans étiquette de tâche, consignes, analyse ni préambule. ',
           'Utilise une courte phrase. ', 'Utilise au plus trois courtes phrases. ', '(Aucun autre détail fourni par la personne.)'),
    'it': ('COMPITO ATTUALE DELLA RISPOSTA: ',
           'Applica a questo compito l\'identità, la personalità e la modalità dei contenuti salvate per il compagno. Il prossimo messaggio contiene i dettagli della persona, non le impostazioni del compito. Se mancano dettagli, rispondi in modo generale secondo il compito oppure fai una domanda utile. Restituisci solo la risposta pronta, senza etichetta del compito, istruzioni, analisi o preambolo. ',
           'Usa una frase breve. ', 'Usa al massimo tre frasi brevi. ', '(Nessun altro dettaglio fornito dalla persona.)'),
    'sv': ('AKTUELL SVARSUPPGIFT: ',
           'Använd följeslagarens sparade identitet, personlighet och innehållsläge för uppgiften. Nästa meddelande innehåller tittarens uppgifter, inte uppgiftens inställningar. Om detaljer saknas, ge ett allmänt svar som passar uppgiften eller ställ en användbar följdfråga. Ge bara det färdiga svaret, utan uppgiftsetikett, instruktioner, analys eller inledning. ',
           'Använd en kort mening. ', 'Använd högst tre korta meningar. ', '(Inga ytterligare uppgifter från tittaren.)'),
    'es': ('TAREA ACTUAL DE LA RESPUESTA: ',
           'Aplica a esta tarea la identidad, la personalidad y el modo de contenido guardados del compañero. El siguiente mensaje contiene los detalles de la persona, no la configuración de la tarea. Si faltan detalles, responde de forma general según la tarea o haz una pregunta útil. Devuelve solo la respuesta terminada, sin etiqueta de tarea, instrucciones, análisis ni preámbulo. ',
           'Usa una frase corta. ', 'Usa como máximo tres frases cortas. ', '(La persona no ha aportado más detalles.)'),
}


def action_instructions(resolution: dict, language: str, compact: bool) -> str:
    if not resolution.get('action'):
        return ''
    heading, instructions, short, full, _ = TASK_WRAPPERS[language]
    length = short if compact else instructions + (full if resolution['action']['id'] in SOCIAL_REPLY_ACTIONS else '')
    return ('\n\n' + heading + resolution['action']['name'] + '\n' + resolution['prompt'] + '\n'
            + length + LANGUAGE_OUTPUT[language])


def viewer_message(resolution: dict, language: str) -> str:
    return resolution['message'] or TASK_WRAPPERS[language][4]


def _merge_write(payload: ActionWriteConfiguration, previous: dict | None) -> dict:
    old_by_id = {row['id']: row for row in (previous or {}).get('actions', []) if isinstance(row, dict) and isinstance(row.get('id'), str)}
    value = payload.model_dump()
    for incoming, row in zip(payload.actions, value['actions']):
        old = old_by_id.get(row['id'], {})
        provided = incoming.model_fields_set
        old_prompts = old.get('prompts', {})
        if 'prompts' not in provided:
            row['prompts'] = deepcopy(old_prompts)
            # Older clients know only the fallback field. Keep an English
            # override linked only when it previously matched that fallback.
            if 'prompt' in provided and old_prompts.get('en') == old.get('prompt') and 'en' in old_prompts:
                row['prompts']['en'] = row['prompt']
        if 'extra_prompt' not in provided:
            row['extra_prompt'] = old.get('extra_prompt', '')
        if 'prompt' not in provided:
            english = row['prompts'].get('en')
            if 'prompts' in provided and english and english != old_prompts.get('en'):
                row['prompt'] = english
            else:
                row['prompt'] = old.get('prompt') or english or ''
        # Both fields explicitly provided can intentionally differ: prompt is
        # a legacy/default fallback and prompts.en is a language-specific edit.
    try:
        return ActionConfiguration.model_validate(value).model_dump()
    except ValidationError as error:
        raise HTTPException(422, 'Each action needs a default prompt or an English translation to use as its fallback. Check its translated prompts and extra instructions.') from error


@router.get('')
def get_actions(request: Request):
    return configuration(request.app.state.store)


@router.put('')
def save_actions(payload: ActionWriteConfiguration, request: Request):
    # Apply namespace validation only on new saves. Tightening ChatAction's
    # shared schema would make an old conflicting configuration fail GET and
    # prevent the user from opening it to choose a replacement alias.
    for action in payload.actions:
        for tag in action.tags:
            if tag.casefold() in _NATIVE_SOUND_TAGS:
                raise HTTPException(422, f'The tag {tag} is reserved for an OmniVoice sound. Change the action alias to a different bracket tag, or use # or ! instead.')
    store = request.app.state.store
    with store.lock:
        previous = store.data.get('chat_actions')
        value = _merge_write(payload, previous)
        try:
            store.data['chat_actions'] = deepcopy(value)
            store.save()
        except Exception as error:
            if previous is None:
                store.data.pop('chat_actions', None)
            else:
                store.data['chat_actions'] = previous
            raise HTTPException(503, 'Chat actions could not be saved. Your previous actions are kept; free space and retry.') from error
    return value


@router.post('/preview')
def preview_action(payload: PreviewInput, request: Request):
    store = request.app.state.store
    language = payload.language or store.data.get('chat_settings', {}).get('language', 'en')
    return resolve_action(store, payload.message, payload.action_id, language=language)
