from __future__ import annotations

from typing import Annotated, Literal
import unicodedata

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator, model_serializer
import regex


Emotion = Literal["neutral", "happy", "sad", "angry", "excited", "calm", "tender"]
SpeechType = Literal["normal", "whisper", "shout", "narration", "conversation", "chant"]
FishMood = Literal['balanced', 'warm', 'cheerful', 'calm', 'tense', 'playful', 'irritated', 'dramatic']
MoodIntensity = Annotated[int, Field(ge=0, le=100, strict=True)]
DEFAULT_MOOD_INTENSITY = 60
FishActingCue = Literal['matter_of_fact', 'gentle_reassurance', 'warm_smile', 'dry_teasing',
                       'bright_anticipation', 'held_back_frustration', 'quiet_tension', 'theatrical_build',
                       'curious_turn']
SpeechTraitKind = Literal['articulation', 'phonological', 'fluency', 'stuttering', 'cluttering',
                          'voice_quality', 'dysarthria', 'apraxia', 'lisping', 'rhotacism', 'lambdacism']
SpeechTraitLanguage = Literal['pl', 'en', 'de', 'fr', 'it', 'sv', 'es']
_SPEECH_TRAIT_TIMING = frozenset(('fluency', 'stuttering', 'cluttering', 'dysarthria', 'apraxia'))
_SPEECH_TRAIT_EVENTS = {'fluency': 'pause', 'stuttering': 'repeat'}
_SPEECH_WORD = regex.compile(r"[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:['’\-][\p{L}\p{N}][\p{L}\p{N}\p{M}]*)*")
_RENDER_WORD = regex.compile(r"[\p{L}][\p{L}\p{M}]*(?:['’\-][\p{L}][\p{L}\p{M}]*)*")


class SpeechTraitRule(BaseModel):
    model_config = ConfigDict(extra='forbid')
    kind: SpeechTraitKind
    language: SpeechTraitLanguage
    strength: int = Field(ge=1, le=100, strict=True)
    amount: int | None = Field(default=None, ge=1, le=100, strict=True)
    event: Literal['repeat', 'pause'] | None = None
    find: str | None = Field(default=None, min_length=1, max_length=80)
    replacement: str | None = Field(default=None, min_length=1, max_length=80)
    reference_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')

    @field_validator('find', 'replacement', mode='before')
    @classmethod
    def readable_word(cls, value, info):
        if value is None:
            return None
        word = unicodedata.normalize('NFC', value).strip() if isinstance(value, str) else ''
        pattern = _SPEECH_WORD if info.field_name == 'find' else _RENDER_WORD
        if not 1 <= len(word) <= 80 or not pattern.fullmatch(word):
            raise ValueError('Use one word (up to 80 characters) with optional internal apostrophes or hyphens.')
        return word

    @model_validator(mode='after')
    def compatible_controls(self):
        if self.replacement is not None and self.find is None:
            raise ValueError('Enter the word this pronunciation should replace.')
        if self.amount is not None and self.kind not in _SPEECH_TRAIT_TIMING:
            raise ValueError('Timing amount is available only for timing characteristics.')
        if self.event is not None and self.kind not in _SPEECH_TRAIT_EVENTS:
            raise ValueError('Choose a repetition or pause for a fluency or stuttering characteristic.')
        return self


class SpeechTraits(BaseModel):
    model_config = ConfigDict(extra='forbid')
    version: Literal[1] = 1
    rules: list[SpeechTraitRule] = Field(default_factory=list, max_length=48)

    @field_validator('version', mode='before')
    @classmethod
    def integer_version(cls, value):
        if type(value) is not int:
            raise ValueError('The speech characteristic settings version must be an integer.')
        return value

    @field_validator('rules')
    @classmethod
    def unique_targets(cls, value):
        keys = [(rule.language, rule.kind, (rule.find or '').casefold(),
                 rule.event or _SPEECH_TRAIT_EVENTS.get(rule.kind)) for rule in value]
        if len(keys) != len(set(keys)):
            raise ValueError('Use one rule for each language, characteristic, target word and event.')
        return value

    def check_references(self, allowed: set[str]) -> None:
        if any(rule.reference_id and rule.reference_id not in allowed for rule in self.rules):
            raise ValueError('Choose a recording from this voice for each speech characteristic.')

    @model_serializer(mode='wrap')
    def render_fields(self, handler):
        result = handler(self)
        result['rules'] = [{key: value for key, value in rule.items() if value is not None}
                           for rule in result['rules']]
        return result


class SpeechTraitRequest(BaseModel):
    profile_id: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_-]{1,80}$')
    speech_traits: SpeechTraits | None = None

    @model_validator(mode='after')
    def traits_require_profile(self):
        if self.speech_traits is not None and not self.profile_id:
            raise ValueError('Choose a saved voice to apply speech characteristics.')
        return self


class GenerationOptions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    num_step: int = Field(default=32, ge=1, le=128)
    seed: int = Field(default=-1, ge=-1, le=4294967295)
    denoise: bool = True
    guidance_scale: float = Field(default=2.0, ge=0, le=10, allow_inf_nan=False)
    t_shift: float = Field(default=0.1, gt=0, le=1, allow_inf_nan=False)
    position_temperature: float = Field(default=5.0, ge=0, le=20, allow_inf_nan=False)
    class_temperature: float = Field(default=0.0, ge=0, le=5, allow_inf_nan=False)
    layer_penalty_factor: float = Field(default=5.0, ge=0, le=20, allow_inf_nan=False)
    preprocess_prompt: bool = True
    postprocess_output: bool = True
    pad_duration: float = Field(default=0.1, ge=0, le=2, allow_inf_nan=False)
    fade_duration: float = Field(default=0.1, ge=0, le=1, allow_inf_nan=False)
    audio_chunk_duration: float = Field(default=15.0, ge=3, le=60, allow_inf_nan=False)
    audio_chunk_threshold: float = Field(default=30.0, ge=3, le=120, allow_inf_nan=False)
    duration: float | None = Field(default=None, ge=0.25, le=300, allow_inf_nan=False)
    language_id: str | None = Field(default=None, min_length=2, max_length=30, pattern=r"^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$")
    instruct: str | None = Field(default=None, max_length=500)
    normalize_text: bool = False
    experimental_preset: Literal['cpu10'] | None = None

    @field_validator('language_id')
    @classmethod
    def canonical_language(cls, value):
        from .language_codes import canonical_language_id
        return canonical_language_id(value)

    @model_serializer(mode='wrap')
    def explicit_experiment(self, handler):
        result = handler(self)
        if self.experimental_preset is None:
            result.pop('experimental_preset', None)
        return result

    @model_validator(mode="before")
    @classmethod
    def legacy_options(cls, value):
        if not isinstance(value, dict):
            return value
        result = dict(value)
        for old, new in (("nfe_step", "num_step"), ("cfg_strength", "guidance_scale"), ("remove_silence", "postprocess_output")):
            if old in result:
                if new not in result:
                    result[new] = result[old]
                result.pop(old)
        for retired in ("sway_sampling_coef", "target_rms", "cross_fade_duration"):
            result.pop(retired, None)
        return result

    @model_validator(mode="after")
    def chunk_bounds(self):
        if self.experimental_preset == 'cpu10' and (self.num_step != 10 or self.guidance_scale != 2.5):
            raise ValueError('CPU10 uses 10 steps and guidance 2.5. Clear the experimental preset before changing these controls.')
        if self.audio_chunk_threshold < self.audio_chunk_duration:
            raise ValueError("The long-text threshold must be at least the chunk duration.")
        if self.instruct is not None:
            self.instruct = self.instruct.strip() or None
        return self


class SpeechSegment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=5000)
    reference_id: str = Field(min_length=1, max_length=80, pattern=r"^[a-zA-Z0-9_-]+$")
    emotion: Emotion = "neutral"
    speech_type: SpeechType = "normal"
    speed: float | None = Field(default=None, ge=0.5, le=2, allow_inf_nan=False)
    intonation: Literal['statement', 'question', 'exclamation'] = 'statement'
    acting_cue: FishActingCue | None = None
    pause_after_ms: int = Field(default=0, ge=0, le=1200, strict=True,
        description='Target pause at the join. Retained quiet edges count toward it; raw output adds the literal gap.')

    @field_validator("text")
    @classmethod
    def meaningful_span(cls, value):
        if not value.strip():
            raise ValueError("Each speech segment needs spoken text.")
        # Boundaries include their original whitespace, so joining preserves the
        # source text exactly rather than rewriting the donor's words.
        return value


class SynthesisRequest(SpeechTraitRequest):
    text: str = Field(min_length=1, max_length=5000)
    reference_id: str
    checkpoint_id: str = "omnivoice"
    speed: float = Field(default=1.0, ge=0.5, le=2)
    generation: GenerationOptions | None = None
    mood: FishMood | None = None
    mood_intensity: MoodIntensity | None = None
    fish_director_cues: bool = Field(default=False, strict=True, exclude=True,
        description="Interpret authored Fish delivery directions in this private synthesis HTTP request.")
    segments: list[SpeechSegment] | None = Field(default=None, min_length=1, max_length=24)
    align_words: bool = Field(default=True, strict=True,
        description="Request audio-derived word timestamps. Turn off only when the consumer does not use them; speech audio is unchanged.")

    @field_validator("text")
    @classmethod
    def meaningful_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Enter some text to speak.")
        return value.strip()

    @model_validator(mode="wrap")
    @classmethod
    def segment_text_matches(cls, value, handler):
        result = handler(value)
        if result.segments is not None:
            original = value.get("text") if isinstance(value, dict) else value.text
            if "".join(segment.text for segment in result.segments) != original:
                raise ValueError("Speech segments must preserve the complete text in its original order.")
            result.text = original
        return result


class ScriptBlock(BaseModel):
    id: str = Field(min_length=1, max_length=100)
    text: str = Field(min_length=1, max_length=1000)
    segments: list[SpeechSegment] | None = Field(default=None, min_length=1, max_length=24)

    @field_validator('text')
    @classmethod
    def meaningful_text(cls, value):
        if not value.strip():
            raise ValueError('Each subtitle block needs text to speak.')
        return value

    @model_validator(mode="after")
    def segment_text_matches(self):
        if self.segments is not None and "".join(segment.text for segment in self.segments) != self.text:
            raise ValueError("Timeline delivery sections must preserve their block's complete text.")
        return self


class TimelineRequest(SpeechTraitRequest):
    reference_id: str
    checkpoint_id: str = "omnivoice"
    speed: float = Field(default=1, ge=0.5, le=2)
    generation: GenerationOptions | None = None
    mood: FishMood | None = None
    mood_intensity: MoodIntensity | None = None
    reuse_cues: bool = Field(default=True, strict=True)
    force_regenerate: bool = Field(default=False, strict=True)
    blocks: list[ScriptBlock] = Field(min_length=1, max_length=100)

    @field_validator("blocks")
    @classmethod
    def bounded_script(cls, value: list[ScriptBlock]) -> list[ScriptBlock]:
        if sum(len(b.text) for b in value) > 20000:
            raise ValueError("A timeline can contain at most 20,000 characters.")
        if len({b.id for b in value}) != len(value):
            raise ValueError("Timeline block IDs must be unique.")
        return value


class FishInstallRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    model_path: str | None = Field(default=None, min_length=1, max_length=4096, pattern=r'^[^\x00-\x1f]+$')


class VoiceSample(BaseModel):
    model_config = ConfigDict(extra="forbid")
    reference_id: str = Field(min_length=1, max_length=80, pattern=r"^[a-zA-Z0-9_-]+$")
    emotion: Emotion = "neutral"
    speech_type: SpeechType = "normal"
    label: str = Field(default="", max_length=80)
    language_id: str | None = Field(default=None, min_length=2, max_length=30,
        pattern=r"^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$")

    @field_validator("label")
    @classmethod
    def readable_label(cls, value):
        value = value.strip()
        if any(ord(character) < 32 for character in value):
            raise ValueError("Use a short sample label without control characters.")
        return value


class VoiceProfile(BaseModel):
    speaker_confirmations: list[Annotated[str, Field(pattern=r'^[a-f0-9]{64}$')]] = Field(default_factory=list, max_length=11)
    request_id: Annotated[str, Field(strict=True, pattern=r"^[a-f0-9]{32}$")] | None = None
    name: str = Field(min_length=1, max_length=80)
    reference_id: str
    checkpoint_id: str = "omnivoice"
    speed: float = Field(default=1, ge=0.5, le=2)
    samples: list[VoiceSample] = Field(default_factory=list, max_length=12)
    generation: GenerationOptions | None = None
    speech_traits: SpeechTraits | None = None

    @field_validator("name")
    @classmethod
    def readable_name(cls, value):
        value = value.strip()
        if not value or any(ord(character) < 32 for character in value):
            raise ValueError("Give the voice profile a name without control characters.")
        return value

    @model_validator(mode="after")
    def unique_samples(self):
        identifiers = [sample.reference_id for sample in self.samples]
        if len(identifiers) != len(set(identifiers)):
            raise ValueError("Add each recording only once. Different recordings may share an emotion and speech type.")
        if len(set([self.reference_id, *identifiers])) > 12:
            raise ValueError("A voice profile can use at most 12 recordings, including its primary recording.")
        if self.speech_traits:
            self.speech_traits.check_references({self.reference_id, *identifiers})
        return self


class VoiceGenerationSettings(BaseModel):
    """Settings-only snapshot; null generation means native engine defaults."""
    model_config = ConfigDict(extra="forbid")
    generation: GenerationOptions | None
    speed: float = Field(ge=0.5, le=2, allow_inf_nan=False, strict=True)
    speech_traits: SpeechTraits | None = None


class VoiceGenerationSettingsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    generation: GenerationOptions | None = None
    speed: float = Field(default=1, ge=0.5, le=2, allow_inf_nan=False, strict=True)
    speech_traits: SpeechTraits | None = None
    expected_settings: VoiceGenerationSettings | None = None

    @model_validator(mode="after")
    def has_settings(self):
        if not self.model_fields_set & {"generation", "speed", "speech_traits"}:
            raise ValueError("Choose generation settings, speaking speed or speech characteristics to save.")
        return self


class VoiceRule(BaseModel):
    min_amount: float = Field(default=0, ge=0, le=1000000, allow_inf_nan=False)
    command: str | None = Field(default=None, max_length=50)
    tier: str | None = Field(default=None, max_length=50)
    profile_id: str | None = None
    appearance_id: str | None = None
    sound_id: str | None = None
    sound_mode: Literal['default', 'none', 'custom'] = 'default'
    display_seconds: float | None = Field(default=None, ge=2, le=120, allow_inf_nan=False)
    cooldown_seconds: float | None = Field(default=None, ge=0, le=60, allow_inf_nan=False)


class AppearancePreset(BaseModel):
    id: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,80}$")
    name: str = Field(min_length=1, max_length=80)
    appearance: LiveAppearance


class ModerationSettings(BaseModel):
    filtering_enabled: bool = True
    patterns: list[str] = Field(default_factory=list, max_length=30)
    banned_words: list[str] = Field(default_factory=list, max_length=100)
    filter_mode: Literal["scrub", "reject"] = "scrub"
    special_char_mode: Literal["allow_all", "block_list", "allow_list"] = "allow_all"
    special_characters: str = Field(default="", max_length=256)

    @field_validator("banned_words")
    @classmethod
    def literal_words(cls, values: list[str]) -> list[str]:
        result = []
        seen = set()
        for value in values:
            value = unicodedata.normalize("NFC", value).strip()
            if not 1 <= len(value) <= 80:
                raise ValueError("Each banned word or phrase must use 1–80 characters.")
            if value.casefold() not in seen:
                result.append(value)
                seen.add(value.casefold())
        return result


MAX_APPEARANCE_PRESETS = 20


class LiveSettings(ModerationSettings):
    rules: list[VoiceRule] = Field(default_factory=list, max_length=30)
    default_profile_id: str | None = None
    appearances: list[AppearancePreset] = Field(default_factory=list, max_length=MAX_APPEARANCE_PRESETS)
    default_appearance_id: str | None = None
    alert_sound_id: str | None = None

    @model_validator(mode="after")
    def unique_appearance_ids(self):
        identifiers = {preset.id for preset in self.appearances}
        if len(identifiers) != len(self.appearances):
            raise ValueError("Overlay preset IDs must be unique.")
        if self.default_appearance_id and self.default_appearance_id not in identifiers:
            raise ValueError("Default overlay preset not found.")
        if any(rule.appearance_id and rule.appearance_id not in identifiers for rule in self.rules):
            raise ValueError("A voice rule references a missing overlay preset.")
        return self


class DonationRequest(BaseModel):
    kind: Literal["donation", "reply"] = "donation"
    user: str = Field(min_length=1, max_length=80)
    amount: float = Field(default=5, ge=0, le=1000000, allow_inf_nan=False)
    text: str = Field(min_length=1, max_length=1000)
    profile_id: str | None = None
    tier: str | None = Field(default=None, max_length=50)
    currency: str = Field(default="USD", pattern=r"^[A-Z]{3}$")
    is_test: bool = False

    @model_validator(mode="after")
    def replies_have_no_financial_value(self):
        if self.kind == "reply":
            self.amount = 0
        return self


class ModerationPreview(BaseModel):
    text: str = Field(min_length=1, max_length=1000)
    settings: ModerationSettings | None = None


class TrainingRequest(BaseModel):
    reserve_evaluation_sentence: bool = False
    request_id: Annotated[str, Field(strict=True, pattern=r"^[a-f0-9]{32}$")] | None = None
    name: str = Field(min_length=1, max_length=80)
    checkpoint_id: str = "omnivoice"
    reference_ids: list[str] = Field(default_factory=list, max_length=1000)
    dataset_ids: list[str] = Field(default_factory=list, max_length=100)
    epochs: int = Field(default=10, ge=1, le=1000)
    language_id: str | None = None
    lora_r: int = Field(default=16, ge=4, le=64, strict=True)
    lora_alpha: int = Field(default=32, ge=1, le=128, strict=True)
    lora_dropout: float = Field(default=0.05, ge=0, le=0.3, allow_inf_nan=False)
    learning_rate: float = Field(default=1e-4, ge=1e-6, le=1e-3, allow_inf_nan=False)

    @field_validator("language_id")
    @classmethod
    def supported_training_language(cls, value):
        from .training_checks import training_language
        return training_language(value)


class OverlaySoundtrack(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    intro_mode: Literal["inherit", "custom", "off"] = "inherit"
    intro_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,80}$")
    intro_volume: float | None = Field(default=None, ge=0, le=1)
    background_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,80}$")
    background_volume: float = Field(default=0.18, ge=0, le=1)
    loop_background: bool = True
    duck_background: bool = True


class LiveAppearance(BaseModel):
    block_layout: Literal["stack", "media-left", "media-right", "lower-third"] = "stack"
    block_order: list[Literal["visual", "supporter", "message", "headline", "divider", "sticker", "note",
                              "amount", "event", "initials", "channel", "timestamp", "progress"]] = Field(
        default_factory=lambda: ["visual", "supporter", "message"], min_length=1, max_length=13)
    supporter_format: Literal["full", "name", "amount"] = "full"
    headline_text: str = Field(default="New supporter", max_length=80)
    note_text: str = Field(default="Thanks for the support!", max_length=120)
    divider_style: Literal["line", "dash", "gradient"] = "line"
    sticker_icon: Literal["star", "heart", "sparkles", "crown", "gamepad", "mic", "gift", "flame"] = "star"
    sticker_asset: str | None = None
    sticker_size: int = Field(default=48, ge=24, le=160)
    caption_color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")
    panel_padding: int | None = Field(default=None, ge=0, le=64)
    block_gap: int | None = Field(default=None, ge=0, le=32)
    amount_style: Literal["pill", "ticket", "plain"] = "pill"
    event_donation_text: str = Field(default="Donation", max_length=36)
    event_reply_text: str = Field(default="AI reply", max_length=36)
    initials_shape: Literal["circle", "rounded", "square"] = "circle"
    channel_text: str = Field(default="Your channel", max_length=48)
    timestamp_format: Literal["24h", "12h"] = "24h"
    progress_style: Literal["bar", "segments"] = "bar"

    @field_validator("block_order")
    @classmethod
    def unique_blocks(cls, value):
        if len(set(value)) != len(value):
            raise ValueError("Each overlay block can appear once.")
        return value

    soundtrack: OverlaySoundtrack | None = None
    avatar: str = Field(default="cat", min_length=1, max_length=80)
    visualizer: Literal["bars", "circle", "waveform", "avatar"] = "avatar"
    typography: Literal["neon", "comic", "kinetic", "matrix"] = "kinetic"
    accent: str = Field(default="#ef957f", pattern=r"^#[0-9a-fA-F]{6}$")
    width: int = Field(default=720, ge=240, le=1920)
    height: int = Field(default=420, ge=240, le=1080)
    position_x: float = Field(default=50, ge=0, le=100)
    position_y: float = Field(default=50, ge=0, le=100)
    background_color: str = Field(default="#141619", pattern=r"^#[0-9a-fA-F]{6}$")
    background_opacity: float = Field(default=0, ge=0, le=1)
    background_style: Literal["solid", "gradient", "grid", "dots"] = "solid"
    background_asset: str | None = None
    background_fit: Literal["cover", "contain"] = "cover"
    background_image_opacity: float = Field(default=1, ge=0, le=1)
    border_style: Literal["none", "solid", "glow", "double"] = "none"
    border_radius: int = Field(default=16, ge=0, le=64)
    font_family: Literal["sans", "serif", "mono"] = "serif"
    motion: Literal["system", "reduced", "full"] = "system"
    align: Literal["left", "center", "right"] = "center"
    font_size: int = Field(default=28, ge=12, le=96)
    enter_animation: Literal["fade", "slide", "pop", "none", "slide-left", "zoom", "bounce", "flip",
                             "wipe", "iris", "drop", "swing", "unfold", "glide-right"] = "fade"
    exit_animation: Literal["fade", "slide", "none", "slide-right", "shrink", "blur",
                            "wipe", "iris", "drop", "tilt", "fold"] = "fade"
    text_animation: Literal["none", "typewriter", "words", "fade", "rise", "bounce", "blur",
                            "wipe", "pop", "tilt", "glide", "roll", "stretch", "spotlight"] = "words"
    text_reveal_ms: int = Field(default=350, ge=0, le=1500)
    head_motion: Literal["classic", "still", "nod", "sway", "spring", "pulse", "drift", "tilt"] = "classic"
    head_frame: Literal["open", "square", "rounded", "circle"] = "open"
    head_zoom: float = Field(default=1, ge=0.5, le=2)
    head_pan_x: float = Field(default=0, ge=-50, le=50)
    head_pan_y: float = Field(default=0, ge=-50, le=50)
    head_flip: bool = False
    head_rotation: float = Field(default=0, ge=-30, le=30)
    head_hue: float = Field(default=0, ge=-180, le=180)
    head_color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")
    head_hair: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")
    head_skin: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")
    head_intensity: float = Field(default=1, ge=0, le=2)
    head_sensitivity: float = Field(default=1, ge=0.25, le=3)
    enter_ms: int = Field(default=400, ge=0, le=3000)
    exit_ms: int = Field(default=400, ge=0, le=3000)
    custom_assets: list[str] = Field(default_factory=list, max_length=4)

    @field_validator("custom_assets")
    @classmethod
    def image_data_only(cls, values: list[str]) -> list[str]:
        import base64
        import re
        for value in values:
            if len(value) > 1400000 or not re.match(r"^data:image/(png|jpeg|webp|gif);base64,", value):
                raise ValueError("Overlay images must be PNG, JPEG, WebP or GIF, each under 1 MB.")
            try:
                decoded = base64.b64decode(value.split(",", 1)[1], validate=True)
            except ValueError as error:
                raise ValueError("Custom avatar image data is invalid.") from error
            if len(decoded) > 1024 * 1024:
                raise ValueError("Custom avatar images must each be under 1 MB.")
            if not (decoded.startswith(b"\x89PNG\r\n\x1a\n") or decoded.startswith(b"\xff\xd8\xff") or (decoded.startswith(b"RIFF") and decoded[8:12] == b"WEBP") or (decoded[:6] in (b"GIF87a", b"GIF89a") and len(decoded) >= 10 and 0 < int.from_bytes(decoded[6:8], "little") <= 1024 and 0 < int.from_bytes(decoded[8:10], "little") <= 1024)):
                raise ValueError("Custom avatar data is not a supported image.")
        return values

    @field_validator("background_asset", "sticker_asset")
    @classmethod
    def background_image_data(cls, value: str | None) -> str | None:
        if value is not None:
            cls.image_data_only([value])
        return value


AppearancePreset.model_rebuild()
LiveSettings.model_rebuild()
