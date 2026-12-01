"""Public, on-air supporter identity for the Live OBS widget."""
from datetime import datetime, timezone
from itertools import chain

from .payment_providers import PAYMENT_PROVIDERS


def is_test_donation(item: dict) -> bool:
    legacy_test = item.get("source") not in PAYMENT_PROVIDERS
    return item.get("is_test", legacy_test)


def public_supporter(item: dict) -> dict | None:
    if item.get("kind", "donation") != "donation" or is_test_donation(item):
        return None
    if not item.get("user") or item.get("amount") is None:
        return None
    return {"user": item["user"], "amount": item["amount"], "currency": item.get("currency", "USD")}


def historical_supporter(data: dict) -> dict | None:
    """Seed an older library once using the most recent released alert."""
    latest = None
    latest_time = float("-inf")
    for row in chain(data.get("donations", ()), data.get("live_alerts", ())):
        status, phase = row.get("status"), row.get("delivery_phase")
        # delivered_at is written when an approved alert enters display. It
        # survives an interrupted display, even after the item is held again.
        has_release_time = row.get("delivered_at") and (
            not status or phase in ("displaying", "cooldown", "interrupted", "finished"))
        if status != "delivered" and not has_release_time:
            continue
        supporter = public_supporter(row)
        if supporter is None:
            continue
        try:
            stamp = datetime.fromisoformat(row.get("delivered_at") or row["created_at"])
            airtime = (stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)).timestamp()
        except (KeyError, TypeError, ValueError, OverflowError, OSError):
            airtime = float("-inf")
        if airtime >= latest_time:
            latest_time, latest = airtime, supporter
    return latest
