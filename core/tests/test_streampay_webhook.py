"""Keep the StreamPay receiver compatible with the official signing example."""

import hashlib
import json

import pytest

from mymio_heart.donation_webhooks import WebhookError
from mymio_heart.streampay_webhook import parse_streampay


# Public example at https://wiki.streampay.pl/pl/api/webhooks
EXAMPLE_KEY = b"HRcSKsyQPOPLbmowzMxzOPa2xzpuzKKRnpdjDgJECcRqRhFLIvOZHNGducTXKYES"
EXAMPLE_SIGNATURE = "4af58a374cd9c83e9acbb6413e7d0eeabe442fee92154271a5e286aa65ee2dd4"


def example():
    return {
        "event": "message:new",
        "attempt": 3,
        "webhook_id": "019bb798-1bea-712b-88e5-2c07af30b3c6",
        "message_id": "01KEVW9EA3HNM1PX7WH3CWZAMT",
        "data": {
            "id": "019bb7c4-99b8-7064-a44c-e8159b115ddf",
            "nickname": "rttf",
            "price": "100.00",
            "price_after_commission": "95.61",
            "original_message": "fcghhfgdhfd",
            "filtered_message": "fcghhfgdhfd",
            "payment_method": {"id": "BLIK_PAY_LATER", "name": "BLIK Płacę Później"},
            "goal": {"id": None, "name": None},
            "paid_at": "2026-01-13T15:31:17+01:00",
            "created_at": "2026-01-13T15:31:13+01:00",
        },
    }


def encoded(payload):
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


def signed(payload):
    data = payload["data"]
    values = (
        payload["event"], payload["attempt"], payload["webhook_id"], payload["message_id"],
        data["id"], data["nickname"], data["price"], data["price_after_commission"],
        data["original_message"], data["filtered_message"],
        data["payment_method"]["id"], data["payment_method"]["name"],
        data["goal"]["id"], data["goal"]["name"], data["paid_at"], data["created_at"],
    )
    joined = "|".join("" if value is None else str(value) for value in values).encode("utf-8")
    signature = hashlib.sha256(joined + b"|" + EXAMPLE_KEY).hexdigest()
    return {**payload, "signature": signature}


def test_official_streampay_example():
    payload = example()
    received = parse_streampay(encoded({**payload, "signature": EXAMPLE_SIGNATURE}), EXAMPLE_KEY)
    assert received.event_id == payload["data"]["id"]
    assert received.is_test is False
    assert received.tip["user"] == "rttf"
    assert received.tip["text"] == "fcghhfgdhfd"
    assert received.tip["amount"] == 100
    assert received.tip["currency"] == "PLN"


def test_retry_id_remains_stable_and_only_moderated_text_is_used():
    payload = example()
    data = payload["data"]
    data.update(nickname="Łucja", original_message="Withheld text", filtered_message="Dziękuję za stream!")
    first = parse_streampay(encoded(signed(payload)), EXAMPLE_KEY)
    retry = parse_streampay(encoded(signed({**payload, "attempt": 4, "message_id": "delivery-2"})), EXAMPLE_KEY)
    assert first == retry
    assert first.tip["user"] == "Łucja"
    assert first.tip["text"] == "Dziękuję za stream!"
    data["filtered_message"] = None
    filtered = parse_streampay(encoded(signed(payload)), EXAMPLE_KEY)
    assert filtered.tip["text"] == "Thank you for your support, Łucja!"


def test_rejects_invalid_signature():
    payload = {**example(), "signature": EXAMPLE_SIGNATURE}
    payload["data"]["price"] = "500.00"
    with pytest.raises(WebhookError) as exc:
        parse_streampay(encoded(payload), EXAMPLE_KEY)
    assert exc.value.status_code == 401


def test_rejects_duplicate_or_reordered_keys():
    payload = {**example(), "signature": EXAMPLE_SIGNATURE}
    duplicate_key = encoded(payload).replace(b'"nickname":', b'"nickname": "", "nickname":')
    with pytest.raises(ValueError, match="Duplicate"):
        parse_streampay(duplicate_key, EXAMPLE_KEY)

    reordered = encoded(payload).replace(
        b'"original_message": "fcghhfgdhfd", "filtered_message": "fcghhfgdhfd"',
        b'"filtered_message": "fcghhfgdhfd", "original_message": "fcghhfgdhfd"',
    )
    with pytest.raises(ValueError, match="Unexpected StreamPay fields"):
        parse_streampay(reordered, EXAMPLE_KEY)


@pytest.mark.parametrize("field, value", [
    ("price", "1e3"),
    ("paid_at", "2026-01-13T15:31:17"),
    ("nickname", "Viewer|123"),
    ("filtered_message", "Dzięki | Pozdrawiam"),
    ("id", "two ids"),
])
def test_rejects_invalid_or_ambiguous_fields(field, value):
    payload = example()
    payload["data"][field] = value
    with pytest.raises(ValueError):
        parse_streampay(encoded(signed(payload)), EXAMPLE_KEY)


def test_ignores_unpaid_and_unrelated_events():
    payload = example()
    payload["data"]["paid_at"] = None
    assert parse_streampay(encoded(signed(payload)), EXAMPLE_KEY) is None
    payload["data"]["paid_at"] = "2026-01-13T14:31:17Z"
    assert parse_streampay(encoded(signed({**payload, "event": "order:pending"})), EXAMPLE_KEY) is None
