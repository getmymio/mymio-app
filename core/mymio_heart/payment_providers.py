"""Provider identifiers shared by donation intake, activity and viewer memory."""

SOCKET_PROVIDERS = ("streamelements", "streamlabs")
WEBHOOK_PROVIDERS = ("kofi", "buymeacoffee", "fourthwall", "streampay", "tipped")
PAYMENT_PROVIDERS = SOCKET_PROVIDERS + WEBHOOK_PROVIDERS
