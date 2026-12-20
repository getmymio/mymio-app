# Yap! by Mymio

Yap! is a local workspace for creating voices, reading live alerts, building spoken personas, and working with recorded audio and video.

- **Live** handles spoken donation alerts, voice routing, persona replies, moderation, and the alert Browser Source for OBS. **Speech sandbox** is for private tests.
- **Studio** turns recordings and OBS replays into clips. It also adds captions and voiceovers.
- **Revoice** handles video dubbing. Optional Facecast video tools and Akustia music tools use the same local workspace.
- **Heart** shares your voices, downloaded models, and local jobs across those tools.

Show planning, Launchpad and other standalone production tools belong to **Lyv! by Mymio**. Start Lyv! separately and open [its local workspace](http://127.0.0.1:8780/). Yap! opens your existing local voice and video library.

## Download and install

The [v0.2.2 ZIP](https://github.com/getmymio/mymio-app/releases/download/v0.2.2/Mymio-0.2.2-source.zip) and its installer use the original **Mymio** name. The current source checkout uses **Yap! by Mymio**. [View the v0.2.2 release](https://github.com/getmymio/mymio-app/releases/tag/v0.2.2)

### Windows (64-bit x64)

1. In **Downloads**, right-click the ZIP and choose **Extract All**. Pick a folder you can keep, such as a folder in **Documents**.
2. Open the extracted folder and double-click `setup.bat`. If setup closes without opening, right-click the ZIP from the official release, choose **Properties**, and select **Unblock** if shown. Then extract it to a new folder and try again. [Windows script guidance](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_execution_policies#remotesigned)
3. Select **Install and open Yap!** (labelled **Install and open Mymio** in v0.2.2). Once setup finishes, the voice workspace opens in your browser. Double-click `Open Yap!.cmd` in the current checkout, or use the desktop shortcut created by the launcher.

### macOS (Apple Silicon for speech)

1. Double-click the ZIP in **Downloads**. Open the extracted folder and double-click `setup.command`.
2. If setup opens the Python 3.11 installer, finish that installer and open `setup.command` again.
3. Select **Install and open Yap!** (labelled **Install and open Mymio** in v0.2.2). You can reopen it later with `setup.command`.

### First run

Keep **Install OmniVoice and its multilingual voice model** selected if you want speech or voice cloning. The first speech setup downloads several gigabytes. Start with the default processing settings. Open **My Voices** to record or import audio you have permission to use. Save it with its exact transcript and listen in **Speech sandbox** before using it live.

On Windows x64, **Voice models → Fish Audio Drama 3** adds an optional expressive speech engine. Install the 17.1 GB model or point Mymio at the matching GGUF you already have, then select it for a voice in **My Voices**. That voice is available for private tests, live alerts, spoken persona replies and Studio voiceovers. Speech runs locally using Vulkan or CPU and needs about 6 GB of free system RAM when starting. Voice design and adapter training use OmniVoice. Built with Fish Audio. [Fish Audio Community License](https://huggingface.co/fishaudio/drama-3/blob/main/LICENSE)

In **Streamer**, choose an alert voice, check message filters, and connect your donation provider. Add the Browser Source from **Overlay & OBS**. Start with a private donation in **Speech sandbox**, then send a test from **Streamer → Dashboard** to confirm the picture and sound in OBS.

When the app is running, open [Yap!](http://mymio.localhost:8765/) in your browser. You can also use the [direct local link](http://127.0.0.1:8765/). For `https://mymio.local`, see [desktop address setup](docs/architecture.md#desktop-address).

### Extensions

Open **Add-ons** in Live or choose **Manage add-ons** in the launcher. You can track a GitHub download, stop it before installation finishes, and keep using the current version while an update downloads. Akustia creates music and singing, or replaces vocals using a recording from **My Voices**. [Browse the extensions](https://getmymio.github.io/addons/) · [Akustia](https://github.com/getmymio/mymio-akustia)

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
