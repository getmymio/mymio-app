# Architecture

MyMio Core runs in the system tray and manages the local services. Yap! Live and Studio share Heart, which runs speech generation and background jobs, stores voice profiles and serves each built app.

| Location | What it contains |
| --- | --- |
| [`apps/live`](../apps/live) | Yap! routes for voices, spoken alerts and links to Lyv! production tools. |
| [`apps/studio`](../apps/studio) | The standalone Studio app. |
| [`apps/web/src`](../apps/web/src) | Shared components, browser API client, and the original web entry point. |
| [`core/mymio_heart`](../core/mymio_heart) | The FastAPI app, speech engine, background jobs, and storage. |
| [`bootstrap`](../bootstrap) | Setup, launcher support, MyMio Home and the MyMio Core tray menu. |

## App and API boundaries

MyMio Core starts Heart at `http://127.0.0.1:8765`. Heart serves the static Live build under `/live/` and the optional Studio extension under `/studio/`. See the [app entry point](../core/mymio_heart/app.py) and [static route setup](../core/mymio_heart/applications.py).

### Desktop address

Choose **Open MyMio Home** from the MyMio Core tray menu. The default address is `http://mymio.localhost/` when port 80 is available. Lyv! uses `http://mymio.localhost:8780/` by default.

On the Windows host, **Set up mymio.local on this PC** lets the operator add or remove a marked hosts entry. With it, `http://mymio.local/` opens the same app chooser even when LAN sharing is off. Keep remote devices free of this mapping. With sharing enabled in Lyv! the LAN name leads other devices to Launchpad pairing. The desktop listener is bound to loopback, while Lyv! advertises only on the selected private adapter. Only the desktop can start a stopped Lyv! from the chooser.

Heart owns the installed local models and scheduler. The Lyv! desktop bridge uses the existing local chat inference path for private short drafts and the existing spoken-alert queue for explicit operator actions. Trivioza runs in a separate worker with its own clock. Its workspace descriptor and per-instance credential stay local.

Yap! opens at `http://mymio.localhost:8765/`. Direct links at `http://127.0.0.1:8765/` continue to work. Both addresses use the same local voices, models and alert queue. Browsers keep site permissions, Facecast artwork saved in the browser and other browser preferences per address. Reopen the old address to use its browser data.

To use `https://mymio.local/` on the streaming computer:

1. Have your local name resolver or administrator-managed hosts file map `mymio.local` to `127.0.0.1` on that computer.
2. Place a browser-trusted PEM certificate for `mymio.local` and its PEM private key in `.runtime/desktop-tls/` as `cert.pem` and `key.pem`. For an encrypted key, supply `MYMIO_DESKTOP_TLS_PASSWORD` to the launcher environment.
3. Select **Quit MyMio Core** in the tray menu and reopen Yap!. The launcher checks the HTTPS address and uses it when it reaches Heart successfully. The additional listener binds to loopback port 443, and the numeric port remains available.

Phone access still uses the separate Launchpad pairing address.

### Extension releases

Facecast V1, Facecast V2, Launchpad and Studio have independent release packages. Heart serves their browser apps at the existing Live and Studio URLs and provides the shared APIs, record storage and OBS integrations. A fresh setup builds Live with `npm run build:desktop`. The full developer build also builds the legacy exports for compatibility testing. Existing exported workspaces can be used until a corresponding extension is installed.

Publish a stable `vMAJOR.MINOR.PATCH` release in the public `getmymio/mymio-<id>` repository. Attach `<id>.zip` with the compiled app in `site/` and a root `mymio-extension.json` containing `schema: 1`, the short `id`, the unprefixed `version` and `host_api: 1`. Use `facecast-v1`, `facecast-v2`, `launchpad` or `studio` as the ID. Launchpad's two entry points are `site/index.html` and `site/board/index.html`, with chunks under `/live/launchpad/_next/`.

The manager looks up the latest stable release in the official repository, verifies the ZIP against the GitHub release asset digest and activates a complete copy under `data/extensions/`. If an update fails, the previous package remains active. Existing Launchpad Wi-Fi sessions keep their current assets until sharing is reopened. [GitHub Release Assets API](https://docs.github.com/en/rest/releases/assets)

| Interface | Purpose |
| --- | --- |
| `GET /api/health` | Check whether Heart and the speech engine are available. |
| `GET /api/checkpoints` | List voice models, including Fish Audio Drama 3 once installed. |
| `GET /api/fish-drama3/status` | Check installation, effective device and whether a cold Fish worker can start. |
| `GET /api/speech-expression/status?profile_id=…` | Check automatic delivery for a saved voice, including its speech engine, effective language and optional local LLM. |
| `PATCH /api/speech-expression/settings` | Set the current Fish mood and strength for new speech. |
| `GET /api/jobs/{job_id}` | Read status and progress for a background job. |
| `WS /ws/events` | Receive Live events, including alert delivery and queue state. |
| `WS /ws/stream` | Stream speech audio. |

Voice profiles carry a `checkpoint_id` that the speech engine uses for both completed WAVs and PCM streaming. Consumers should use the sample rate returned with each result. Installation and hardware readiness are separate from adapter training, which uses OmniVoice.

Fish Audio Drama 3 uses a local worker shared by the speech queue. An interactive Fish preview has a ten-minute render budget and can yield between passages when an approved Live alert is waiting. Live publishes the finished audio after validation. Fish timing receipts distinguish worker startup, native generation and pace processing.

Live captures the workspace mood when a Fish alert enters the queue. Greenroom and other private previews can override it for one render. The Fish adapter combines that overall delivery with phrase-level cues and the selected voice recording. Balanced and zero strength omit the overall cue.

Speech generation works from prepared text even when local chat models are unavailable. Donation repair and delivery analysis use a compatible installed LLM for the speech language. Persona writing uses the selected reply model. Delivery analysis returns bounded labels and leaves the spoken words intact. OmniVoice uses the labels to choose recordings. Fish converts acting labels into native directions and translates approved reaction tags. Audio Review uses the explicitly selected adviser with the controls supported by the voice under review.

While Heart is running, open `http://127.0.0.1:8765/docs` for the REST request and response schemas. Check the router implementation and its tests when changing a WebSocket message.

Heart stores metadata, recordings, model downloads, and generated audio under `data/` by default. Tests and development instances can use a separate directory through `MYMIO_DATA_DIR`. When changing storage, verify that existing profiles still load and that failed writes preserve the last saved state.

## Where to test

- Use temporary stores for persistence and job tests. [Backend tests](../core/tests)
- Exercise shared changes through Live and use fixture audio and mock events. [Browser tests](../apps/web/tests)

[Contributing and test commands](../CONTRIBUTING.md) · [Voice import](voice-import.md)
