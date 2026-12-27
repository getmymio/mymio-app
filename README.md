# Yap! by Mymio

Create a voice from a recording, try it privately and use it to read stream alerts in OBS. The app runs on your computer and opens in your browser.

## Get started

On **Windows x64**, download [Mymio Launcher](https://github.com/getmymio/mymio-app/releases/download/v0.2.4/Mymio-Launcher.zip). If Windows blocks a trusted ZIP, choose **Properties → Unblock** before extracting. Extract the entire folder and run **Open Mymio.cmd**. Select **Install Yap!**, confirm the download, then **Open Yap!** to set up speech. You can install Lyv! separately in the same window.

Find **Mymio Core** in Start or the system tray. Expand a row to locate a trusted existing folder or check for updates. Quit older trays before switching. Core updates only the copies it installed in your local application data folder. Stop the app before updating. Keep a backup of your work.

### Separate downloads

1. Open [GitHub Releases](https://github.com/getmymio/mymio-app/releases) and pick **Yap-desktop.zip** under **Assets** if available. It includes the built interface. You can also [download the current source ZIP](https://github.com/getmymio/mymio-app/archive/refs/heads/main.zip). The source installer builds the interface on your computer and takes longer.
2. Extract the **entire ZIP** to a writable folder you plan to keep, such as a new folder in Documents. Keep the setup file with the other files. Setup needs an internet connection for downloads.
3. Start setup for your computer.

| Computer | Open in the extracted folder |
| --- | --- |
| Windows x64 | Right-click the ZIP and choose **Extract All** before opening `setup.bat`. |
| Mac | Open `setup.command`. If the Python installer opens, finish it and open `setup.command` again. Local speech requires Apple Silicon. |
| Linux desktop | Install Python 3.11 with Tk and a working system tray, then run `sh setup.sh` from the extracted folder. |

Leave **Install OmniVoice and its multilingual voice model** selected for speech. Keep the default processor choice and select **Install and open Yap!**. To explore without downloading a speech model, clear the checkbox first. You can add speech later by running setup again and choosing **Repair or change installation**.

Setup checks for roughly **2 GB** free for the workspace, **8 GB** with CPU speech or **14 GB** with GPU packages. Leave additional room for recordings and models. You can use the core app without Studio, Lyv!, OBS, an account or a separate model drive.

## Try your first voice

1. Choose your language in the setup wizard. Leave optional tools for later.
2. In **My Voices**, record a short sample or import a WAV you have permission to use. Enter exactly what was spoken and save the profile.
3. In **Speech sandbox**, select the voice, enter a sentence and play the private preview. **Show me how** replays the walkthrough for the current screen.

On Windows, open `Open Yap!.cmd` or use the desktop shortcut next time. Keep the installation in the same folder.

## If setup gets stuck

- **Windows blocks a script.** Verify the ZIP came from this project. In the ZIP’s **Properties**, select **Unblock** if shown, extract again to a new folder and run `setup.bat`.
- **Your browser did not open.** Check the **MyMio Core** tray icon and [open Yap! directly](http://127.0.0.1:8765/). You can use this address without configuring a hostname.
- **An installation stopped.** Quit **MyMio Core** from the tray, check free space and run setup again in the same folder. If it still fails, check `.runtime/logs/setup.log`. Remove private details before sharing an error.

## More tools

Open **Add-ons** to install Studio for clips, captions and voiceovers. Revoice handles dubbing. You can add music and avatar tools when you need them.

In **Studio → YouTube**, prepare a release calendar for full videos and Shorts. Choose **Connect YouTube** to set up Google sign-in, then review the channel and dates before confirming. [Studio setup and scheduling guide](https://github.com/getmymio/mymio-studio#plan-youtube-releases)

On Windows x64, **Voice models → Fish Audio Drama 3** adds an optional expressive speech engine. Install the 17.1 GB model or point Yap! at the matching GGUF you already have, then select it for a voice in **My Voices**. That voice is available for private tests, live alerts, spoken persona replies and Studio voiceovers. Speech runs locally using Vulkan or CPU and needs about 6 GB of free system RAM when starting. Voice design and adapter training use OmniVoice. Built with Fish Audio. [Fish Audio Community License](https://huggingface.co/fishaudio/drama-3/blob/main/LICENSE)

In **Streamer**, choose an alert voice, check message filters, and connect your donation provider. Add the Browser Source from **Overlay & OBS**. Start with a private donation in **Speech sandbox**, then send a test from **Streamer → Dashboard** to confirm the picture and sound in OBS.

**MyMio Core** keeps running in the system tray when you close the launcher. Double-click the tray icon to find your apps. Use **More** for logs, source files, shortcuts and recovery. [MyMio Home](http://mymio.localhost/) uses port 80 when available. You can always reach a running [Yap!](http://mymio.localhost:8765/) through its [direct local link](http://127.0.0.1:8765/). For `https://mymio.local`, see [desktop address setup](docs/architecture.md#desktop-address).

Before repairing the installation, choose **Quit MyMio Core** in the tray menu and wait for it to stop.

### Extensions

Open **Add-ons** in Live or choose **Manage add-ons** in the launcher. You can track a GitHub download, stop it before installation finishes, and keep using the current version while an update downloads. Akustia creates music and singing, or replaces vocals using a recording from **My Voices**. [Browse the extensions](https://getmymio.github.io/addons/) · [Akustia](https://github.com/getmymio/mymio-akustia)

## Optional Lyv! connection

Show planning, Launchpad and other production tools belong to **Lyv! by Mymio**. With Lyv! registered in Core, choose **Start Lyv!** in the **MyMio Core** tray menu to launch [its local workspace](http://mymio.localhost:8780/). Yap! opens your existing local voice and video library.

Yap! shortcuts open [Lyv!](http://mymio.localhost:8765/lyv/), [Launchpad](http://mymio.localhost:8765/launchpad/) and the [Trivioza studio](http://mymio.localhost:8765/trivioza/studio/). Use [the Trivioza overlay](http://mymio.localhost:8765/trivioza/) in OBS. Existing chat, counter and countdown sources redirect to Lyv! while activity and Facecast scores stay in Yap!.

When you connect Lyv! to Yap! on this computer, Lyv! can pause or resume the spoken alert queue and mute or unmute playback. The alert controls share only the two switches and product name. Yap! keeps the queue and alert text.

For an announcement or cue, Lyv! can request a private draft from the installed local chat model. You can send up to 600 characters and receive a draft of up to 280 characters. This action never downloads a model, publishes a message or starts speech.

## Optional OBS audio filters

Larynx v0.1.0 is a separate preview for 64-bit Windows, tested with OBS Studio 33. [Larynx release page](https://github.com/getmymio/Larynx/releases/tag/v0.1.0)

1. Close OBS. In the release's **Assets**, choose [Larynx-0.1.0-windows-x64.rar](https://github.com/getmymio/Larynx/releases/download/v0.1.0/Larynx-0.1.0-windows-x64.rar). Extract it with File Explorer if **Extract All** is available, or use [7-Zip](https://www.7-zip.org/).
2. Paste `%PROGRAMDATA%\obs-studio\plugins` into the File Explorer address bar. Create the `plugins` folder inside `%PROGRAMDATA%\obs-studio` if needed.
3. Copy all three folders inside the extracted `plugins` folder into that location. Leave each filter file inside its own folder.
4. Reopen OBS. In **Audio Mixer**, right-click your mic, choose **Filters**, then select **+** to add Larynx. Record a short test and listen before streaming. [Larynx installation guide](https://github.com/getmymio/Larynx/blob/v0.1.0/release-files/INSTALL.txt)

## Local data

Yap! keeps recordings, profiles, downloaded models and add-ons in `data/` by default. Back up voices with **My Voices → Import / export ZIP**. For a new computer, install a fresh copy of Yap! and import your backup. The `.venv` and `.runtime` folders belong to the original installation. Leave those behind.

## Earlier downloads

[View the v0.2.4 release](https://github.com/getmymio/mymio-app/releases/tag/v0.2.4) or [download the v0.2.4 source ZIP](https://github.com/getmymio/mymio-app/releases/download/v0.2.4/Mymio-0.2.4-source.zip).

## Contributing

- [Development setup and tests](CONTRIBUTING.md)
- [Architecture overview](docs/architecture.md)
- [Importing voice references from media](docs/voice-import.md)

## License

Copyright © 2026 Mateusz Cygal and Mymio contributors.

Mymio source code is licensed under the [GNU Affero General Public License, version 3 only](LICENSE). Third-party software and downloaded models retain their own licenses.
