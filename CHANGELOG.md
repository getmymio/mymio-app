# Changelog

## 0.2.4

Open **Add-ons** and update **[Studio](https://github.com/getmymio/mymio-studio/releases/tag/v0.1.1)** to 0.1.1 for the new YouTube planner.

- **Plan a series.** Set different release days and times for full videos and Shorts. Preview up to 1,000 releases in date order, adjust individual times and confirm the batch.
- **Schedule private uploads.** In **Studio → YouTube → History**, choose private videos you uploaded through Yap! that have never been public. Grant the extra Google permission to schedule them without uploading the files again.
- **Connect a channel.** The setup guide walks you through creating a Google desktop client and signing in. You can prepare drafts and dates before connecting.

Keep Yap! running when transfers are due. New uploads start up to seven days before release. The queue resumes after a restart and retries when quota becomes available. YouTube handles publication once it confirms the date.

## 0.2.3

Windows users can download **Mymio-Launcher.zip** to install Yap! and Lyv! independently. Extract the whole ZIP and open **Open Mymio.cmd**. The same Core is included in **Yap-desktop.zip**. Closing its window keeps one tray icon for both apps.

In Yap!, open Add-ons to manage Studio, Akustia and the two Facecast editions. Revoice comes with Yap! Checking an update leaves the current build running until you choose to install it.

## 0.2.2

- **Avatar studio.** Choose or customize a character, add a companion, set up tracking, and publish the avatar to OBS. The preview stays visible as you work through the controls.
- **Camera effects.** Add viewer effects to your webcam with a dedicated transparent OBS source. Preview effects and copy their OBS links, including a separate source for snowfall.
- **Facecast setup.** Donation tags and Twitch rewards stay in sync across both workspaces. Saved avatars and existing OBS source URLs carry over when you upgrade.

Download the source ZIP from **Assets**, extract it, then open `setup.bat` on Windows x64 or `setup.command` on macOS. If you're upgrading, back up your voices and quit the running Mymio instance before opening this version.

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
