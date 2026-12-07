# Mymio

Mymio is a local toolkit for streaming, speech, and video editing.

- **Live** handles donation alerts, chat replies, moderation, OBS overlays, and Launchpad controls. Facecast adds a camera-tracked avatar and viewer interactions.
- **Studio** turns recordings and OBS replays into clips. It also adds captions and voiceovers.
- **Heart** shares voice profiles, model management, and background jobs between the workspaces.

## Download and install Mymio

[Download Mymio v0.2.2 (ZIP)](https://github.com/getmymio/mymio-app/releases/download/v0.2.2/Mymio-0.2.2-source.zip). GitHub lists this file as **Mymio source ZIP** under **Assets** on the [Mymio release page](https://github.com/getmymio/mymio-app/releases/tag/v0.2.2).

### Windows (64-bit x64)

1. In **Downloads**, right-click the ZIP and choose **Extract All**. Pick a folder you can keep, such as a folder in **Documents**.
2. Open the extracted folder and double-click `setup.bat`. If setup closes without opening, right-click the ZIP from the official release, choose **Properties**, and select **Unblock** if shown. Then extract it to a new folder and try again. [Windows script guidance](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies#remotesigned)
3. Select **Install and open Mymio**. Once setup finishes, Mymio opens in your browser. Use **Create desktop shortcut** in the Windows launcher for quick access later.

### macOS (Apple Silicon for speech)

1. Double-click the ZIP in **Downloads**. Open the extracted folder and double-click `setup.command`.
2. If setup opens the Python 3.11 installer, finish that installer and open `setup.command` again.
3. Select **Install and open Mymio**. You can reopen Mymio later with `setup.command`.

### First run

Keep **Install OmniVoice and its multilingual voice model** selected if you want speech or voice cloning. The first speech setup downloads several gigabytes. Start with the default processing settings. Open **My Voices** to record or import audio you have permission to use. Save it with its exact transcript and listen in **Speech sandbox** before using it live.

When Mymio is running, open [Mymio](http://mymio.localhost:8765/) in your browser. If your browser cannot open that address, use the [direct local link](http://127.0.0.1:8765/). For the shorter `https://mymio.local` address, see [desktop address setup](docs/architecture.md#desktop-address).

### Extensions

Open **Settings → Extensions** in Live, or choose **Manage extensions** in the launcher. Install a workspace or tool from its GitHub release. Akustia creates music and singing, or replaces vocals using a recording from **My Voices**. [Browse the extensions](https://getmymio.github.io/addons/) · [Akustia](https://github.com/getmymio/mymio-akustia)

## Optional OBS audio filters

Larynx v0.1.0 is a separate preview for 64-bit Windows, tested with OBS Studio 33. [Larynx release page](https://github.com/getmymio/Larynx/releases/tag/v0.1.0)

1. Close OBS. In the release's **Assets**, choose [Larynx-0.1.0-windows-x64.rar](https://github.com/getmymio/Larynx/releases/download/v0.1.0/Larynx-0.1.0-windows-x64.rar). Extract it with File Explorer if **Extract All** is available, or use [7-Zip](https://www.7-zip.org/).
2. Paste `%PROGRAMDATA%\obs-studio\plugins` into the File Explorer address bar. Create the `plugins` folder inside `%PROGRAMDATA%\obs-studio` if needed.
3. Copy all three folders inside the extracted `plugins` folder into that location. Leave each filter file inside its own folder.
4. Reopen OBS. In **Audio Mixer**, right-click your mic, choose **Filters**, then select **+** to add Larynx. Record a short test and listen before streaming. [Larynx installation guide](https://github.com/getmymio/Larynx/blob/v0.1.0/release-files/INSTALL.txt)

## Local data

Mymio stores recordings, profiles, and downloaded models in `data/` by default. Use **My Voices → Import / export ZIP** to back up voice profiles. Diagnostic logs are under `.runtime/logs/`.

## Contributing

- [Development setup and tests](CONTRIBUTING.md)
- [Architecture overview](docs/architecture.md)
- [Importing voice references from media](docs/voice-import.md)

## License

Copyright © 2026 Mateusz Cygal and Mymio contributors.

Mymio source code is licensed under the [GNU Affero General Public License, version 3 only](LICENSE). Third-party software and downloaded models retain their own licenses.
