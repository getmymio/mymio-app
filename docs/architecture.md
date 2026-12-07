# Architecture

Mymio Live and Mymio Studio share one local service, Mymio Heart. Heart runs speech generation and background jobs, stores voice profiles, and serves each built app.

| Location | What it contains |
| --- | --- |
| [`apps/live`](../apps/live) | Live routes for voices, streaming, Launchpad, and the Studio workspace. |
| [`apps/studio`](../apps/studio) | The standalone Studio app. |
| [`apps/web/src`](../apps/web/src) | Shared components, browser API client, and the original web entry point. |
| [`core/mymio_heart`](../core/mymio_heart) | The FastAPI app, speech engine, background jobs, and storage. |
| [`bootstrap`](../bootstrap) | Setup, launcher support, and the system tray. |

## App and API boundaries

The desktop launcher starts Heart at `http://127.0.0.1:8765`. After `npm run build`, Heart serves the static Live and Studio builds under `/live/` and `/studio/`. See the [app entry point](../core/mymio_heart/app.py) and [static route setup](../core/mymio_heart/applications.py).

### Desktop address

The launcher opens `http://mymio.localhost:8765/` with the current Heart build. Direct links at `http://127.0.0.1:8765/` continue to work. Both addresses use the same local voices, models and alert queue. Browsers keep site permissions, Facecast artwork saved in the browser and other browser preferences per address. Reopen the old address to use its browser data.

To use `https://mymio.local/` on the streaming computer:

1. Have your local name resolver or administrator-managed hosts file map `mymio.local` to `127.0.0.1` on that computer.
2. Place a browser-trusted PEM certificate for `mymio.local` and its PEM private key in `.runtime/desktop-tls/` as `cert.pem` and `key.pem`. For an encrypted key, supply `MYMIO_DESKTOP_TLS_PASSWORD` to the launcher environment.
3. Restart Mymio. The launcher checks the HTTPS address and uses it when it reaches Mymio successfully. The additional listener binds to loopback port 443, and the numeric port remains available.

Phone access still uses the separate Launchpad pairing address.

### Extension releases

Facecast V1, Facecast V2, Launchpad and Studio have independent release packages. Heart serves their browser apps at the existing Live and Studio URLs and provides the shared APIs, record storage and OBS integrations. A fresh setup builds Live with `npm run build:desktop`. The full developer build also builds the legacy exports for compatibility testing. Existing exported workspaces can be used until a corresponding extension is installed.

Publish a stable `vMAJOR.MINOR.PATCH` release in the public `getmymio/mymio-<id>` repository. Attach `<id>.zip` with the compiled app in `site/` and a root `mymio-extension.json` containing `schema: 1`, the short `id`, the unprefixed `version` and `host_api: 1`. Use `facecast-v1`, `facecast-v2`, `launchpad` or `studio` as the ID. Launchpad's two entry points are `site/index.html` and `site/board/index.html`, with chunks under `/live/launchpad/_next/`.

The manager looks up the latest stable release in the official repository, verifies the ZIP against the GitHub release asset digest and activates a complete copy under `data/extensions/`. If an update fails, the previous package remains active. Existing Launchpad Wi-Fi sessions keep their current assets until sharing is reopened. [GitHub Release Assets API](https://docs.github.com/en/rest/releases/assets)

| Interface | Purpose |
| --- | --- |
| `GET /api/health` | Check whether Heart and the speech engine are available. |
| `GET /api/jobs/{job_id}` | Read status and progress for a background job. |
| `WS /ws/events` | Receive Live events, including alert delivery and queue state. |
| `WS /ws/stream` | Stream speech audio. |

While Heart is running, open `http://127.0.0.1:8765/docs` for the REST request and response schemas. Check the router implementation and its tests when changing a WebSocket message.

Heart stores metadata, recordings, model downloads, and generated audio under `data/` by default. Tests and development instances can use a separate directory through `MYMIO_DATA_DIR`. When changing storage, verify that existing profiles still load and that failed writes preserve the last saved state.

## Where to test

- Use temporary stores for persistence and job tests. [Backend tests](../core/tests)
- Exercise shared changes through Live and use fixture audio and mock events. [Browser tests](../apps/web/tests)

[Contributing and test commands](../CONTRIBUTING.md) · [Voice import](voice-import.md)
