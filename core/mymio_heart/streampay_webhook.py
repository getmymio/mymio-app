"""Validate paid StreamPay events against its documented webhook format."""

import hashlib
import json
import re
from collections.abc import Iterator
from datetime import datetime

from .donation_webhooks import DonationWebhook, _object, _tip, _verify

_ENVELOPE = ("event", "attempt", "webhook_id", "message_id", "data")
_MESSAGE = (
    "id", "nickname", "price", "price_after_commission", "original_message", "filtered_message",
    "payment_method", "goal", "paid_at", "created_at",
)
_ID_NAME = ("id", "name")
_ID = re.compile(r"[a-zA-Z0-9_-]{1,160}")
_PRICE = re.compile(r"[0-9]{1,12}(?:\.[0-9]{1,2})?")
_TIMESTAMP = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})"
)


def _unique_object(pairs: list[tuple[str, object]]) -> dict:
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("Duplicate StreamPay field.")
    return value


def _fields(value: object, keys: tuple[str, ...]) -> dict:
    value = _object(value)
    # The provider signs ordered values without field names. Bind each value to
    # its documented field and position before accepting an event.
    if tuple(value) != keys:
        raise ValueError("Unexpected StreamPay fields.")
    return value


def _identifier(value: object) -> str:
    if type(value) is int and value > 0:
        value = str(value)
    if not isinstance(value, str) or _ID.fullmatch(value) is None:
        raise ValueError("Invalid StreamPay identifier.")
    return value


def _price(value: object) -> str:
    if not isinstance(value, str) or _PRICE.fullmatch(value) is None:
        raise ValueError("Invalid StreamPay price.")
    return value


def _timestamp(value: object) -> None:
    if not isinstance(value, str) or _TIMESTAMP.fullmatch(value) is None:
        raise ValueError("Invalid StreamPay timestamp.")
    datetime.fromisoformat(value)


def _signature_values(value: object) -> Iterator[bytes]:
    if isinstance(value, dict):
        for child in value.values():
            yield from _signature_values(child)
    elif isinstance(value, list):
        for child in value:
            yield from _signature_values(child)
    else:
        text = "" if value is None else str(value)
        if "|" in text:
            raise ValueError("StreamPay cannot distinguish field separators from this value.")
        yield text.encode("utf-8")


def parse_streampay(raw: bytes, secret: bytes) -> DonationWebhook | None:
    """Read StreamPay's signed JSON without trusting unsigned field boundaries."""
    event = _object(json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object))
    signature = event.pop("signature", None)
    _fields(event, _ENVELOPE)
    # https://wiki.streampay.pl/pl/api/webhooks
    signed = b"|".join([*_signature_values(event), secret])
    expected = hashlib.sha256(signed).hexdigest().encode("ascii")
    _verify(signature.lower() if isinstance(signature, str) else signature, expected)
    if event["event"] != "message:new":
        return None

    if type(event["attempt"]) is not int or event["attempt"] < 1:
        raise ValueError("Invalid StreamPay delivery attempt.")
    _identifier(event["webhook_id"])
    _identifier(event["message_id"])
    data = _fields(event["data"], _MESSAGE)
    payment_method = _fields(data["payment_method"], _ID_NAME)
    goal = _fields(data["goal"], _ID_NAME)
    _identifier(payment_method["id"])
    if goal["id"] is not None:
        _identifier(goal["id"])
    if not all(value is None or isinstance(value, str) for value in (
        data["nickname"], data["original_message"], data["filtered_message"], payment_method["name"], goal["name"],
    )):
        raise ValueError("Invalid StreamPay message text.")
    payment = _identifier(data["id"])
    price = _price(data["price"])
    _price(data["price_after_commission"])
    _timestamp(data["created_at"])
    if data["paid_at"] is None:
        return None
    _timestamp(data["paid_at"])
    if float(price) == 0:
        return None

    tip = _tip(data["nickname"], price, data["filtered_message"], "PLN")
    return DonationWebhook(payment, tip, is_test=False)
