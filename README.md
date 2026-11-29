# Mymio

Mymio is a local toolkit for streaming, speech, and video editing.

- **Live** handles donation alerts, chat replies, moderation, OBS overlays, and Launchpad controls. Facecast adds a camera-tracked avatar and viewer interactions.
- **Studio** turns recordings and OBS replays into clips. It also adds captions and voiceovers.
- **Heart** shares voice profiles, model management, and background jobs between the workspaces.

## Run Mymio

Download a source archive from [GitHub Releases](https://github.com/getmymio/mymio-app/releases) and extract it.

1. Open `setup.bat` on Windows or `setup.command` on macOS. The Windows bootstrapper targets x64. The macOS speech packages target Apple Silicon.
2. Choose whether to install OmniVoice. Setup downloads the dependencies and models for the features you select. You can open the workspace without installing a speech model.
3. Open **My Voices** to record or import a reference. Save the recording with its exact transcript, then try the voice in **Speech sandbox**. Use recordings you have permission to use.

Once Heart is running, open Live at `http://127.0.0.1:8765/live/` or Studio at `http://127.0.0.1:8765/studio/`. On Windows, right-click `Start Mymio.ps1` and choose **Run with PowerShell** to reopen the launcher or find **Setup / repair**.

## Local data

Mymio stores recordings, profiles, and downloaded models in `data/` by default. Use **My Voices → Import / export ZIP** to back up voice profiles. Diagnostic logs are under `.runtime/logs/`.

## Contributing

- [Development setup and tests](CONTRIBUTING.md)
- [Architecture overview](docs/architecture.md)
- [Importing voice references from media](docs/voice-import.md)

## License

Copyright © 2026 Mateusz Cygal and Mymio contributors.

Mymio source code is licensed under the [GNU Affero General Public License, version 3 only](LICENSE). Third-party software and downloaded models retain their own licenses.
