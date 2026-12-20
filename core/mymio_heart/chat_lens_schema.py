"""The only response format allowed for local Chat Lens inference."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


MODE = 'chat-lens'
MODEL_BATCH_SIZE = 12
MAX_PICKS = 5
MAX_TOKENS = 112


class HighlightChoice(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)

    i: int = Field(ge=0, lt=MODEL_BATCH_SIZE)
    k: Literal['update', 'answer', 'question', 'context', 'moment']


class HighlightChoices(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)

    h: list[HighlightChoice] = Field(max_length=MAX_PICKS)
