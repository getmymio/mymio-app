"""Provider payloads, authentication, privacy, and stable retry identifiers."""

import base64
import hmac
import json
from urllib.parse import urlencode

import pytest

from mymio_heart.donation_webhooks import WebhookError, parse_webhook

SECRET = "fixture-secret"


def kofi(**changes):
    payload = {
        "verification_token": SECRET,
        "message_id": "kofi-1",
        "type": "Donation",
        "is_public": True,
        "from_name": "Łucja",
        "message": "Dziękuję!",
        "amount": "3.50",
        "currency": "PLN",
        "email": "fixture@example.test",
    }
    raw = urlencode({"data": json.dumps({**payload, **changes}, ensure_ascii=False)}).encode()
    return parse_webhook("kofi", raw, "application/x-www-form-urlencoded; charset=UTF-8", "", SECRET)


def signed(provider, payload, *, signature=None):
    raw = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    digest = hmac.digest(SECRET.encode(), raw, "sha256")
    generated_signature = base64.b64encode(digest).decode() if provider == "fourthwall" else digest.hex()
    return parse_webhook(
        provider, raw, "application/json", generated_signature if signature is None else signature, SECRET
    )


def test_kofi_extracts_public_fields_and_hides_private_notes():
    received = kofi()
    assert received.event_id == "kofi-1"
    assert received.is_test is False
    assert received.tip["user"] == "Łucja"
    assert received.tip["amount"] == 3.5
    assert received.tip["text"] == "Dziękuję!"
    assert received.tip["currency"] == "PLN"
    assert "email" not in received.tip
    assert kofi(is_public=False, message="Private note").tip["text"] == "Thank you for your support, Łucja!"


def test_kofi_recognizes_documented_sample_and_ignores_other_payments():
    assert kofi(kofi_transaction_id="00000000-1111-2222-3333-444444444444").is_test is True
    assert kofi(type="Shop Order") is None
    assert kofi(is_subscription_payment=True) is None


def test_kofi_token_must_match_before_ignoring_events():
    with pytest.raises(WebhookError) as error:
        kofi(type="Shop Order", verification_token="other")
    assert error.value.status_code == 401


def bmc_event(**changes):
    return {
        "event_id": 1234,
        "type": "donation.created",
        "live_mode": True,
        "attempt": 1,
        "data": {
            "id": 98765,
            "status": "succeeded",
            "refunded": "false",
            "amount": 15.0,
            "total_amount_charged": 16.0,
            "currency": "USD",
            "supporter_name": "Alex",
            "supporter_email": "fixture@example.test",
            "support_note": "Great stream.",
            "note_hidden": "false",
            "message": "Alex bought 3 coffees.",
        },
        **changes,
    }


def test_buy_me_a_coffee_uses_payment_amount_and_stable_retry_key():
    received = signed("buymeacoffee", bmc_event())
    duplicate = signed("buymeacoffee", bmc_event(event_id=4599, attempt=3))
    assert received.event_id == duplicate.event_id == "98765"
    assert received.tip["user"] == "Alex"
    assert received.tip["text"] == "Great stream."
    assert received.tip["amount"] == 15
    assert received.tip["currency"] == "USD"
    assert "supporter_email" not in received.tip


@pytest.mark.parametrize("hidden", ["true", True, None, 0])
def test_buy_me_a_coffee_requires_public_note_visibility(hidden):
    payload = bmc_event()
    payload["data"]["note_hidden"] = hidden
    received = signed("buymeacoffee", payload)
    assert received.tip["text"] == "Thank you for your support, Alex!"


def test_buy_me_a_coffee_marks_tests_and_ignores_refunds():
    assert signed("buymeacoffee", bmc_event(live_mode=False)).is_test is True
    assert signed("buymeacoffee", bmc_event(type="donation.refunded")) is None
    with pytest.raises(WebhookError) as error:
        signed("buymeacoffee", bmc_event(live_mode=None))
    assert error.value.status_code == 400


def test_fourthwall_hmac_and_amount_schema():
    event = {
        "id": "fourthwall-1",
        "type": "DONATION",
        "testMode": False,
        "data": {
            "username": "Johnny",
            "email": "fixture@example.test",
            "amounts": {"total": {"value": 10, "currency": "EUR"}},
            "message": "Great work!",
        },
    }
    received = signed("fourthwall", event)
    assert received.event_id == "fourthwall-1"
    assert received.is_test is False
    assert received.tip["amount"] == 10
    assert received.tip["currency"] == "EUR"
    assert received.tip["user"] == "Johnny"
    assert received.tip["text"] == "Great work!"
    assert "email" not in received.tip
    assert signed("fourthwall", {**event, "testMode": True}).is_test is True
    assert signed("fourthwall", {**event, "type": "ORDER_PLACED"}) is None


@pytest.mark.parametrize("provider", ["buymeacoffee", "fourthwall"])
def test_signed_providers_reject_tampered_body_before_json_parsing(provider):
    with pytest.raises(WebhookError) as error:
        parse_webhook(provider, b"not JSON", "application/json", "invalid", SECRET)
    assert error.value.status_code == 401
    assert "not JSON" not in error.value.detail


@pytest.mark.parametrize(
    "fields",
    [
        {"message_id": None},
        {"currency": ""},
        {"amount": "nan"},
        {"amount": True},
        {"from_name": ["bad-name"]},
    ],
)
def test_bad_authenticated_payloads_are_rejected_generically(fields):
    with pytest.raises(WebhookError) as error:
        kofi(**fields)
    assert error.value.status_code == 400
    assert error.value.detail == "The webhook did not contain a valid donation."
