"""Validated Launchpad commands shared by the local and Wi-Fi transports."""
import asyncio
from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass
from time import monotonic
from typing import TYPE_CHECKING, Annotated, Literal

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

from . import chat, live_queue, streamer
from .chat_overlay import FeaturedCommand
from .launchpad_activity import feed_snapshot
from .launchpad_twitch import TWITCH_COMMANDS, PredictionStart, TwitchControl
from .kick_chat import KickChatControl
from .youtube_chat import YouTubeChatControl
from .observability import observe
from .overlay_soundtrack import INTRO_LIBRARY, find_sound
from .schemas import DonationRequest, LiveSettings
from .storage import new_id
from .stream_intelligence import commit
from .stream_widget_tools import control_countdown, countdown_snapshot

if TYPE_CHECKING:
    from .launchpad_obs import LarynxFXHold, OBSMuteHold


class Validated(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)


Identifier = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,80}$')]
TileId = Annotated[str, Field(pattern=r'^[A-Za-z0-9_-]{1,64}$')]
BoardName = Annotated[str, Field(min_length=1, max_length=48)]
OBSName = Annotated[str, StringConstraints(min_length=1, max_length=200, strip_whitespace=False)]
LarynxEffect = Annotated[int, Field(ge=0, le=40)]
SwitchValue = bool | Literal['toggle']
MAX_TILES_PER_BOARD = 12
MAX_STICKY_TILES = 8
LEGACY_BOARD_CHUNK_SIZE = 8  # A migrated board fits on the smallest phone layout.
MAX_BOARDS = 24
MOMENTARY_TIMEOUT = 30


class Alert(Validated):
    action: Literal['alert'] = 'alert'
    text: str = Field(min_length=1, max_length=1000)
    user: str = Field(default='Launchpad', min_length=1, max_length=80)
    amount: float = Field(default=0, ge=0, le=1000000, allow_inf_nan=False)
    currency: str = Field(default='USD', pattern=r'^[A-Z]{3}$')
    profile_id: Identifier | None = None
    sound_id: Identifier | None = None
    style_id: Identifier | None = None


class Scene(Validated):
    action: Literal['obs_scene'] = 'obs_scene'
    scene: OBSName


class CaptureReplay(Validated):
    action: Literal['obs_replay_capture'] = 'obs_replay_capture'


class Mute(Validated):
    action: Literal['obs_mute'] = 'obs_mute'
    source: OBSName
    value: bool | None = None


class MuteTemporary(Validated):
    action: Literal['obs_mute_temporary'] = 'obs_mute_temporary'
    source: OBSName
    value: bool


class Visibility(Validated):
    action: Literal['obs_visibility'] = 'obs_visibility'
    source: OBSName
    scene: OBSName | None = None
    value: bool | None = None


class Media(Validated):
    action: Literal['obs_media'] = 'obs_media'
    source: OBSName
    scene: OBSName | None = None
    show: bool = False


class MediaPlaylist(Validated):
    action: Literal['media_playlist'] = 'media_playlist'
    operation: Literal['play', 'next', 'stop', 'pause', 'resume']
    playlist_id: Annotated[str, Field(pattern=r'^[a-f0-9]{32}$')] | None = None

    @model_validator(mode='after')
    def validate_selection(self):
        if (self.operation == 'play') != (self.playlist_id is not None):
            raise ValueError('Choose a saved playlist for Play. Other playlist commands control the active playlist.')
        return self


class LarynxPreset(Validated):
    action: Literal['obs_larynx_preset'] = 'obs_larynx_preset'
    source: OBSName
    filter_name: OBSName = 'Larynx-FX (Voice Effects)'
    preset: LarynxEffect


class LarynxBypass(Validated):
    action: Literal['obs_larynx_bypass'] = 'obs_larynx_bypass'
    source: OBSName
    filter_name: OBSName = 'Larynx-FX (Voice Effects)'
    value: bool | None = None  # True bypasses the effect; None toggles it.


class LarynxCycle(Validated):
    action: Literal['obs_larynx_cycle'] = 'obs_larynx_cycle'
    source: OBSName
    filter_name: OBSName = 'Larynx-FX (Voice Effects)'
    presets: list[LarynxEffect] = Field(default_factory=list, max_length=41)
    direction: Literal['next', 'previous'] = 'next'

    @model_validator(mode='after')
    def check_presets(self):
        if self.presets and len(set(self.presets)) != len(self.presets):
            raise ValueError('Choose each effect only once in the cycle.')
        if len(self.presets) == 1:
            raise ValueError('Choose at least two effects, or cycle through all effects.')
        return self


class LarynxTemporary(Validated):
    action: Literal['obs_larynx_temporary'] = 'obs_larynx_temporary'
    source: OBSName
    filter_name: OBSName = 'Larynx-FX (Voice Effects)'
    preset: LarynxEffect | None = None
    bypass: bool = False


class QueuePause(Validated):
    action: Literal['queue_pause'] = 'queue_pause'
    value: SwitchValue


class QueueMute(Validated):
    action: Literal['queue_mute'] = 'queue_mute'
    value: SwitchValue


class QueueSkip(Validated):
    action: Literal['queue_skip'] = 'queue_skip'
    alert_id: Identifier | None = None


class QueueReplay(Validated):
    alert_id: Identifier


class SnoozeAd(Validated):
    action: Literal['twitch_snooze_ad'] = 'twitch_snooze_ad'


class StartPrediction(Validated):
    action: Literal['twitch_create_prediction'] = 'twitch_create_prediction'
    settings: PredictionStart


class QuickPollSettings(Validated):
    target: Literal['twitch', 'youtube', 'chat']
    platform: Literal['twitch', 'kick', 'youtube']
    duration: int = Field(default=60, ge=15, le=1800)

    @model_validator(mode='after')
    def matching_provider(self):
        if self.target != 'chat' and self.target != self.platform:
            raise ValueError('Choose the connected channel for the native poll.')
        return self


class QuickPollAnswers(Validated):
    title: str = Field(min_length=1, max_length=100)
    choices: list[Annotated[str, Field(min_length=1, max_length=50)]] = Field(min_length=2, max_length=6)


class QuickPoll(QuickPollSettings, QuickPollAnswers):
    @model_validator(mode='after')
    def check_answers(self):
        count, width, title_width = {'twitch': (5, 25, 60), 'youtube': (4, 50, 100), 'chat': (6, 40, 80)}[self.target]
        if len(self.choices) > count or any(len(choice) > width for choice in self.choices):
            raise ValueError(f'Use up to {count} choices of up to {width} characters each.')
        if len(set(choice.casefold() for choice in self.choices)) != len(self.choices):
            raise ValueError('Each poll choice needs a different name.')
        if len(self.title) > title_width:
            raise ValueError(f'This poll question can contain up to {title_width} characters.')
        return self


class QuickPollEnd(Validated):
    target: Literal['twitch', 'youtube', 'chat']
    id: str | None = Field(default=None, min_length=1, max_length=512)


class StartQuickPoll(Validated):
    action: Literal['chatbot_poll_start'] = 'chatbot_poll_start'
    settings: QuickPoll


class PromptQuickPoll(Validated):
    action: Literal['chatbot_poll_prompt'] = 'chatbot_poll_prompt'
    settings: QuickPollSettings


class SetBotPresence(Validated):
    action: Literal['chatbot_enabled'] = 'chatbot_enabled'
    value: SwitchValue


class AdjustCounter(Validated):
    action: Literal['counter_adjust'] = 'counter_adjust'
    counter_id: Identifier
    operation: Literal['add', 'set', 'reset']
    amount: int = Field(default=0, ge=-999_999_999, le=999_999_999)


class CountdownControl(Validated):
    action: Literal['countdown_control'] = 'countdown_control'
    operation: Literal['start', 'pause', 'resume', 'reset']


class OnAirWidget(Validated):
    action: Literal['on_air_widget'] = 'on_air_widget'
    widget: Literal['levels','countdown','clock','lower-third','sponsor','viewers','now-playing']
    visible: bool


class CueStep(Validated):
    action: Literal['cue_step'] = 'cue_step'
    direction: Literal['next', 'previous'] = 'next'


class ClearFeaturedQuestion(Validated):
    action: Literal['clear_featured_question'] = 'clear_featured_question'


class ShowHighlight(Validated):
    action: Literal['show_highlight'] = 'show_highlight'
    title: str = Field(default='', max_length=120)


class RequestViewerHighlight(Validated):
    action: Literal['viewer_highlight'] = 'viewer_highlight'


class RunInteraction(Validated):
    action: Literal['run_interaction'] = 'run_interaction'
    recipe_id: Identifier


class ControlInteractions(Validated):
    action: Literal['interaction_control'] = 'interaction_control'
    operation: Literal['pause_clear', 'resume', 'clear']


class AutomationSwitch(Validated):
    action: Literal['automations_enabled'] = 'automations_enabled'
    value: SwitchValue


class StreamElementsCommand(Validated):
    verb: Literal['add', 'edit', 'remove']
    name: Annotated[str, Field(pattern=r'^!?[A-Za-z0-9_-]{1,32}$')]
    response: str = Field(default='', max_length=420)

    @model_validator(mode='after')
    def has_reply(self):
        if self.verb != 'remove' and (not self.response or any(ord(c)<32 for c in self.response)):
            raise ValueError('Enter a single line of text for the command response.')
        return self


class StreamElementsAlert(Validated):
    verb: Literal['pause', 'unpause', 'mute', 'unmute', 'skip']


class Voice(Validated):
    action: Literal['quick_voice'] = 'quick_voice'
    profile_id: Identifier | None


class Persona(Validated):
    action: Literal['quick_persona'] = 'quick_persona'
    persona_id: Identifier | None
    enabled: SwitchValue | None = None
    use_current: bool = False

    @model_validator(mode='after')
    def toggle_requires_current(self):
        if self.enabled == 'toggle' and (not self.use_current or self.persona_id is not None):
            raise ValueError('Toggle replies for the current persona, or choose a specific persona and set whether replies are on.')
        return self


def _switch_value(value: SwitchValue, current: bool) -> bool:
    return not current if value == 'toggle' else value


class Wait(Validated):
    action: Literal['wait'] = 'wait'
    seconds: float = Field(ge=.25, le=15, allow_inf_nan=False)


Step = Annotated[
    Alert | Scene | CaptureReplay | Mute | MuteTemporary | Visibility | Media | MediaPlaylist | LarynxPreset | LarynxBypass | LarynxCycle | LarynxTemporary |
    QueuePause | QueueMute | QueueSkip | SnoozeAd | StartPrediction | StartQuickPoll | PromptQuickPoll | SetBotPresence |
    AdjustCounter | CountdownControl | OnAirWidget | CueStep | ClearFeaturedQuestion | ShowHighlight | RequestViewerHighlight |
    RunInteraction | ControlInteractions | AutomationSwitch | Voice | Persona | Wait, Field(discriminator='action')]
ActionSequence = Annotated[list[Step], Field(min_length=1, max_length=10)]
OptionLabel = Annotated[str, Field(min_length=1, max_length=32)]
Gesture = Literal['press', 'hold', 'release', 'double_tap']


class ToggleOption(Validated):
    label: OptionLabel
    steps: ActionSequence


class Tile(Validated):
    id: TileId
    label: str = Field(min_length=1, max_length=48)
    color: str = Field(pattern=r'^(#[0-9A-Fa-f]{6}|[A-Za-z0-9_-]{1,30})$')
    icon: str = Field(pattern=r'^[A-Za-z0-9_-]{1,30}$')
    shortcut: str | None = Field(default=None, pattern=r'^[A-Za-z0-9]$')
    sticky: bool = False
    steps: ActionSequence
    behavior: Literal['press', 'hold', 'momentary', 'toggle', 'double_tap', 'prompt'] = 'press'
    alternate_steps: ActionSequence | None = None
    primary_option_label: OptionLabel | None = None
    toggle_options: list[ToggleOption] = Field(default_factory=list, max_length=5)

    @model_validator(mode='after')
    def check_sequences(self):
        additional_sequences = [self.alternate_steps or [], *(option.steps for option in self.toggle_options)]
        sequences = [self.steps, *additional_sequences]
        if self.behavior == 'prompt':
            if len(self.steps) != 1 or not isinstance(self.steps[0], PromptQuickPoll):
                raise ValueError('Add one Create a poll action to a button that asks for input.')
        elif any(isinstance(step, PromptQuickPoll) for steps in sequences for step in steps):
            raise ValueError('Use an Ask for input button to enter poll details when it runs.')
        temporary_actions = (LarynxTemporary, MuteTemporary)
        temporary_count = sum(isinstance(step, temporary_actions) for step in self.steps)
        if (temporary_count and self.behavior != 'momentary' or
                any(isinstance(step, temporary_actions) for steps in additional_sequences for step in steps)):
            raise ValueError('Add a temporary OBS microphone or Larynx-FX action under On press on a Momentary button.')
        if temporary_count > 1:
            raise ValueError('Use one temporary OBS action per Momentary button.')
        has_alternate = self.behavior in ('hold', 'momentary', 'double_tap')
        if has_alternate and self.alternate_steps is None and not temporary_count:
            raise ValueError('Add actions for both parts of this button.')
        if not has_alternate and self.alternate_steps is not None:
            raise ValueError('Only hold, momentary and double-tap buttons can have a second action sequence.')
        if self.behavior == 'toggle':
            if not self.primary_option_label or not self.toggle_options:
                raise ValueError('Add at least two named options to the toggle.')
            labels = [self.primary_option_label, *(option.label for option in self.toggle_options)]
            if len({label.casefold() for label in labels}) != len(labels):
                raise ValueError('Give each toggle option a different name.')
        elif self.primary_option_label is not None or self.toggle_options:
            raise ValueError('Only toggle buttons can have named options.')
        if any(sum(step.seconds for step in steps if isinstance(step, Wait)) > 30 for steps in sequences):
            raise ValueError('A macro can wait for up to 30 seconds in an action sequence.')
        return self

    def board_data(self):
        excluded = set()
        if self.behavior == 'press':
            excluded.add('behavior')
        if self.alternate_steps is None:
            excluded.add('alternate_steps')
        if self.behavior != 'toggle':
            excluded.update({'primary_option_label', 'toggle_options'})
        return self.model_dump(exclude=excluded)


class SaveBoard(Validated):
    board_id: Identifier | None = None
    revision: int = Field(ge=0)
    tiles: list[Tile] = Field(max_length=MAX_TILES_PER_BOARD)

    @model_validator(mode='after')
    def unique_controls(self):
        if len({tile.id for tile in self.tiles}) != len(self.tiles):
            raise ValueError('Each Launchpad button needs a unique ID.')
        keys = [tile.shortcut.lower() for tile in self.tiles if tile.shortcut]
        if len(set(keys)) != len(keys):
            raise ValueError('Assign each keyboard shortcut to one button.')
        return self


class CreateBoard(Validated):
    name: BoardName


class DeleteBoard(Validated):
    board_id: Identifier
    revision: int = Field(ge=0)


class RenameBoard(DeleteBoard):
    name: BoardName


class Run(Validated):
    tile_id: TileId
    gesture: Gesture = 'press'
    activation_id: Identifier | None = None
    prompt: QuickPollAnswers | None = None


@dataclass
class MomentaryActivation:
    owner: object | None
    identifier: str
    steps: ActionSequence | None
    larynx_hold: 'LarynxFXHold | None' = None
    mute_hold: 'OBSMuteHold | None' = None
    timeout: asyncio.Task | None = None
    release: asyncio.Task | None = None


class Review(Validated):
    alert_id: Identifier
    decision: Literal['approve', 'reject']


class Targets(Validated):
    scene: OBSName | None = None


class LarynxFilters(Validated):
    source: OBSName


DEFAULT_BOARD = {'revision': 0, 'tiles': [tile.board_data() for tile in (
    Tile(id='welcome', label='Welcome alert', color='violet', icon='megaphone', steps=[Alert(text='Welcome to the stream!')]),
    Tile(id='pause', label='Pause queue', color='amber', icon='pause', steps=[QueuePause(value=True)]),
    Tile(id='resume', label='Resume queue', color='green', icon='play', steps=[QueuePause(value=False)]),
)]}

_COMMANDS = {'save_board': SaveBoard, 'create_board': CreateBoard, 'rename_board': RenameBoard,
             'delete_board': DeleteBoard, 'run_tile': Run, 'review_alert': Review, 'obs_targets': Targets,
             'obs_larynx_filters': LarynxFilters,
             'trigger_alert': Alert, 'quick_voice': Voice, 'quick_persona': Persona, 'queue_pause': QueuePause,
             'queue_mute': QueueMute, 'queue_skip': QueueSkip, 'queue_replay': QueueReplay,
             'obs_preview': Validated, 'se_command': StreamElementsCommand, 'se_alert': StreamElementsAlert,
             'twitch_snooze_ad': SnoozeAd, 'chatbot_poll_start': QuickPoll, 'chatbot_poll_end': QuickPollEnd,
             'chatbot_enabled': SetBotPresence, 'youtube_polls': Validated, 'countdown_control': CountdownControl,
             'counter_adjust': AdjustCounter, 'automations_enabled': AutomationSwitch,
             'featured_question': FeaturedCommand}
_DESKTOP_CHAT = frozenset({'twitch_delete_chat_message', 'twitch_ban_user', 'twitch_unban_user', 'twitch_find_user',
                           'twitch_rewards', 'twitch_create_reward', 'twitch_update_redemption'})
MODERATOR_COMMANDS = frozenset({
    'queue_pause', 'queue_mute', 'queue_skip', 'queue_replay', 'review_alert', 'run_tile',
    'twitch_channel', 'twitch_stream', 'twitch_polls', 'twitch_predictions',
    'twitch_create_poll', 'twitch_end_poll', 'twitch_create_prediction', 'twitch_end_prediction',
    'chatbot_poll_start', 'chatbot_poll_end', 'youtube_polls', 'featured_question',
})
_ALERT_FIELDS = ('id', 'user', 'amount', 'currency', 'text', 'status', 'is_test', 'review_reason', 'created_at', 'kind', 'delivery_phase')
_PENDING = {'reviewing', 'held', 'queued', 'delivering'}


def _brief_alert(alert):
    if not alert:
        return None
    public = {key: alert[key] for key in _ALERT_FIELDS if key in alert}
    public['is_test'] = streamer.is_test_donation(alert)
    if alert.get('status') == 'held':
        original = alert.get('_received_text') or alert.get('original_text')
        spoken = alert.get('spoken_text')
        if original and original != alert.get('text'):
            public['original_text'] = original[:1000]
        if spoken and spoken != alert.get('text'):
            public['spoken_text'] = spoken[:2000]
    return public


def _choice(row):
    return {'id': row['id'], 'name': row['name']}


def _public_board(board):
    # Before sticky controls existed, saved buttons omitted this flag.
    result = deepcopy(board)
    for tile in result['tiles']:
        tile.setdefault('sticky', False)
    return result


def _problem(error):
    return str(error.detail if isinstance(error, HTTPException) else error)


def _validate(model, data):
    try:
        return model.model_validate(data)
    except ValidationError as error:
        issue = error.errors(include_url=False, include_context=False, include_input=False)[0]
        field = '.'.join(str(part) for part in issue['loc'])
        message = issue['msg'].removeprefix('Value error, ')
        raise ValueError(f'{field}: {message}' if field else message) from None


class LaunchpadService:
    def __init__(self, app):
        self.app = app
        self.request = Request({'type': 'http', 'app': app})
        self.macro_lock = asyncio.Lock()
        self.momentaries: dict[str, MomentaryActivation] = {}
        self.finished_momentaries = OrderedDict()
        self.closing = False
        self.twitch = TwitchControl()
        self.kick = KickChatControl()
        self.youtube = YouTubeChatControl()
        self.preview_lock = asyncio.Lock()
        self.preview_frame = None
        self.preview_at = 0.0

    async def close(self):
        self.closing = True
        pending = [self._begin_release(tile_id, active) for tile_id, active in self.momentaries.items()]
        await asyncio.gather(*pending, return_exceptions=True)
        await asyncio.gather(self.twitch.close(), self.kick.close(), self.youtube.close())

    @property
    def store(self):
        return self.app.state.store

    def _boards(self):
        boards = self.store.data.get('launchpad_boards')
        if boards is not None:
            return boards
        # Old installs kept all buttons on one board. Derive stable board IDs
        # without writing on every state poll or changing hardware button IDs.
        legacy = self.store.data.get('launchpad_board', DEFAULT_BOARD)
        tiles = legacy['tiles']
        return [
            {'id': 'main' if i == 0 else f'main-{i + 1}',
             'name': 'Main' if i == 0 else f'Main {i + 1}', 'revision': legacy['revision'],
             'tiles': tiles[start:start + LEGACY_BOARD_CHUNK_SIZE]}
            for i, start in enumerate(range(0, max(1, len(tiles)), LEGACY_BOARD_CHUNK_SIZE))
        ]

    def _tile(self, tile_id):
        return next((tile for board in self._boards() for tile in board['tiles'] if tile['id'] == tile_id), None)

    def _toggle_position(self, tile):
        value = self.store.data.get('launchpad_toggle_positions', {}).get(tile['id'], 0)
        return value if type(value) is int and 0 <= value <= len(tile['toggle_options']) else 0

    def toggle_positions(self):
        return {tile['id']: self._toggle_position(tile)
                for board in self._boards() for tile in board['tiles'] if tile.get('behavior') == 'toggle'}

    @staticmethod
    def _larynx_targets(boards):
        seen = set()
        for board in boards:
            for tile in board['tiles']:
                sequences = (tile['steps'], tile.get('alternate_steps') or (),
                             *(option['steps'] for option in tile.get('toggle_options', ())))
                for steps in sequences:
                    for step in steps:
                        if step['action'].startswith('obs_larynx_'):
                            key = step['source'], step.get('filter_name', 'Larynx-FX (Voice Effects)')
                            if key not in seen:
                                seen.add(key)
                                yield key

    async def snapshot(self):
        from .production_setups import show_selections

        queue = self.app.state.live_queue.snapshot('summary')
        summary = await streamer.dashboard(self.request, view='summary')
        settings = self.store.data.get('live_settings') or {}
        chat_settings = self.store.data.get('chat_settings') or {}
        obs = self.app.state.obs
        recent = self.store.data.get('live_alerts', ())
        pending = [_brief_alert(item) for item in reversed(recent) if item['status'] in _PENDING]
        terminal = [_brief_alert(item) for item in reversed(recent) if item['status'] not in _PENDING][:20]
        active = next((_brief_alert(item) for item in recent if item['status'] == 'delivering'), None)
        boards = [_public_board(board) for board in self._boards()]
        bot = self.app.state.chatbot_live
        # A voice-only installation can still monitor Studio and OBS.
        chat_tools = getattr(self.app.state, 'chatbot_tools', None)
        counters = getattr(self.app.state, 'stream_counters', None)
        automations = getattr(self.app.state, 'stream_automation', None)
        tools = chat_tools.snapshot() if chat_tools else {'settings': {'enabled': False}, 'poll': None}
        overlay = getattr(self.app.state, 'chat_overlay', None)
        interactions = getattr(self.app.state, 'live_interactions', None)
        media = getattr(self.app.state, 'production_media', None)
        return {'boards': boards, 'board': boards[0], 'show_board_id': show_selections(self.app.state)['board'],
                'toggle_positions': self.toggle_positions(), 'larynx_fx_controls': True,
                'input_buttons': True, 'live_state_buttons': True, 'obs_mute_restore': True,
                'cue_cards_controls': getattr(self.app.state, 'cue_cards', None) is not None,
                'show_highlights_controls': True,
                'viewer_highlight_controls': getattr(self.app.state, 'viewer_highlights', None) is not None,
                'interaction_recipes': interactions.launchpad_options() if interactions else None,
                'media_playlists': [{'id': key, 'name': value['name']} for key, value in media.lists.items()] if media else None,
                'featured_question': overlay.featured_state() if overlay else None,
                'feed': feed_snapshot(self.app), 'twitch': self.twitch.status(),
                'stream_tools': {**(counters.snapshot() if counters else {'counters': []}), **countdown_snapshot(self.store),
                                 'automations_enabled': bool(automations and automations.settings.enabled)},
                'chatbot': {'enabled': bot.settings.enabled, 'platforms': bot.settings.platforms,
                            'chat_tools': tools['settings']['enabled'], 'poll': tools['poll'],
                            'chat_inputs': {platform: bot.chat_input_available(platform) for platform in ('twitch', 'kick', 'youtube')},
                            'youtube': self.youtube.status(), 'kick': self.kick.status()},
                'profiles': [_choice(row) for row in self.store.data.get('profiles', ())],
                'personas': [_choice(row) for row in self.store.data.get('chat_personas', ())],
                'sounds': [_choice(row) for row in self.store.data.get(INTRO_LIBRARY, ())],
                'styles': [_choice(row) for row in settings.get('appearances', ())],
                'quick': {'profile_id': settings.get('default_profile_id'), 'sound_id': settings.get('alert_sound_id'),
                          'persona_id': chat_settings.get('persona_id'), 'persona_enabled': bool(chat_settings.get('enabled'))},
                'dashboard': {'totals': summary['totals'], 'goals': summary['goals'],
                              'recent': [_brief_alert(item) for item in summary['recent'][:15]]},
                'queue': {'paused': queue['settings']['paused'], 'muted': self.app.state.live_queue.muted,
                          'scene_paused': bool(queue['scene']['paused']),
                          'message': queue.get('message') or queue['scene']['message'], 'counts': queue['counts'],
                          'active': active, 'items': pending[:150] + terminal},
                'obs': {'status': obs.status, 'scene': obs.scene, 'larynx': obs.larynx_snapshot(self._larynx_targets(boards)),
                        'studio_replay': getattr(self.app.state, 'studio_replay_activity', None)}}

    async def command(self, op: str, data: dict, *, role='operator', owner=None):
        if role == 'moderator' and op not in MODERATOR_COMMANDS:
            raise HTTPException(403, 'This paired moderator can manage alerts, polls and predictions.')
        if op in _DESKTOP_CHAT:
            raise HTTPException(403, 'Use Chat bot on the streaming computer for this action.')
        if op in TWITCH_COMMANDS and op != 'twitch_snooze_ad':
            return await self.twitch.execute(op, data)
        model = _COMMANDS.get(op)
        if model is None:
            raise ValueError('This Launchpad command is not available.')
        payload = _validate(model, data)
        if isinstance(payload, (SaveBoard, CreateBoard, DeleteBoard)):
            return self._change_boards(payload)
        if op == 'run_tile':
            return await self._run_tile(payload.tile_id, role=role, owner=owner, gesture=payload.gesture,
                                        activation_id=payload.activation_id, prompt=payload.prompt)
        if op == 'featured_question':
            overlay = getattr(self.app.state, 'chat_overlay', None)
            if overlay is None:
                raise HTTPException(503, 'Featured questions are unavailable. Reopen Mymio and try again.')
            return overlay.featured_command(payload, role=role)
        if op == 'obs_targets':
            return await self.app.state.obs.targets(payload.scene)
        if op == 'obs_larynx_filters':
            return await self.app.state.obs.larynx_filters(payload.source)
        if op == 'obs_preview':
            return await self._obs_preview()
        if isinstance(payload, QuickPoll):
            return await self._quick_poll(payload)
        if isinstance(payload, QuickPollEnd):
            if payload.target == 'chat':
                if not getattr(self.app.state, 'chatbot_tools', None):
                    raise HTTPException(409, 'Chat polls are unavailable in this workspace.')
                result = await self.app.state.chatbot_tools.execute('poll_end', {})
                return {'message': result['message'], 'poll': result['poll']}
            if not payload.id:
                raise HTTPException(422, 'Select a poll before ending it.')
            if payload.target == 'youtube':
                return await self.youtube.execute('youtube_end_poll', {'id': payload.id})
            return await self.twitch.execute('twitch_end_poll', {'id': payload.id, 'status': 'TERMINATED'})
        if op == 'youtube_polls':
            return await self.youtube.execute(op, {})
        if isinstance(payload, (StreamElementsCommand, StreamElementsAlert)):
            if isinstance(payload, StreamElementsAlert):
                command = f'!alerts {payload.verb}'
            else:
                command = f'!command {payload.verb} !{payload.name.lstrip("!")}'
                if payload.verb != 'remove':
                    command += f' {payload.response}'
            await self.twitch.execute('twitch_send_chat', {'message': command})
            return {'message': 'Sent to Twitch chat. Check the StreamElements bot reply to confirm the change.'}
        if op == 'queue_replay':
            return await live_queue.ground_control(self.request, 'replay', alert_id=payload.alert_id)
        if op == 'review_alert':
            item = self.app.state.live_queue.find(payload.alert_id)
            if item and item['status'] == 'reviewing' and payload.decision == 'approve':
                raise HTTPException(409, 'This alert is still being checked. Wait for it to appear in Needs review.')
            handler = live_queue.approve if payload.decision == 'approve' else live_queue.reject
            result = await handler(payload.alert_id, self.request, view='operator')
            return {'message': 'Alert approved.' if payload.decision == 'approve' else 'Alert rejected.',
                    'alert': _brief_alert(result)}
        return await self._perform(payload)

    async def _quick_poll(self, payload):
        options = {'title': payload.title, 'choices': payload.choices}
        if payload.target == 'twitch':
            return await self.twitch.execute('twitch_create_poll', {**options, 'duration': payload.duration})
        if payload.target == 'youtube':
            return await self.youtube.execute('youtube_create_poll', options)
        bot = self.app.state.chatbot_live
        if not bot._selected(payload.platform) or not bot.chat_input_available(payload.platform) or not bot.provider(payload.platform).status()['capabilities'].get('chat_send'):
            raise HTTPException(409, 'Connect and turn on chat for this platform before opening a chat vote. Kick needs an active StreamElements chat feed.')
        if not getattr(self.app.state, 'chatbot_tools', None):
            raise HTTPException(409, 'Chat polls are unavailable in this workspace. Choose a connected platform poll.')
        result = await self.app.state.chatbot_tools.execute('poll_start', {**options, 'platform': payload.platform, 'duration': payload.duration})
        return {'message': result['message'], 'poll': result['poll']}

    async def _obs_preview(self):
        obs = self.app.state.obs
        async with self.preview_lock:
            if obs.status != 'connected':
                raise HTTPException(409, 'Connect OBS in Streamer to see the program preview.')
            frame = self.preview_frame
            if frame and frame['scene'] == obs.scene and monotonic()-self.preview_at < 2:
                return frame
            scene, image = await obs.program_image()
            self.preview_frame = {'scene': scene, 'image': image}
            self.preview_at = monotonic()
            return self.preview_frame

    def _change_boards(self, payload):
        with self.store.lock:
            boards = list(self._boards())
            if isinstance(payload, CreateBoard):
                if len(boards) >= MAX_BOARDS:
                    raise HTTPException(409, f'Launchpad can hold up to {MAX_BOARDS} boards.')
                self._check_name(boards, payload.name)
                board = {'id': new_id(), 'name': payload.name, 'revision': 0, 'tiles': []}
                boards.append(board)
                message = 'Board created.'
            else:
                board_id = payload.board_id or boards[0]['id']
                index = next((i for i, row in enumerate(boards) if row['id'] == board_id), None)
                if index is None:
                    raise HTTPException(404, 'This board was removed. Choose another board.')
                current = boards[index]
                if payload.revision != current['revision']:
                    raise HTTPException(409, 'The board changed on another device. Refresh the editor before saving.')
                if isinstance(payload, RenameBoard):
                    self._check_name(boards, payload.name, board_id)
                    board = {**current, 'revision': current['revision'] + 1, 'name': payload.name}
                    boards[index] = board
                    message = 'Board renamed.'
                elif isinstance(payload, SaveBoard):
                    tile_ids = {tile.id for tile in payload.tiles}
                    if any(tile['id'] in tile_ids for other in boards if other['id'] != board_id for tile in other['tiles']):
                        raise HTTPException(409, 'A button ID is already used on another board. Refresh the editor.')
                    board = {**current, 'revision': current['revision'] + 1,
                             'tiles': [tile.board_data() for tile in payload.tiles]}
                    boards[index] = board
                    self._check_sticky(boards)
                    message = 'Launchpad board saved.'
                else:
                    if len(boards) == 1:
                        raise HTTPException(409, 'Keep at least one board in Launchpad.')
                    boards.pop(index)
                    fallback = min(index, len(boards) - 1)
                    board = boards[fallback]
                    pinned = [tile for tile in current['tiles'] if tile.get('sticky')]
                    if pinned:
                        board = {**board, 'revision': board['revision'] + 1,
                                 'tiles': [*board['tiles'], *pinned]}
                        boards[fallback] = board
                    message = 'Board deleted.'

            self._persist_boards(boards)
        return {'message': message, 'board': _public_board(board)}

    def _persist_boards(self, boards):
        previous = {tile['id']: self._toggle_signature(tile) for board in self._boards()
                    for tile in board['tiles'] if tile.get('behavior') == 'toggle'}
        positions = {tile['id']: self._toggle_position(tile) for board in boards for tile in board['tiles']
                     if tile.get('behavior') == 'toggle' and previous.get(tile['id']) == self._toggle_signature(tile)}
        legacy = self.store.data.pop('launchpad_board', None)
        try:
            commit(self.store, launchpad_boards=boards, launchpad_toggle_positions=positions)
        except Exception as error:
            if legacy is not None:
                self.store.data['launchpad_board'] = legacy
            if isinstance(error, OSError):
                raise HTTPException(503, 'The board could not be saved. Check workspace storage and try again.') from error
            raise

    @staticmethod
    def _toggle_signature(tile):
        return (tile.get('behavior'), tile.get('steps'), tile.get('primary_option_label'), tile.get('toggle_options'))

    @staticmethod
    def _check_name(boards, name, board_id=None):
        if any(board['name'].casefold() == name.casefold() and board['id'] != board_id for board in boards):
            raise HTTPException(409, 'Another board already uses that name. Choose a different name.')

    @staticmethod
    def _check_sticky(boards):
        pinned = [tile for board in boards for tile in board['tiles'] if tile.get('sticky')]
        if len(pinned) > MAX_STICKY_TILES:
            raise HTTPException(409, f'Up to {MAX_STICKY_TILES} sticky buttons can appear on every board. Unpin a button first.')
        for board in boards:
            local = [tile for tile in board['tiles'] if not tile.get('sticky')]
            if len(local) + len(pinned) > MAX_TILES_PER_BOARD:
                raise HTTPException(409, f'“{board["name"]}” would exceed {MAX_TILES_PER_BOARD} buttons. Free a slot on that board or unpin a button.')
            shortcuts = set()
            for tile in [*pinned, *local]:
                key = (tile.get('shortcut') or '').lower()
                if key and key in shortcuts:
                    raise HTTPException(409, f'The keyboard shortcut “{key}” is used twice on “{board["name"]}”. Change one of the shortcuts.')
                shortcuts.add(key)

    async def _run_tile(self, tile_id, *, role='operator', wait=False, gesture='press', activation_id=None, owner=None,
                        check_current=None, prompt=None):
        moderator_message = 'A paired moderator can only run buttons with a single poll or prediction action.'
        if role == 'moderator' and (gesture != 'press' or activation_id):
            raise HTTPException(403, moderator_message)
        if prompt is not None and (gesture != 'press' or activation_id):
            raise HTTPException(422, 'Submit the poll through the Launchpad form.')
        if gesture == 'release':
            if not activation_id:
                raise HTTPException(422, 'This release needs the activation ID from the button press.')
            return await self._release(tile_id, activation_id, owner)
        if self.closing:
            raise HTTPException(503, 'Launchpad is closing. Try again when Mymio restarts.')
        if self.macro_lock.locked() and not wait:
            raise HTTPException(409, 'Another Launchpad button is still running. Wait for it to finish.')
        async with self.macro_lock:
            if self.closing:
                raise HTTPException(503, 'Launchpad is closing. Try again when Mymio restarts.')
            tile_data = self._tile(tile_id)
            if check_current is not None:
                check_current(tile_data)
            if tile_data is None:
                raise HTTPException(404, 'This Launchpad button was removed or the board changed. Refresh and try again.')
            tile = _validate(Tile, tile_data)
            if role == 'moderator' and (tile.behavior not in ('press', 'prompt') or len(tile.steps) != 1 or
                                        not isinstance(tile.steps[0], (StartPrediction, StartQuickPoll, PromptQuickPoll))):
                raise HTTPException(403, moderator_message)
            if tile.behavior == 'prompt':
                if prompt is None:
                    raise HTTPException(422, 'Open this button in Launchpad and enter a poll question and at least two answers.')
                settings = _validate(QuickPoll, {**tile.steps[0].settings.model_dump(), **prompt.model_dump()})
                return await self._run_steps([StartQuickPoll(settings=settings)])
            if prompt is not None:
                raise HTTPException(409, 'This button changed while the poll was open. Open the button again.')
            if gesture != 'press':
                if gesture != tile.behavior or gesture not in ('hold', 'double_tap') or activation_id:
                    raise HTTPException(409, 'This button does not use that gesture. Refresh the board and try again.')
                return await self._run_steps(tile.alternate_steps)
            if tile.behavior == 'momentary':
                if not activation_id:
                    raise HTTPException(422, 'Press and release this momentary button on a board or a compatible device.')
                return await self._begin_momentary(tile, activation_id, owner)
            if activation_id:
                raise HTTPException(409, 'This button is no longer momentary. Refresh the board and try again.')
            if tile.behavior == 'toggle':
                return await self._run_toggle(tile, tile_data)
            return await self._run_steps(tile.steps)

    async def _run_toggle(self, tile, tile_data):
        index = self._toggle_position(tile_data)
        steps = tile.steps if index == 0 else tile.toggle_options[index - 1].steps
        result = await self._run_steps(steps)
        next_option = (index + 1) % (len(tile.toggle_options) + 1)
        with self.store.lock:
            current = self._tile(tile.id)
            if current is None or self._toggle_signature(current) != self._toggle_signature(tile_data):
                return result
            positions = {**self.store.data.get('launchpad_toggle_positions', {}), tile.id: next_option}
            try:
                commit(self.store, launchpad_toggle_positions=positions)
            except OSError as error:
                raise HTTPException(503, 'The actions ran, but the next option could not be saved. Check workspace storage.') from error
        self.app.state.launchpad_connection.notify()
        return {**result, 'next_option': next_option}

    @staticmethod
    def _released():
        return {'message': 'This button is already released.', 'released': True}

    def _remember_release(self, tile_id, activation_id, owner):
        key = (owner, tile_id, activation_id)
        self.finished_momentaries[key] = None
        self.finished_momentaries.move_to_end(key)
        if len(self.finished_momentaries) > 256:
            self.finished_momentaries.popitem(last=False)

    async def _begin_momentary(self, tile, activation_id, owner):
        if (owner, tile.id, activation_id) in self.finished_momentaries:
            return self._released()
        active = self.momentaries.get(tile.id)
        if active is not None:
            if (active.owner, active.identifier) == (owner, activation_id):
                return {'message': 'This button is already held.'}
            raise HTTPException(409, 'This momentary button is already held on a device.')
        active = MomentaryActivation(owner, activation_id, tile.alternate_steps)
        self.momentaries[tile.id] = active
        active.timeout = asyncio.create_task(self._expire_momentary(tile.id, active))
        try:
            return await self._run_steps(tile.steps, active=active)
        except BaseException:
            # Even a failed OBS reply may have changed the scene or audio state.
            self._begin_release(tile.id, active)
            raise

    async def _expire_momentary(self, tile_id, active):
        await asyncio.sleep(MOMENTARY_TIMEOUT)
        self._begin_release(tile_id, active)

    async def _release(self, tile_id, activation_id, owner):
        active = self.momentaries.get(tile_id)
        if active is None or (active.owner, active.identifier) != (owner, activation_id):
            # A release can reach the HTTP listener before its corresponding press.
            self._remember_release(tile_id, activation_id, owner)
            return self._released()
        return await asyncio.shield(self._begin_release(tile_id, active))

    def _begin_release(self, tile_id, active):
        if active.release is None:
            if active.timeout is not None and active.timeout is not asyncio.current_task():
                active.timeout.cancel()
            active.release = asyncio.create_task(self._finish_momentary(tile_id, active))
            active.release.add_done_callback(self._observe_release_result)
        return active.release

    @staticmethod
    def _observe_release_result(task):
        if not task.cancelled():
            # Autonomous releases have no command receiver. _finish_momentary logs failures.
            task.exception()

    def release_owner(self, owner):
        for tile_id, active in self.momentaries.items():
            if active.owner == owner:
                self._begin_release(tile_id, active)

    async def _finish_momentary(self, tile_id, active):
        try:
            async with self.macro_lock:
                restored = None
                result = None
                try:
                    if active.larynx_hold is not None:
                        message = await self.app.state.obs.restore_larynx_hold(active.larynx_hold)
                        restored = {'message': message}
                        observe(self.store, category='stream', event='launchpad_larynx_restored', message=message)
                    elif active.mute_hold is not None:
                        message = await self.app.state.obs.restore_mute_hold(active.mute_hold)
                        restored = {'message': message}
                        observe(self.store, category='stream', event='launchpad_obs_mute_released', message=message)
                finally:
                    if active.steps:
                        result = await self._run_steps(active.steps)
                if restored:
                    if result:
                        result['steps'].insert(0, restored)
                        result['message'] = f"{len(result['steps'])} steps completed."
                    else:
                        result = {**restored, 'steps': [restored]}
                return {**(result or self._released()), 'released': True}
        except Exception:
            observe(self.store, level='warning', category='stream', event='launchpad_release_failed',
                    message='A momentary button could not finish its release actions.',
                    details={'tile_id': tile_id})
            raise
        finally:
            del self.momentaries[tile_id]
            self._remember_release(tile_id, active.identifier, active.owner)
            self.app.state.launchpad_connection.notify()

    async def _run_steps(self, steps, *, active: MomentaryActivation | None = None):
        results = []
        for step in steps:
            try:
                if isinstance(step, LarynxTemporary):
                    assert active is not None  # Tile validation permits this action only on momentary press.
                    active.larynx_hold = await self.app.state.obs.begin_larynx_hold(
                        source=step.source, filter_name=step.filter_name, preset=step.preset, bypass=step.bypass)
                    results.append({'message': f'Larynx-FX adjusted while held on “{step.source}”.'})
                elif isinstance(step, MuteTemporary):
                    assert active is not None  # Tile validation permits this action only on momentary press.
                    active.mute_hold = await self.app.state.obs.begin_mute_hold(source=step.source, value=step.value)
                    results.append({'message': f'“{step.source}” is {"muted" if step.value else "unmuted"} while held.'})
                else:
                    results.append(await self._perform(step))
            except (ValueError, HTTPException) as error:
                message = _problem(error)
                if results:
                    message = f'Step {len(results) + 1} of {len(steps)} failed. {message} Earlier steps already ran.'
                observe(self.store, level='warning', category='stream', event='launchpad_tile_failed',
                        message='A Launchpad action stopped before all steps completed.',
                        details={'completed_steps': len(results), 'total_steps': len(steps), 'action': step.action})
                raise HTTPException(getattr(error, 'status_code', 400), message) from error
        observe(self.store, category='stream', event='launchpad_tile_run', message='Launchpad button completed.',
                details={'steps': len(results)})
        return {'message': results[0]['message'] if len(results) == 1 else f'{len(results)} steps completed.',
                'steps': results}

    async def _perform(self, step):
        if isinstance(step, CaptureReplay):
            from .studio_obs import clip_from_board
            return await clip_from_board(self.app.state)
        if isinstance(step, ShowHighlight):
            from .show_highlights import mark_show_highlight
            await mark_show_highlight(self.app.state, title=step.title or 'Launchpad highlight', kind='launchpad')
            return {'message': 'Highlight marked. Open Show highlights in Studio to make a clip.'}
        if isinstance(step, RequestViewerHighlight):
            desk = getattr(self.app.state, 'viewer_highlights', None)
            if desk is None:
                raise HTTPException(503, 'Reopen Mymio to use viewer highlights.')
            await desk.request(viewer='Launchpad')
            return {'message':'Saving the highlight for review in Streamer.'}
        if isinstance(step, MediaPlaylist):
            from .broadcast_playlist import program
            from .production_media import Start

            media = getattr(self.app.state, 'production_media', None)
            if media is None:
                raise HTTPException(503, 'Reopen Mymio to use media playlists.')
            obs = self.app.state.obs
            if obs.status != 'connected':
                raise HTTPException(409, 'Connect OBS to use the playlist buttons.')
            if step.operation == 'play':
                socket = obs._connected_socket()
                scene = await program(obs, socket)
                if not isinstance(scene, str) or not scene:
                    raise HTTPException(409, 'OBS did not confirm its current program scene.')
                if obs._connected_socket() is not socket:
                    raise HTTPException(409, 'OBS changed its connection. Press Play again after reconnecting.')
                await media.start(Start(identifier=step.playlist_id, expected_program=scene))
                return {'message':'Preparing the playlist from its first clip.'}
            async with obs.commands:
                run = media.active
                if not run:
                    raise HTTPException(409, 'Start a media playlist before using this button.')
                if run.stop and step.operation != 'stop':
                    raise HTTPException(409, 'Wait for the current playlist to stop.')
                await media.current_scope(run, allow_stopped=step.operation=='stop')
                if media.active is not run:
                    raise HTTPException(409, 'The playlist changed. Check the current clip and try again.')
                if run.stop and step.operation != 'stop':
                    raise HTTPException(409, 'Wait for the current playlist to stop.')
                media.control(step.operation)
            return {'message':{'next':'Advancing to the next clip.', 'stop':'Stopping the media playlist.',
                               'pause':'Pausing the media playlist.', 'resume':'Resuming the media playlist.'}[step.operation]}
        if isinstance(step, (RunInteraction, ControlInteractions)):
            runner = getattr(self.app.state, 'live_interactions', None)
            if runner is None:
                raise HTTPException(503, 'Reopen Mymio to use the interaction tools.')
            if isinstance(step, RunInteraction):
                runner.run_recipe(step.recipe_id)
                return {'message':'Interaction queued.'}
            runner.control(step.operation)
            return {'message':{'pause_clear':'Interaction effects paused and cleared.',
                               'resume':'Interaction effects resumed.', 'clear':'Active interaction effects cleared.'}[step.operation]}
        if isinstance(step, Alert):
            if step.sound_id and find_sound(self.store.data, INTRO_LIBRARY, step.sound_id) is None:
                raise ValueError('This intro sound was removed. Choose another sound in the button editor.')
            live = self.store.data.get('live_settings') or {}
            if step.style_id and not any(preset['id'] == step.style_id for preset in live.get('appearances', ())):
                raise ValueError('This overlay style was removed. Choose another style in the button editor.')
            result = await self.app.state.publish_donation(
                DonationRequest(text=step.text, user=step.user, amount=step.amount, currency=step.currency,
                                profile_id=step.profile_id, is_test=True),
                launchpad_overrides={'sound_id': step.sound_id, 'style_id': step.style_id})
            state = result.get('status')
            if state == 'rejected':
                raise HTTPException(409, result.get('review_reason') or 'The alert did not enter the queue.')
            return {'message': {'held': 'Alert sent for approval.', 'reviewing': 'Alert submitted for review.'}.get(state, 'Alert queued.'),
                    'alert': _brief_alert(result)}
        if isinstance(step, QueuePause):
            queue = self.app.state.live_queue
            settings = queue.settings
            paused = _switch_value(step.value, settings.paused)
            if settings.paused != paused:
                await live_queue.update_settings(settings.model_copy(update={'paused': paused}), self.request)
            return {'message': 'Upcoming alerts paused.' if paused else 'Upcoming alerts resumed.'}
        if isinstance(step, QueueMute):
            muted = _switch_value(step.value, self.app.state.live_queue.muted)
            return await live_queue.ground_control(self.request, 'mute', muted=muted)
        if isinstance(step, QueueSkip):
            return await live_queue.ground_control(self.request, 'skip', alert_id=step.alert_id)
        if isinstance(step, SnoozeAd):
            result = await self.twitch.execute('twitch_snooze_ad', {})
            return {'message': 'Twitch ad snoozed.', **result}
        if isinstance(step, StartPrediction):
            result = await self.twitch.execute(step.action, step.settings.model_dump())
            return {'message': 'Twitch prediction started.', **result}
        if isinstance(step, StartQuickPoll):
            return await self._quick_poll(step.settings)
        if isinstance(step, SetBotPresence):
            bot = self.app.state.chatbot_live
            settings = bot.settings
            enabled = _switch_value(step.value, settings.enabled)
            if enabled and not settings.platforms:
                raise HTTPException(409, 'Choose a platform in Chat bot before enabling it.')
            if settings.enabled != enabled:
                await bot.configure(settings.model_copy(update={'enabled': enabled}))
            return {'message': 'Chat bot enabled.' if enabled else 'Chat bot paused.'}
        if isinstance(step, AdjustCounter):
            return await self.app.state.stream_counters.adjust(step.counter_id, operation=step.operation, amount=step.amount)
        if isinstance(step, CountdownControl):
            return control_countdown(self.app, step.operation)
        if isinstance(step, OnAirWidget):
            tools = getattr(self.app.state, 'on_air_tools', None)
            if not tools:
                raise HTTPException(503, 'On-air widgets are unavailable. Reopen Mymio and try again.')
            return {'message':tools.display(step.widget, step.visible)}
        if isinstance(step, CueStep):
            cards = getattr(self.app.state, 'cue_cards', None)
            if cards is None:
                raise HTTPException(503, 'Cue Cards is unavailable. Reopen Mymio and try again.')
            return {'message': await cards.advance(direction=1 if step.direction == 'next' else -1)}
        if isinstance(step, ClearFeaturedQuestion):
            await self.command('featured_question', {'action': 'clear'})
            return {'message': 'The featured question was cleared.'}
        if isinstance(step, AutomationSwitch):
            automation = self.app.state.stream_automation
            result = await automation.set_enabled(_switch_value(step.value, automation.settings.enabled))
            return {'message': result['message']}
        if isinstance(step, Voice):
            current = LiveSettings.model_validate(self.store.data.get('live_settings') or {})
            if current.default_profile_id != step.profile_id:
                await self.app.state.update_live_settings(current.model_copy(update={'default_profile_id': step.profile_id}))
                await self.app.state.events.publish({'type': 'live_rules_changed', 'profile_id': step.profile_id})
            return {'message': 'Default donation voice saved.'}
        if isinstance(step, Persona):
            current = chat._settings(self.store)
            identifier = current['persona_id'] if step.use_current else step.persona_id
            profile = chat._persona(self.store, identifier) if identifier else None
            enabled = current['enabled'] if step.enabled is None else _switch_value(step.enabled, current['enabled'])
            if step.enabled is not None and enabled and profile is None:
                raise ValueError('Choose a saved persona before enabling AI replies.')
            updated = {**current, 'persona_id': identifier}
            if profile:
                updated['language'] = profile['language']
            updated['enabled'] = profile is not None and enabled
            if updated != current:
                await chat.set_settings(chat.ChatSettings.model_validate(updated), self.request)
            if step.enabled == 'toggle':
                return {'message': 'Persona replies enabled.' if enabled else 'Persona replies paused.'}
            return {'message': 'Live persona settings saved.'}
        if isinstance(step, Wait):
            await asyncio.sleep(step.seconds)
            return {'message': 'Wait completed.'}
        args = step.model_dump(exclude={'action'}, exclude_none=True)
        return {'message': await self.app.state.obs.perform(step.action, **args)}
