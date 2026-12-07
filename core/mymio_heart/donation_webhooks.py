"""Authenticate provider callbacks and extract only donation alert fields."""

from __future__ import annotations

import base64
import hmac
import json
import re
from dataclasses import dataclass
from datetime import datetime
from urllib.parse import parse_qsl

PROVIDERS = {
    "kofi": None,
    "buymeacoffee": "x-signature-sha256",
    "fourthwall": "x-fourthwall-hmac-sha256",
    "streampay": None,
    "tipped": None,
}
TIPPED_KEY = re.compile(r"[0-9a-f]{48}")
_KOFI_SAMPLE_TRANSACTION = "00000000-1111-2222-3333-444444444444"


class WebhookError(ValueError):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


@dataclass(frozen=True)
class DonationWebhook:
    event_id: str
    tip: dict
    is_test: bool


def _object(value: object) -> dict:
    if not isinstance(value, dict):
        raise ValueError("Expected an object.")
    return value


def _identifier(value: object) -> str:
    if type(value) is int and value > 0:
        value = str(value)
    if not isinstance(value, str) or not 1 <= len(value) <= 160 or not all(
        33 <= ord(character) <= 126 for character in value
    ):
        raise ValueError("Expected a stable payment identifier.")
    return value


def _tip(user, amount, message, currency) -> dict:
    # This helper is also used by the outbound providers. Import lazily so
    # integrations can use the provider names above without a module cycle.
    from .integrations import normalized_tip

    user = "Anonymous" if user is None else user
    message = "" if message is None else message
    if not all(isinstance(value, str) for value in (user, message, currency)) or not currency:
        raise ValueError("Expected donation text and currency.")
    for value in (user, message, currency):
        value.encode("utf-8")
    return normalized_tip(user, amount, message, currency)


def _verify(supplied: object, expected: bytes) -> None:
    if not isinstance(supplied, str) or not hmac.compare_digest(supplied.encode("utf-8"), expected):
        raise WebhookError(401, "The webhook credentials did not match.")


def _kofi(raw: bytes, media_type: str, secret: bytes) -> DonationWebhook | None:
    if media_type != "application/x-www-form-urlencoded":
        raise WebhookError(415, "Ko-fi should send this webhook as form data.")
    form = parse_qsl(raw.decode("utf-8"), strict_parsing=True, errors="strict", max_num_fields=8)
    values = [value for name, value in form if name == "data"]
    if len(values) != 1:
        raise ValueError("Expected one Ko-fi data field.")
    event = _object(json.loads(values[0]))
    _verify(event.get("verification_token"), secret)
    if event.get("type") != "Donation" or event.get("is_subscription_payment") is True:
        return None
    is_test = event.get("is_test") is True or event.get("kofi_transaction_id") == _KOFI_SAMPLE_TRANSACTION
    tip = _tip(
        event.get("from_name"), event.get("amount"),
        event.get("message") if event.get("is_public") is True else "",
        event.get("currency"),
    )
    return DonationWebhook(_identifier(event.get("message_id")), tip, is_test)


def _buymeacoffee(event: dict) -> DonationWebhook | None:
    if event.get("type") != "donation.created":
        return None
    data = _object(event.get("data"))
    if data.get("status", "succeeded") != "succeeded" or data.get("refunded") in (True, "true"):
        return None
    live = event.get("live_mode")
    if type(live) is not bool:
        raise ValueError("Expected the Buy Me a Coffee test flag.")
    # The payment ID remains stable across delivery attempts.
    payment = data.get("id", event.get("event_id"))
    note_hidden = data.get("note_hidden")
    tip = _tip(
        None if data.get("supporter_name_type") == "anonymous" else data.get("supporter_name"),
        data.get("amount"),
        data.get("support_note") if note_hidden is False or note_hidden == "false" else "",
        data.get("currency"),
    )
    return DonationWebhook(_identifier(payment), tip, not live)


def _fourthwall(event: dict) -> DonationWebhook | None:
    if event.get("type") != "DONATION":
        return None
    test_mode = event.get("testMode")
    if type(test_mode) is not bool:
        raise ValueError("Expected the Fourthwall test flag.")
    data = _object(event.get("data"))
    amount = _object(_object(data.get("amounts")).get("total"))
    tip = _tip(data.get("username"), amount.get("value"), data.get("message"), amount.get("currency"))
    return DonationWebhook(_identifier(event.get("id")), tip, test_mode)


def _tipped(event: dict) -> DonationWebhook:
    settled_at = event.get("settled_at")
    if not isinstance(settled_at, str) or datetime.fromisoformat(settled_at).utcoffset() is None:
        raise ValueError("Expected a settlement timestamp.")
    grosze = event.get("amount")
    if type(grosze) is not int or grosze <= 0 or event.get("currency") != "PLN":
        raise ValueError("Expected a positive PLN amount in grosze.")
    tip = _tip(event.get("payer_name"), grosze / 100, event.get("message"), "PLN")
    return DonationWebhook(_identifier(event.get("order_id")), tip, False)


def parse_webhook(
    provider: str, raw: bytes, content_type: str, signature: str, secret: str, *, endpoint_key: str = "",
) -> DonationWebhook | None:
    """Return a validated donation, or None for an authenticated event we ignore."""
    if provider not in PROVIDERS:
        raise WebhookError(404, "This donation provider is unavailable.")
    if not secret:
        raise WebhookError(401, "This donation provider has no verification secret.")
    media_type = content_type.split(";", 1)[0].strip().lower()
    try:
        secret_bytes = secret.encode("utf-8")
        if provider == "kofi":
            return _kofi(raw, media_type, secret_bytes)
        if provider == "tipped":
            _verify(endpoint_key, secret_bytes)
        if media_type != "application/json":
            raise WebhookError(415, "This donation provider should send a JSON webhook.")
        if provider == "tipped":
            return _tipped(_object(json.loads(raw.decode("utf-8"))))
        if provider == "streampay":
            from .streampay_webhook import parse_streampay

            return parse_streampay(raw, secret_bytes)
        mac = hmac.digest(secret_bytes, raw, "sha256")
        expected = base64.b64encode(mac) if provider == "fourthwall" else mac.hex().encode("ascii")
        _verify(signature, expected)
        event = _object(json.loads(raw.decode("utf-8")))
        return _fourthwall(event) if provider == "fourthwall" else _buymeacoffee(event)
    except WebhookError:
        raise
    except (ValueError, TypeError, OverflowError, RecursionError):
        raise WebhookError(400, "The webhook did not contain a valid donation.") from None
