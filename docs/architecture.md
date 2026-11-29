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
