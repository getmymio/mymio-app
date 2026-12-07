# Connect a donation page to Mymio Live

Open **Mymio Live → Streamer → Connections → Donation webhooks** and choose your provider. Tips use your existing review queue, voice rules and OBS overlay. StreamPay and Tipped send tips in PLN. Use a PLN donation goal to include these payments.

## Give the provider an HTTPS address

Set up an HTTPS tunnel or reverse proxy that forwards to `http://127.0.0.1:8772` on the computer running Mymio. The receiver starts when you enable a webhook provider. Use port **8772** as the tunnel destination. Port **8765** is the Mymio workspace and admin API.

Paste the relay's public origin into Mymio's **Public HTTPS relay** field. Use the hostname with `https://`, without a path. After saving, copy the full webhook URL from Mymio into your provider's dashboard. Keep the endpoint stable if you intend to leave it configured between streams.

## Get the provider credential

| Provider | Where to set it up | Donation event |
| --- | --- | --- |
| [Ko-fi](https://help.ko-fi.com/hc/en-us/articles/360004162298-Does-Ko-fi-have-an-API-or-webhook) | Ko-fi **Webhooks**. Paste the verification token into Mymio. | One-time donation |
| [Buy Me a Coffee](https://help.buymeacoffee.com/en/articles/15743173-how-to-setup-and-use-buy-me-a-coffee-webhooks) | Creator Dashboard **Integrations → New webhook**. Paste the webhook signing secret into Mymio. | `donation.created` |
| [Fourthwall](https://docs.fourthwall.com/webhooks/getting-started) | Open **Webhooks** in your Fourthwall shop dashboard. Paste the webhook secret into Mymio. | `DONATION` |
| [StreamPay](https://wiki.streampay.pl/pl/api/webhooks) | Create a webhook in the StreamPay panel. Paste the signing key shown when editing the webhook into Mymio. | Paid `message:new` |
| [Tipped](https://tipped.pl/blog/webhook-integracja-wplat-w-czasie-rzeczywistym) | In Mymio, generate a private webhook key. Save the full URL in **API** in your Tipped panel. | Settled payment |

Mymio shows the webhook URL as you enter the HTTPS relay address. You can copy it into the provider dashboard before saving the connection in Mymio.

The Tipped URL contains your webhook key. Keep the full URL private, including in screenshots and relay request logs. Save the key somewhere private so you can reconnect with the same URL. If you generate a new key, replace the URL in the Tipped dashboard.

StreamPay provides a filtered donation message and signs its fields using a pipe separator (`|`). Mymio rejects ambiguous callbacks containing that character.

## Test it

Send a dashboard test when the provider offers one and check the connection card in Mymio. Ko-fi, StreamPay and Tipped start in test mode. Any payment callback received in test mode confirms the connection without adding an alert or updating a goal. Select **Enable live tips** before going on stream. StreamPay and Tipped let you enable live tips without making a test payment.

Keep Mymio and the relay running to receive payments as they happen. Mymio keeps provider secrets and webhook keys in memory. After restarting Mymio, reconnect with the same credentials and use **Enable live tips** again for providers that start in test mode. Accepted tips remain in the workspace and any undelivered inbox entries are picked up on restart.
