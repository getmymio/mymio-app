# Changelog

## 0.2.1

- **Donations.** If saving a tip fails after a webhook has acknowledged it, Mymio retries and holds it for review. Repeat deliveries count toward the goal once.
- **Facecast.** OBS picks up the latest published avatar after reconnecting and retains newer viewer-interaction settings when an older response arrives late.
- **Setup and My Voices.** The launcher opens the configured Live build and falls back to the available workspace if its export is incomplete. First-time voice setup directs libraries with only expressive takes to record or upload an Everyday take.
- **Streamer.** The test-alert form and its confirmation stay visible when you return from Review Queue.
- **Studio.** Speech or model setup returns you to Voiceover with your draft script.
- **Release checks.** Added repeatable Live and Studio journey suites and automated checks for release versions, download links, and setup files.

Download the source ZIP from **Assets**, extract it, then open `setup.bat` on Windows x64 or `setup.command` on macOS. If you're upgrading, back up your voices and quit the running Mymio instance before opening this version.

## 0.2.0

- **Facecast in Live.** Publish an avatar to an OBS Browser Source with motion from the Facecast tracking tab. Add a transparent effects source over your camera and preview effects privately or in OBS.
- **New avatar packs.** Customize Tauren, Orc, Troll, Gnome, and Undead designs with class armour and weapons. The Christmas packs add standalone snowfall for OBS, festive avatars and companions, and viewer effects such as the snowball barrage and the Belsnickel verdict.
- **Viewer challenge.** Donation tags and mapped Twitch rewards can trigger Facecast effects. Enable the optional scoreboard to show hits or levels in OBS.
- **More ways to connect tips.** Configure additional donation and payment webhook providers from Streamer Connections.
- **Recording cue.** Studio can play a short dashcam-style cue when capture starts. Choose your own sound or switch it off.
- **Windows launcher.** Stop the local Mymio processes from the launcher before starting a fresh session.

Download the source ZIP from **Assets**, extract it, then open `setup.bat` on Windows x64 or `setup.command` on macOS. Setup downloads the dependencies and models you select.

If you're upgrading, back up your voices and keep your existing data folder. Quit the running Mymio instance before starting the new version so Facecast and the live service use the same release.

## 0.1.0

First source preview of Mymio.

- Live includes donation speech, alert review, OBS overlays, chat replies, Launchpad, and Facecast viewer interactions.
- Studio creates clips from local recordings and OBS replays, with captions and voiceovers.
- My Voices manages reference recordings, voice profiles, and ZIP backups.

Download the source archive and extract it. Open `setup.bat` on Windows x64 or `setup.command` on macOS. The macOS speech packages target Apple Silicon. Setup downloads the dependencies and models you select.
