"""Persistent stream goals and honestly labelled retained-history statistics."""
import asyncio
import re
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .storage import Store, new_id, safe_id
from .live_queue import retained_alerts
from .live_history_art import history_sizes
from .live_supporter import historical_supporter, is_test_donation
from .stream_counters import counter_widget

router = APIRouter(prefix="/api/streamer", tags=["Streamer dashboard"])


def money(value) -> float:
    return float(Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def public_donation(item: dict, *, summary=False) -> dict:
    if summary:
        fields = ('id', 'user', 'amount', 'text', 'profile_id', 'created_at', 'currency', 'source',
                  'provider_event_id', 'appearance_id', 'kind', 'tier', 'status', 'delivery_phase', 'audio_status')
        return {**{key: item[key] for key in fields if key in item}, 'is_test': is_test_donation(item)}
    return {**{key: value for key, value in item.items() if not key.startswith("_")}, "is_test": is_test_donation(item)}


def widget_key(kind, identifier=None, currency=None):
    from .stream_widget_tools import ACTIVITY_LIMITS

    if kind == 'countdown':
        return kind, ''
    if kind == 'activity' and identifier in ACTIVITY_LIMITS:
        return kind, identifier
    if kind in ('goal', 'counter') and identifier and re.fullmatch(r'[a-zA-Z0-9_-]{1,80}', identifier):
        return kind, identifier
    if kind == 'total' and re.fullmatch(r'[A-Z]{3}', currency or ''):
        return kind, currency
    if kind == 'recent':
        return kind, ''
    raise ValueError('Choose a saved goal or counter, latest supporter, or a three-letter contribution currency.')


def widget_snapshot(store, key):
    kind, selection = key
    if kind in {'countdown', 'activity'}:
        from .stream_widget_tools import activity_snapshot, countdown_snapshot
        return countdown_snapshot(store) if kind == 'countdown' else activity_snapshot(store, selection)
    if kind == 'counter':
        return counter_widget(store, selection)
    if kind == 'goal':
        goal = next((g for g in store.data.get('streamer_goals', []) if g['id'] == selection), None)
        return {'goal': {k: goal[k] for k in ('id','name','currency','current_amount','target_amount')} if goal else None}
    if kind == 'total':
        total = sum((Decimal(str(item['amount'])) for item in store.data.get('donations', ())
                     if item.get('kind', 'donation') == 'donation' and not is_test_donation(item)
                     and item.get('currency', 'USD') == selection), Decimal(0))
        return {'currency': selection, 'amount': money(total)}
    if 'live_latest_supporter' in store.data:
        return {'recent': store.data['live_latest_supporter']}
    return {'recent': historical_supporter(store.data)}


class WidgetFeed:
    """Each OBS widget gets only its own latest on-screen value."""
    def __init__(self, store):
        self.store = store
        self.subscribers = {}

    def subscribe(self, key):
        queue = asyncio.Queue(maxsize=1)
        value = widget_snapshot(self.store, key)
        self.subscribers[queue] = (key, value)
        queue.put_nowait({'type': 'widget', 'value': value})
        return queue

    def refresh(self, *kinds):
        values = {}
        for queue, (key, previous) in self.subscribers.items():
            if key[0] not in kinds:
                continue
            if key not in values:
                values[key] = widget_snapshot(self.store, key)
            value = values[key]
            if previous != value:
                self.subscribers[queue] = (key, value)
                if queue.full():
                    queue.get_nowait()
                queue.put_nowait({'type': 'widget', 'value': value})


@router.get('/widget')
async def widget(request: Request, kind: str, id: str | None = None, currency: str | None = None):
    if kind in {'countdown','counter'}:
        raise HTTPException(410, 'Open Lyv! for standalone production widgets.')
    try:
        key = widget_key(kind, id, currency)
    except ValueError as error:
        if kind == 'activity':
            raise HTTPException(400, 'Choose 3, 5 or 8 recent events.') from None
        raise HTTPException(422, str(error)) from None
    return widget_snapshot(request.app.state.store, key)


class GoalCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    name: str = Field(min_length=1, max_length=80)
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    target_amount: float = Field(gt=0, le=1000000000, allow_inf_nan=False)
    active: bool = True
    include_test: bool = False

    @field_validator("name")
    @classmethod
    def meaningful_name(cls, value):
        if not value.strip():
            raise ValueError("Give your goal a name.")
        return value.strip()

    @field_validator("target_amount")
    @classmethod
    def target_has_value(cls, value):
        value = money(value)
        if value < 0.01:
            raise ValueError("The target amount must be at least 0.01.")
        return value


class GoalPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    name: str | None = Field(default=None, min_length=1, max_length=80)
    currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    target_amount: float | None = Field(default=None, gt=0, le=1000000000, allow_inf_nan=False)
    active: bool | None = None
    include_test: bool | None = None

    @field_validator("name")
    @classmethod
    def meaningful_name(cls, value):
        return GoalCreate.meaningful_name(value) if value is not None else value

    @field_validator("target_amount")
    @classmethod
    def target_has_value(cls, value):
        return GoalCreate.target_has_value(value) if value is not None else value


def commit_donation(store: Store, item: dict, *, enqueue: bool = False) -> tuple[dict, bool]:
    """Commit history, goal totals and provider idempotency in one atomic write."""
    with store.lock:
        previous_history = store.data["donations"]
        previous_goals = store.data.get("streamer_goals", [])
        previous_ledger = store.data.get("streamer_tip_ledger", {})
        previous_alerts = store.data.get("live_alerts", [])
        key = f"{item['source']}:{item['provider_event_id']}" if item.get("provider_event_id") is not None else None
        if key and key in previous_ledger:
            return {"id": previous_ledger[key], "duplicate": True}, False
        goals = []
        changed = False
        for goal in previous_goals:
            if not item.get('_launchpad_replay') and item.get("kind", "donation") == "donation" and goal["active"] and goal["currency"] == item["currency"] and (not item.get("is_test", False) or goal["include_test"]):
                goal = {**goal, "current_amount": money(Decimal(str(goal["current_amount"])) + Decimal(str(item["amount"])))}
                changed = True
            goals.append(goal)
        ledger = {**previous_ledger, key: item["id"]} if key else previous_ledger
        history = [*previous_history, item][-500:]
        kept = []
        size = 0
        for donation, item_size in history_sizes(reversed(history)):
            if kept and size + item_size > 8 * 1024 * 1024:
                break
            size += item_size
            kept.append(donation)
        try:
            store.data["donations"] = list(reversed(kept))
            store.data["streamer_goals"] = goals
            store.data["streamer_tip_ledger"] = ledger
            if enqueue:
                store.data["live_alerts"] = retained_alerts([*previous_alerts, item])
            store.save()
        except BaseException:
            store.data["donations"] = previous_history
            store.data["streamer_goals"] = previous_goals
            store.data["streamer_tip_ledger"] = previous_ledger
            store.data["live_alerts"] = previous_alerts
            raise
    from .observability import observe
    observe(store, category='stream', event='alert_received', message='An alert was saved to local history.',
            details={'status': item.get('status'), 'queued': enqueue, 'is_test': bool(item.get('is_test')),
                     'provider': item.get('source'), 'goals_changed': changed})
    return item, changed


async def goal_event(request: Request):
    await request.app.state.events.publish({"type": "goals", "goals": request.app.state.store.data.get("streamer_goals", [])})


@router.get("/goals")
async def goals(request: Request):
    return request.app.state.store.data.get("streamer_goals", [])


@router.post("/goals", status_code=201)
async def create_goal(payload: GoalCreate, request: Request):
    store = request.app.state.store
    item = {"id": new_id(), **payload.model_dump(), "current_amount": 0, "created_at": datetime.now(timezone.utc).isoformat()}
    with store.lock:
        previous = store.data.get("streamer_goals", [])
        try:
            store.data["streamer_goals"] = [*previous, item]
            store.save()
        except BaseException:
            store.data["streamer_goals"] = previous
            raise
    await goal_event(request)
    return item


@router.patch("/goals/{goal_id}")
async def update_goal(goal_id: str, payload: GoalPatch, request: Request):
    safe_id(goal_id)
    store = request.app.state.store
    changes = payload.model_dump(exclude_unset=True)
    if any(value is None for value in changes.values()):
        raise ValueError("Goal fields cannot be cleared. Use a valid value or leave the field unchanged.")
    with store.lock:
        previous = store.data.get("streamer_goals", [])
        current = next((goal for goal in previous if goal["id"] == goal_id), None)
        if current is None:
            raise HTTPException(404, "Goal not found.")
        checked = GoalCreate.model_validate({**{key: current[key] for key in GoalCreate.model_fields}, **changes})
        if checked.currency != current["currency"] and current["current_amount"] != 0:
            raise HTTPException(409, "A goal with contributions keeps its currency. Create a new goal for another currency.")
        item = {**current, **checked.model_dump()}
        try:
            store.data["streamer_goals"] = [item if goal["id"] == goal_id else goal for goal in previous]
            store.save()
        except BaseException:
            store.data["streamer_goals"] = previous
            raise
    await goal_event(request)
    return item


@router.delete("/goals/{goal_id}")
async def delete_goal(goal_id: str, request: Request):
    safe_id(goal_id)
    store = request.app.state.store
    with store.lock:
        previous = store.data.get("streamer_goals", [])
        if not any(goal["id"] == goal_id for goal in previous):
            raise HTTPException(404, "Goal not found.")
        try:
            store.data["streamer_goals"] = [goal for goal in previous if goal["id"] != goal_id]
            store.save()
        except BaseException:
            store.data["streamer_goals"] = previous
            raise
    await goal_event(request)
    return {"id": goal_id, "deleted": True}


@router.get("/dashboard")
async def dashboard(request: Request, include_test: bool = False, view: Literal['full','summary'] = 'full'):
    store = request.app.state.store
    history = [item for item in store.data["donations"] if item.get("kind", "donation") == "donation" and not item.get('_launchpad_replay')
               and (include_test or not is_test_donation(item))]
    today = datetime.now(timezone.utc).date().isoformat()

    def totals(items):
        result = {}
        for item in items:
            currency = item.get("currency", "USD")
            entry = result.setdefault(currency, {"currency": currency, "amount": Decimal(0), "count": 0})
            entry["amount"] += Decimal(str(item["amount"]))
            entry["count"] += 1
        return [{**entry, "amount": money(entry["amount"])} for _, entry in sorted(result.items())]

    return {"period": "retained_history", "include_test": include_test, "donation_count": len(history), "today_timezone": "UTC", "today_date": today,
            "totals": totals(history), "today_totals": totals([item for item in history if item["created_at"][:10] == today]),
            "recent": [public_donation(item, summary=view=='summary') for item in reversed(history[-50:])],
            "goals": store.data.get("streamer_goals", [])}
