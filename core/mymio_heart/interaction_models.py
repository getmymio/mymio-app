"""Typed scene and action definitions shared by the interaction runtime and editor."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .stream_intelligence import Strict


Identifier = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_-]{1,72}$')]
Name = Annotated[str, Field(min_length=1, max_length=160)]
Position = Annotated[float, Field(ge=0, le=1)]
Format = Literal['landscape', 'portrait']
EventKind = Literal['manual', 'donation', 'chat', 'reward', 'speech_end', 'impact', 'animation_end', 'timer_end', 'milestone']
Platform = Literal['any', 'twitch', 'kick', 'youtube']
Color = Annotated[str, Field(pattern=r'^#[0-9a-fA-F]{6}$')]
AssetPath = Annotated[str, Field(pattern=r'^(?:/api/production/interactions/media/[a-f0-9]{32}\.(?:png|jpg|webp|gif)|(?:builtin:)?[a-z0-9][a-z0-9_-]{0,47})$')]
ControlName = Literal['pause_clear', 'resume', 'clear', 'reset_challenge']


class Frame(Strict):
    x: Position = .5
    y: Position = .5
    width: Annotated[float, Field(ge=.01, le=1)] = .28
    height: Annotated[float, Field(ge=.01, le=1)] = .16


class Layer(Frame):
    id: Identifier
    kind: Literal['text', 'image', 'card', 'counter', 'timer', 'zone', 'shape', 'model', 'camera', 'leaderboard']
    label: Name
    visible: bool = True
    color: Color = '#f2a287'
    text: str = Field(default='', max_length=240)
    src: AssetPath | Literal[''] | None = None
    portrait: Frame | None = None
    shared: bool = True
    scenes: list[Name] = Field(default_factory=list, max_length=12)
    follow: Literal['left_hand','right_hand','head',''] | None = None
    tracking: Literal['v1','v2'] | None = None


class Keyframe(Strict):
    at: float = Field(ge=0, le=20)
    x: Position | None = None
    y: Position | None = None
    scale: float | None = Field(default=None, ge=.05, le=4)
    opacity: Position | None = None
    rotation: float | None = Field(default=None, ge=-1440, le=1440)


class Trigger(Strict):
    kind: EventKind
    platform: Platform = 'any'
    command: str = Field(default='', max_length=25, pattern=r'^(?:!?[A-Za-z0-9_-]{1,24})?$')
    reward_id: str = Field(default='', max_length=120, pattern=r'^[A-Za-z0-9_.:+/=-]*$')
    target: Identifier | Literal[''] | None = None
    currency: str = Field(default='', pattern=r'^(?:[A-Z]{3})?$')
    minimum: float = Field(default=0, ge=0, le=1_000_000)
    role: Literal['everyone', 'moderator'] = 'everyone'

    @field_validator('command')
    @classmethod
    def command_prefix(cls, value):
        return '!' + value if value and not value.startswith('!') else value


class Sample(Strict):
    kind: EventKind = 'manual'
    actor: str = Field(default='Preview viewer', max_length=80)
    amount: float = Field(default=0, ge=0, le=1_000_000)
    currency: str = Field(default='', pattern=r'^(?:[A-Z]{3})?$')
    platform: Platform | Literal[''] = ''
    text: str = Field(default='', max_length=500)
    reward_id: str = Field(default='', max_length=120)
    target: Identifier | Literal[''] | None = None
    role: Literal['viewer', 'moderator', 'broadcaster'] = 'viewer'


class Action(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)

    @model_validator(mode='after')
    def visible_action_strings(self):
        choices = getattr(self,'choices',[])
        text = (getattr(self,'text',''),getattr(self,'value',''),*choices)
        for value in text:
            if isinstance(value,str):
                try:
                    value.encode('utf-8')
                except UnicodeError:
                    raise ValueError('Keep complete Unicode characters.') from None
                if any(ord(char)<32 and char not in '\n\r\t' for char in value) or '\x7f' in value:
                    raise ValueError('Use visible text without hidden control characters.')
        return self


class Wait(Action):
    type: Literal['wait']
    seconds: float = Field(ge=0, le=30)


class Spawn(Action):
    type: Literal['spawn']
    target: Identifier | Literal[''] | None = None
    prop: Literal['snowball', 'coin', 'heart', 'balloon', 'confetti', 'egg', 'crate']
    count: int = Field(default=1, ge=1, le=36)
    power: float = Field(default=1, ge=.1, le=2)
    bounce: Position = .45
    gravity: float = Field(default=.9, ge=0, le=3)
    ttl: float = Field(default=8, ge=1, le=30)
    interactive: bool = False


class Animate(Action):
    type: Literal['animate']
    target: Identifier
    keyframes: list[Keyframe] = Field(min_length=1, max_length=16)

    @model_validator(mode='after')
    def sequential_keyframes(self):
        if any(first.at >= second.at for first, second in zip(self.keyframes, self.keyframes[1:])):
            raise ValueError('Each keyframe needs a later time than the previous one.')
        return self


class Visibility(Action):
    type: Literal['visibility']
    target: Identifier
    visible: bool


class Message(Action):
    type: Literal['message']
    target: Identifier | Literal[''] | None = None
    text: str = Field(max_length=240)
    seconds: float = Field(default=4, ge=.5, le=25)


class Score(Action):
    type: Literal['score']
    value: int = Field(ge=-1000, le=1000)


class Counter(Action):
    type: Literal['counter']
    target: Identifier
    value: int = Field(ge=-100_000, le=100_000)
    threshold: int | None = Field(default=None, ge=-1_000_000, le=1_000_000)


class Timer(Action):
    type: Literal['timer']
    seconds: int = Field(ge=-3600, le=3600)
    max_seconds: int = Field(default=14_400, ge=1, le=86_400)


class Game(Action):
    type: Literal['game']
    game: Literal['coin', 'dice', 'wheel']
    choices: list[Annotated[str, Field(min_length=1, max_length=35)]] = Field(default_factory=list, max_length=12)

    @model_validator(mode='after')
    def enough_wheel_choices(self):
        if self.game=='wheel' and len(self.choices)==1:
            raise ValueError('Add a second wheel option, or leave the choices empty to use the preset.')
        return self


class Launchpad(Action):
    type: Literal['launchpad']
    target: Identifier


class Facecast(Action):
    type: Literal['facecast']
    target: Identifier


class Highlight(Action):
    type: Literal['highlight', 'highlight_request']
    text: str = Field(default='', max_length=240)


class Branch(Action):
    type: Literal['branch']
    field: Literal['amount', 'score', 'counter', 'result']
    operator: Literal['gte', 'lte', 'eq']
    value: Annotated[float, Field(ge=-1_000_000, le=1_000_000)] | Annotated[str, Field(max_length=100)]
    target: Identifier | Literal[''] | None = None
    then: list[Step] = Field(default_factory=list, max_length=12)
    otherwise: list[Step] = Field(default_factory=list, max_length=12)

    @model_validator(mode='after')
    def operand_type(self):
        if self.field == 'result' and (self.operator != 'eq' or not isinstance(self.value, str)):
            raise ValueError('Game results can be compared with an exact text value.')
        if self.field != 'result' and isinstance(self.value, str):
            raise ValueError('Use a number when comparing a score, amount or counter.')
        if self.field == 'counter' and not self.target:
            raise ValueError('Choose a counter for the comparison.')
        return self


Step = Annotated[Wait | Spawn | Animate | Visibility | Message | Score | Counter | Timer | Game | Launchpad | Facecast
                 | Highlight | Branch, Field(discriminator='type')]


def flatten(steps):
    for step in steps:
        yield step
        if isinstance(step, Branch):
            yield from flatten(step.then)
            yield from flatten(step.otherwise)


def bounds(steps, depth=0):
    if depth > 3:
        raise ValueError('Use at most three levels of conditions.')
    rows, seconds = len(steps), 0
    for step in steps:
        if isinstance(step, Wait):
            seconds += step.seconds
        if isinstance(step, Branch):
            first, second = bounds(step.then, depth+1), bounds(step.otherwise, depth+1)
            rows += first[0]+second[0]
            seconds += max(first[1], second[1])
    return rows, seconds


class Recipe(Strict):
    id: Identifier
    name: Name
    enabled: bool = True
    trigger: Trigger
    cooldown_seconds: int = Field(default=4, ge=0, le=3600)
    policy: Literal['queue', 'drop', 'replace'] = 'queue'
    steps: list[Step] = Field(max_length=24)

    @model_validator(mode='after')
    def validate_recipe(self):
        rows, seconds = bounds(self.steps)
        if rows > 40 or seconds > 60:
            raise ValueError('Keep each interaction to 40 actions and at most 60 seconds of waits.')
        if self.enabled and self.trigger.kind == 'chat' and not self.trigger.command:
            raise ValueError('Choose a chat command for this interaction.')
        if self.enabled and self.trigger.kind == 'reward' and (not self.trigger.reward_id or self.trigger.platform not in ('twitch', 'kick')):
            raise ValueError('Choose the Twitch or Kick reward ID for this interaction.')
        return self


class Settings(Strict):
    revision: int = Field(default=0, ge=0)
    enabled: bool = False
    layers: list[Layer] = Field(default_factory=list, max_length=32)
    recipes: list[Recipe] = Field(default_factory=list, max_length=32)

    @model_validator(mode='after')
    def unique_settings(self):
        layers, recipes = {layer.id for layer in self.layers}, {recipe.id for recipe in self.recipes}
        if len(layers) != len(self.layers) or len(recipes) != len(self.recipes):
            raise ValueError('Every layer and every interaction needs a unique ID.')
        for recipe in self.recipes:
            if not recipe.enabled:
                continue
            for step in flatten(recipe.steps):
                if isinstance(step, (Animate, Visibility, Message, Spawn)) and step.target and step.target not in layers:
                    raise ValueError(f'Choose an existing layer for {recipe.name}.')
        return self


class Rehearsal(Strict):
    recipe: Recipe
    sample: Sample
    seed: int = Field(default=1, ge=0, le=2**32-1)
    layers: list[Layer] | None = Field(default=None, max_length=32)


class Control(Strict):
    action: ControlName


class Impact(Strict):
    effect_id: Identifier
    target_id: Identifier
    object_id: int = Field(default=0, ge=0, le=35)


class Completion(Strict):
    effect_id: Identifier
    target_id: Identifier | Literal[''] | None = None


class Placement(Strict):
    scene: Name
    format: Format = 'landscape'
