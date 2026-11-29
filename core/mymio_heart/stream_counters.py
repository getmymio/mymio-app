"""Saved stream counters for desktop controls, chat commands and OBS widgets."""

from __future__ import annotations

import asyncio
import re
import unicodedata
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .launchpad_network import desktop_request
from .storage import new_id

router = APIRouter(prefix='/api/streamer/counters', tags=['Stream counters'])
DATA_KEY = 'stream_counters'
MAX_COUNTERS = 40
COUNTER_LIMIT = 999_999_999
CounterValue = Annotated[int, Field(ge=-COUNTER_LIMIT, le=COUNTER_LIMIT)]


class CounterName(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=60)

    @field_validator('name')
    @classmethod
    def plain_name(cls, value):
        if not all(character.isprintable() for character in value):
            raise ValueError('Use a name on one line.')
        return value


class CounterCreate(CounterName):
    value: CounterValue = 0


class CounterAdjust(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    operation: Literal['add', 'set', 'reset']
    amount: CounterValue = 0
    expected_value: CounterValue | None = None


def counter_widget(store, identifier):
    row = next((item for item in store.data.get(DATA_KEY, ()) if item['id'] == identifier), None)
    return {'counter': {key: row[key] for key in ('name', 'value')} if row else None}


def counter_by_slug(store, slug):
    return next((item for item in store.data.get(DATA_KEY, ()) if item['slug'] == slug.lower()), None)


def _new_slug(name, counters):
    ascii_name = unicodedata.normalize('NFKD', name.casefold()).encode('ascii', 'ignore').decode('ascii')
    base = re.sub(r'[^a-z0-9]+', '-', ascii_name).strip('-')[:26].rstrip('-') or 'counter'
    used = {row['slug'] for row in counters}
    for number in range(1, MAX_COUNTERS + 1):
        slug = base if number == 1 else f'{base}-{number}'
        if slug not in used:
            return slug


class StreamCounters:
    def __init__(self, store, changed=None):
        self.store = store
        self.changed = changed

    def snapshot(self):
        return {'counters': [row.copy() for row in self.store.data.get(DATA_KEY, ())]}

    def _change(self, transform):
        with self.store.lock:
            previous = self.store.data.get(DATA_KEY)
            updated, result = transform(previous or [])
            if updated == previous:
                return result
            self.store.data[DATA_KEY] = updated
            try:
                self.store.save()
            except BaseException as error:
                if previous is None:
                    self.store.data.pop(DATA_KEY, None)
                else:
                    self.store.data[DATA_KEY] = previous
                if isinstance(error, OSError):
                    raise HTTPException(503, 'Mymio could not save the counter. Try again after checking local storage.') from None
                raise
        return result

    async def _write(self, transform):
        task = asyncio.create_task(asyncio.to_thread(self._change, transform))

        def notify(completed):
            if not completed.cancelled() and completed.exception() is None and self.changed:
                self.changed()

        task.add_done_callback(notify)
        return await asyncio.shield(task)

    @staticmethod
    def _name_available(counters, name, *, except_id=None):
        if any(row['id'] != except_id and row['name'].casefold() == name.casefold() for row in counters):
            raise HTTPException(409, 'A counter already uses that name.')

    @staticmethod
    def _index(counters, identifier):
        for index, row in enumerate(counters):
            if row['id'] == identifier:
                return index
        raise HTTPException(404, 'This counter is unavailable. Refresh the list and choose a saved counter.')

    async def create(self, payload):
        def transform(counters):
            if len(counters) >= MAX_COUNTERS:
                raise HTTPException(409, f'Mymio can keep up to {MAX_COUNTERS} stream counters.')
            self._name_available(counters, payload.name)
            row = {'id': new_id(), 'name': payload.name, 'slug': _new_slug(payload.name, counters), 'value': payload.value}
            return [*counters, row], {'counter': row.copy(), 'message': f'Created {payload.name}.'}

        return await self._write(transform)

    async def rename(self, identifier, payload):
        def transform(counters):
            index = self._index(counters, identifier)
            self._name_available(counters, payload.name, except_id=identifier)
            updated = list(counters)
            row = {**updated[index], 'name': payload.name}
            updated[index] = row
            return updated, {'counter': row.copy(), 'message': f'Saved {payload.name}.'}

        return await self._write(transform)

    async def adjust(self, identifier, *, operation, amount=0, expected_value=None):
        args = CounterAdjust(operation=operation, amount=amount, expected_value=expected_value)

        def transform(counters):
            index = self._index(counters, identifier)
            row = counters[index]
            if args.expected_value is not None and row['value'] != args.expected_value:
                raise HTTPException(409, 'The counter changed in another control. Refresh it before replacing its value.')
            if args.operation == 'add':
                value = row['value'] + args.amount
                if abs(value) > COUNTER_LIMIT:
                    raise HTTPException(409, f'Keep the counter between {-COUNTER_LIMIT:,} and {COUNTER_LIMIT:,}.')
            else:
                value = 0 if args.operation == 'reset' else args.amount
            updated = list(counters)
            updated[index] = {**row, 'value': value}
            return updated, {'counter': updated[index].copy(), 'message': f'{row["name"]} is now {value:,}.'}

        return await self._write(transform)

    async def remove(self, identifier):
        def transform(counters):
            index = self._index(counters, identifier)
            return counters[:index] + counters[index+1:], {'message': f'Removed {counters[index]["name"]}.'}

        return await self._write(transform)


def _desktop(request, *, changing=False):
    desktop_request(request, changing=changing)
    return request.app.state.stream_counters


@router.get('')
async def list_counters(request: Request):
    return JSONResponse(_desktop(request).snapshot(), headers={'Cache-Control': 'no-store'})


@router.post('', status_code=201)
async def create_counter(payload: CounterCreate, request: Request):
    return await _desktop(request, changing=True).create(payload)


@router.patch('/{identifier}')
async def rename_counter(identifier: str, payload: CounterName, request: Request):
    return await _desktop(request, changing=True).rename(identifier, payload)


@router.post('/{identifier}/adjust')
async def adjust_counter(identifier: str, payload: CounterAdjust, request: Request):
    return await _desktop(request, changing=True).adjust(identifier, **payload.model_dump())


@router.delete('/{identifier}')
async def remove_counter(identifier: str, request: Request):
    return await _desktop(request, changing=True).remove(identifier)
