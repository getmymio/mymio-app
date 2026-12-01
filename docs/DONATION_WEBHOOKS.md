# Connect a donation page to Mymio Live

Open **Mymio Live → Streamer → Connections** and choose **Ko-fi**, **Buy Me a Coffee**, or **Fourthwall**. Tips use your existing review queue, voice rules and OBS overlay.

## Give the provider an HTTPS address

Set up an HTTPS tunnel or reverse proxy that forwards to `http://127.0.0.1:8772` on the computer running Mymio. The receiver starts when you enable a webhook provider. Use port **8772** as the tunnel destination. Port **8765** is the Mymio workspace and admin API.

Paste the relay's public origin into Mymio's **Public HTTPS relay** field. Use the hostname with `https://`, without a path. After saving, copy the full webhook URL from Mymio into your provider's dashboard. Keep the endpoint stable if you intend to leave it configured between streams.

## Get the provider credential

| Provider | Where to set it up | Donation event |
| --- | --- | --- |
| [Ko-fi](https://help.ko-fi.com/hc/en-us/articles/360004162298-Does-Ko-fi-have-an-API-or-webhook) | Ko-fi **Webhooks**. Paste the verification token into Mymio. | One-time donation |
| [Buy Me a Coffee](https://help.buymeacoffee.com/en/articles/15743173-how-to-setup-and-use-buy-me-a-coffee-webhooks) | Creator Dashboard **Integrations → New webhook**. Paste the webhook signing secret into Mymio. | `donation.created` |
| [Fourthwall](https://docs.fourthwall.com/webhooks/getting-started) | Open **Webhooks** in your Fourthwall shop dashboard. Paste the webhook secret into Mymio. | `DONATION` |

For a provider that gives you a signing secret after creating the webhook, enter your relay address followed by `/webhooks/buymeacoffee` or `/webhooks/fourthwall` when creating it.

## Test it

Send a test event from the provider dashboard and check the connection card in Mymio. Ko-fi starts in test mode. After checking the test, select **Enable live tips** in Mymio. Test activity confirms the connection without adding a donation to the queue or goal totals.

Keep Mymio and the relay running to receive payments as they happen. Mymio keeps provider secrets in memory. After restarting Mymio, reconnect each provider with its current secret and restore live mode for Ko-fi. Accepted tips remain in the workspace and any undelivered inbox entries are picked up on restart.
