# Earlier Mymio production workflows

These instructions document the original Mymio production desks. Yap! now opens voices, spoken alerts and video tools, while the separate Lyv! workspace hosts standalone show planning tools. See the [Yap! quick start](../README.md#first-run).

## Put a viewer question on screen

In **Cue Cards**, pin a question and open **Preview on stream**. Check the preview, then choose **Show on stream**. You can also feature messages from the merged chat controls. Add the **Featured question** Browser Source to your OBS scene once. Use **Clear** to remove the card. Paired Launchpad moderators can publish only when you enable that permission in the featured-question settings.

## Repeat a show and use a teleprompter

In **Cue Cards → Edit plan**, add scripts to your cues and open **Show setup** to save your OBS scenes and media, Launchpad board, polls, and checklist. Run the checks before starting. Select **Open teleprompter** to read the active cue in a separate private window. The producer can advance the cue from Cue Cards or Launchpad.

### Give a remote producer or guest their own view

Save a plan and open **Backstage producer** in Cue Cards. Set up the same HTTPS connection as Guest Room. Create a single-use producer invitation with view-only access or cue controls. You can revoke an invitation from the plan at any time. The producer sees the shared show script and guest readiness. Start the plan with automatic OBS scene switching off to let them move cues remotely.

Under **Share guest scripts**, choose a Guest Room guest and a saved cue, enter their lines, then choose **Share teleprompter**. Each guest opens their private teleprompter from the call and controls the scrolling speed. Add clips or slides from OBS to the **Media board**. Your producer can request a cue, and you decide when to take it live in the matching scene.

In the private host teleprompter, **Follow my voice** can use your microphone and the local transcription model to highlight a nearby matching line. When you go off script, the teleprompter holds its place. You can also scroll by hand.

## Prepare an OBS scene and take it live

Open **OBS production** in **Cue Cards** or in **Launchpad → Quick Controls** on the Mymio computer. Enable OBS Studio Mode, choose **Next scene**, and select **Set preview**. Confirm that **Preview** shows the next scene and **Program** shows what is on air. Choose **Take live** when ready.

Use **Play a clip, then switch scenes** to choose a local OBS Media Source placed directly on the program scene, with **Loop** turned off. Choose the follow-up scene, then select **Play and auto-switch**. You can also save the destination under **After playback** for an intro or outro in Cue Cards. The transition waits for OBS to report that playback ended. **Cancel auto-switch** lets the clip keep playing. Moving to another scene also cancels the transition.

Set a **Holding scene** for your current OBS scene collection. Choose **Go to [scene]** when you need a break, then use **Return to [scene]** to restore the previous program. You control when both switches happen.

## Switch between recurring shows

In **Streamer → Dashboard → Production controls → Show setups**, save a named setup with the OBS profile, scene collection, opening scene, Cue Cards plan, Launchpad board, output plan, default voice and alert look you use for that show. **Review switch** shows the changes before applying them. OBS setup changes require the relevant outputs to be off. Run the saved rehearsal checklist, or select **Return to previous setup** and review the restore.

## Monitor your stream and play media

Open **Producer monitor** in Production controls to check Program, Preview, stream and recording state, audio levels and the alert queue. **Open an OBS projector** sends Program, Preview, Multiview, or a specific scene or source to a native OBS window or display. Preview and taking a scene live use OBS Studio Mode. [OBS WebSocket protocol](https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md)

Open **Media playlists** from Production controls or Cue Cards. Add local video clips, finished Studio exports or still images. Adjust clip in and out points, set slide times, and choose which clips wait for your cue. Preview each item privately before taking the list to OBS. During playback you can pause, resume, advance or stop. You can also add these controls to a Launchpad board. A scene change in OBS stops the playlist.

## Set up a network feed with a backup

In **Network video**, choose the OBS scene, paste an RTSP, RTMP or SRT feed address or enter an NDI source name, and optionally select a backup source in that scene. The new feed starts hidden. Check its picture and OBS audio state before showing it. Use **Arm automatic fallback** on a visible RTSP, RTMP or SRT feed when its scene is on program. After repeated playback failures, Mymio shows the backup. Use **Return to feed** when you have checked the connection. NDI uses DistroAV and supports manual switching. [OBS Media Sources](https://obsproject.com/kb/Media-Sources) · [OBS SRT](https://obsproject.com/kb/srt-protocol-streaming-guide) · [DistroAV](https://github.com/DistroAV/DistroAV)

## Customize scene changes and portrait layouts

Use **Scene transitions** to save scene-specific transition settings, stage a preview or choose a one-time transition for the next take. In **OBS sources**, open native source filters or apply a saved image mask. Use **Portrait production** to share a source between paired scenes and adjust each placement for its canvas.

## Replay a moment on air

Enable and start the OBS Replay Buffer. Create a dedicated scene for replays, then open **Cue Cards → Instant replay**. Choose **Queue OBS replay** and play the preview privately. Select the replay scene and choose **Take replay live**. Mymio can return to the previous scene when the clip ends. You can also return manually. The replay queue lasts for the Mymio session, and saved clips remain in Studio’s recent recordings.

For a replay over the current scene, select **Picture in picture**. Set the excerpt, position and speed, then prepare and review it. The replay starts muted by default. You can seek, pause, loop, change the level or dismiss it after taking it on air. Moving to another scene ends the overlay.

## Stage an OBS scene kit

In **Cue Cards → OBS scene kits**, choose a layout and match its camera, capture and alert sources. Check the private preview, then stage a copy in OBS. Appearance changes to shared inputs carry across the kit. The existing scenes stay available. Use **Undo staged kit** to remove the scenes Mymio created if OBS can do so safely. Portrait staging needs an OBS version that reports a compatible portrait canvas.

## Share a show pack

Save a Cue Cards plan and open **Show packs**. Choose the plan, an optional overlay style, and up to ten media files totalling 64 MB. On the other computer, open the ZIP in the same panel, check its contents, and match its scenes to the local OBS setup before importing a copy. Reconnect intro and outro sources by name in **Show setup**, and download any attached files you need to place in OBS. Your existing plans and boards stay available.

## Invite a remote guest

1. Open **Greenroom → Guest Room**, enter a display name, and choose **Open room**. Use **Invite guest** to add up to four people, each with their own single-use invitation.
2. Choose **Set up Cloudflare invite link**. On supported platforms, Mymio downloads a verified portable Cloudflare Tunnel runtime into its data folder. Select each guest and send their HTTPS invite. For a named Cloudflare Tunnel or ngrok, forward to the guest port shown in **Remote connection options** and paste the public HTTPS address. The default receiver is **http://127.0.0.1:8773**. [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)
3. Open the private call to check everyone’s camera and microphone. Use **Add to current OBS scene** or add the combined Browser Source in OBS. When a guest marks themselves ready, select them and choose **Bring on screen**. Use the grid, a guest spotlight, or a screen spotlight with guest cameras. Spotlighting keeps other on-air guests audible. To place individual cameras or screens yourself, use **Separate OBS sources**. Reuse those links for future shows.
4. Use **Guest details and level** to update the name, title, or OBS audio level. Send one-click cues or messages to the selected guest under **Backstage messages**. Monitor the backstage call with headphones and keep the host browser and any private microphone conversations out of OBS capture. OBS can independently capture your microphone even when it’s excluded from the Mymio guest source. [VDO.Ninja private audio routing](https://docs.vdo.ninja/guides/room-audio-obs-meshcast-and-private-talk#7-keep-private-conversations-off-air)
5. Choose **Arm separate recordings** before bringing guests on screen. Each guest can opt in, choose microphone only or camera and microphone, and check devices and storage. The browser records locally and transfers the take after the guest leaves the stage or recording is disarmed. Guests can download a backup. Keep the room open until uploads finish.
6. Take guests off screen and close the room when done.

The VDO.Ninja embed carries camera, microphone and screen video. The HTTPS tunnel serves the invite page, backstage messages and invitation-scoped recording uploads. Guests reconnect from their original browser tab. Mymio checks that the Quick Tunnel serves the guest receiver before displaying the public link. Use a named HTTPS tunnel if you need a stable hostname. [VDO.Ninja embed guide](https://docs.vdo.ninja/guides/iframe-api-documentation)

In **Aligned show recordings**, choose **Prepare aligned edit** after the OBS recording is imported and matched. This keeps the original program video and audio and adds separate guest audio tracks in Studio. Check the estimated offsets before editing. Individual takes can also be opened in Revoice. Use microphone-only recording if the browser cannot use the camera for the call and the local take together.

## Mark moments for Studio

Start the **Show timeline** in Cue Cards and start an OBS recording. Mark a moment in Cue Cards, with a Launchpad button, or with the optional spoken **“mark highlight”** command. Featured questions can create markers too. An imported OBS recording is matched automatically when Mymio saw the same recording start and finish. For other footage, pick a recording and match the time manually.

Open **Studio → Stream sources → Show highlights** to create a captioned vertical draft from a marker. Review the cut and crop before exporting. If a close-up cannot be framed confidently, Studio keeps the full picture.

## Review a finished show

Start a **Show timeline** in Cue Cards and record the program in OBS. After ending the timeline and importing the finished recording, open **Streamer → Dashboard → Show recap**. Choose the show and select an event to jump to that part of the recording. **Open moment in Studio** takes the same position into the editor. If the recording was imported separately, match one shared moment in **Match a recording** before reviewing events.

The recap shows the highest viewer count Mymio sampled for each connected Twitch, Kick, or YouTube broadcast. A platform appears as unavailable when it did not return a count during the show.

The recap uses local highlights, observed chat counts, saved tips, completed Mymio chat polls, and available OBS or connected relay telemetry. Chat counts are stored without viewer names or chat text. Add an event to **Follow-up** or write a new item, then check it off as you finish it.

## Record and finish an episode

Open **Greenroom → Guest Room → Episode recording and pickups**. Create an episode and open the host recorder. Choose your camera, microphone, or screen. Start the episode clock when everyone is ready. Each participant’s local tracks upload separately, so the editor can work with each take on its own.

Use **Recording request** for a guest who will record later or to request a replacement for a specific episode time range. Review submitted takes, adjust their placement if needed, and choose **Prepare Studio edit**. Check alignment in Studio before committing an edit. In the editor, review transcript cuts and pauses, listen to isolated tracks, and choose a speaker layout. You can also bring in a take previously saved in Guest Room or choose **Prepare in Revoice** on a submitted track to start a dub.

After exporting a draft, open **Studio → Episode delivery**. Build a publishing ZIP with the main render, audio downloads, captions when available, a thumbnail, and selected short clips. For an editing handoff, choose the package with XML timelines and available source media. **Compare versions** keeps the playhead on the same point in the original recording when both drafts have saved edit ranges.

Use **Share for review** to open access to one finished draft and collect comments at precise playback positions. For a reviewer outside your computer, use the Cloudflare option or an existing HTTPS tunnel. Keep Mymio open until the reviewer is done. Access expires automatically and can also be closed from Studio.

## Monitor destinations

Open **Streamer → Dashboard → Broadcast outputs**. Choose the label and optional watch link for the main OBS output. **Sending** means OBS reports an active output. For per-destination telemetry, pair Restream with a developer access token that can read channels and streaming updates. A destination confirmation appears when Restream supplies it. The access token stays in memory until you disconnect or quit Mymio. [Restream streaming updates](https://developers.restream.io/private-api/streaming-updates)

Use **Output presets** to remember the destinations and intended canvas for a show. Open **Rehearse privately** to check the OBS preview and audio routing before going live. With the required Restream permissions, enable or disable a channel after confirming the change. In **Scheduled-event destinations**, attach channels and choose the format supported by the provider. [Restream channel controls](https://developers.restream.io/private-api/channel-update)

## Display audio levels and play music

Open **Streamer → Dashboard → Live audio & music**. Map the microphone, music, game, or alert slots to the corresponding OBS mixer inputs. Add the Browser Source and choose **Show meter**. The level bars and trace use the OBS mixer readings. For a frequency spectrum, open a local track preview or use a frequency visualizer inside your donation overlay.

In **Music queue**, add local audio files and add the music source to each OBS scene that needs it. Select a track to play, then use Pause, Stop, or Next. Enable ducking in **Playback options** to lower this source during spoken alerts. You can enable **Now playing** under **On-air widgets** to display the active track.

## Take a widget on screen

Open **Streamer → Dashboard → On-air widgets**. Select a countdown, clock, lower third, sponsor card, viewer counts, or Now playing. Edit its appearance, add its Browser Source to OBS, position it on the canvas, then choose **Show widget**. The clock uses the OBS computer’s local time. Viewer counts appear per connected platform when that platform supplies a count.

In Launchpad, add a **Show or hide an on-air widget** step. The built-in lower-third and sponsor buttons use the text saved in On-air widgets. Countdown controls in Launchpad operate the same timer.

For a rehearsed take, hide the Browser Source in OBS first and prepare the widget. Add that source to the **Cue Cards → Backstage producer → Media board** as a graphic. The producer can request the cue and the host decides when to show it in OBS.

## Plan a broadcast or premiere

Under **Streamer → Dashboard → Broadcast schedule**, save your title, time, and show setup. Reuse a preset for the next broadcast and open its Cue Cards plan. Choose separate titles when publishing to different platforms, or link a YouTube event you already created on the connected channel. If you have a video in Restream Storage, you can schedule it through Restream and let the hosted event run while your computer is off. Use Restream’s playlist editor for several hosted videos. [Hosted playlists](https://support.restream.io/en/articles/8250380-create-and-stream-a-playlist-of-videos)

To play several local Studio exports on a running OBS output, choose the videos, review the playlist and arm it. Mymio starts the playlist at the chosen time when the reviewed OBS output is active. Keep Mymio and OBS open. You can cancel before it plays or stop it from the schedule.

## Reply to chat and manage a co-stream

Open **Private chat inbox** in Chat Lens or desktop Launchpad. Filter questions, mentions and alerts, then choose the destination before you send. YouTube replies may be sent as a mention in the active chat. Use **Save follow-up** while the show timeline is active to put the message on the recap checklist.

To let a guest co-stream, create a Restream Pairs link for the broadcast. In **Guest Room**, select the guest and share it under **Co-stream on a guest’s channel**. The guest connects their own account in Restream and confirms in Guest Room. Enable or remove their actual destination in Restream. [Restream Pairs](https://support.restream.io/en/articles/9267506-how-to-add-guest-channels-to-my-encoder-obs-stream)

## Prepare a holding scene

In **Streamer → Dashboard → Broadcast recovery**, choose an OBS holding scene and preview it privately. Arm monitoring for this OBS session. You can opt in to an automatic scene switch after OBS has been reconnecting for a set time. When the encoder is sending again, check the destination and choose when to return to the previous scene. Configure a hosted fallback in Restream if the video needs to keep playing while your computer or internet connection is offline. [Restream backup streams](https://support.restream.io/en/articles/2014602-set-up-a-backup-stream)

## Pair landscape and portrait scenes

Set up an Aitum Vertical canvas and its destination in OBS. Open **Streamer → Dashboard → Portrait production**, confirm the canvas size, and save matching scene pairs. Choose a pair to inspect the framing and portrait safe area, then select **Take scene pair live** when ready. Check the portrait composition in Aitum’s dock if OBS cannot provide a snapshot. Use unique scene names across canvases. Start or stop the portrait stream and recording separately from the landscape output. [Aitum Vertical releases](https://github.com/Aitum/obs-vertical-canvas/releases)

Choose **Rehearse portrait only** to inspect a portrait scene on its own. **Switch portrait scene only** takes that scene to the vertical canvas. With streams and recordings stopped, open **Portrait scene layers** to move or hide a layer. If OBS cannot read that scene’s layers, use the Aitum dock.

For a separate mix, select an unused OBS audio track in Aitum’s portrait output settings. Open **Separate portrait audio**, choose the same track, and select its inputs. Mymio checks the track against the main stream, VOD and recording settings.

## Place sources and check OBS performance

In **Streamer → Dashboard → OBS source tools**, choose an OBS scene and inspect its layers. Add a source hidden, or pick a layer and adjust its framing in the private draft. Save the placement when your streams and recordings are stopped. If a device or capture has gone missing, open that source’s properties in OBS or replace just its placement. Inspect OBS render and encoder statistics before and after hiding a source or bypassing a filter to see the effect on your setup.

The same panel controls **OBS Virtual Camera**. In OBS, use the gear next to Virtual Camera to choose the exact source or scene the other application should receive. Select **OBS Virtual Camera** in the receiving app. Spout2 appears as a source option when the installed OBS plug-in reports support for it. [OBS Virtual Camera guide](https://obsproject.com/kb/virtual-camera-guide)

## Use a webcam or a phone camera

Open **Camera studio** from the Streamer dashboard or Facecast. Start the private preview, choose a look and a background, and add the Browser Source to OBS. Use **Share processed camera** to send the picture. The camera source is silent. Keep the camera window open and capture your microphone in OBS. The holding card appears if the feed stops. Use **Show holding card** for a manual break, or enable tracking protection to show it when the subject is lost.

Open **Phone as second camera** in **Greenroom → Guest Room**. Set up the guest HTTPS link, scan the one-time pairing QR code, choose the phone camera, and start its preview. Add the dedicated OBS source, then take the phone on screen from Mymio. After a phone reconnect, check the framing in preview and take the feed again.

## Check what’s happening before changing it

Open **Show me** from the Streamer dashboard or Cue Cards. Ask about quiet guest audio, dropped frames, scene changes, replays, or portrait framing. The guide checks the available OBS state and opens the relevant control. It runs as a read-only check.

## Review the broadcast and mix

In **Streamer → Dashboard → Go Live review**, check the OBS program, relay destinations, and audio routes. Open **Stream titles and categories** to load the connected Twitch, Kick, and YouTube accounts. Choose the YouTube event explicitly. Applying metadata is separate from starting the OBS output.

Open **OBS audio mixer** to set levels, monitoring, track assignments, and scene mixes. Save an **Audio fade** to ease inputs that stay audible into their new levels. Use the private mix review to hear a ten-second OBS audio sample while off air. Pair the alert Browser Source before enabling background ducking. The mixer lowers the chosen background input during confirmed speech playback. Use **Privacy Shield** to mute selected audio and hide selected placements in the current scene. Review the named inputs and placements before arming it. Restore checks that OBS is still in the same session. If the connection changed, check those items directly in OBS.

In **Cue Cards → Show snapshots**, save a known-good setup. Compare the saved scene visibility and audio levels with OBS before restoring. Restoration is available off air with recording and Privacy Shield stopped.

## Record clean angles

Install [Source Record](https://obsproject.com/forum/resources/source-record.1285/) in local OBS and restart OBS. Open **Streamer → Dashboard → Scene and source recordings** and make a profile for your scene or sources. Choose the source’s audio or a routed OBS track, then choose whether the take follows the program recording or starts independently. Make a short test first to check disk space and encoder load. After stopping, import the finished angles into Studio. Download the alignment file for estimated starting offsets and any highlights marked in Cue Cards or Launchpad during the take. Check edits against picture or audio where precise synchronization matters.

## Publish captions or draw on a screen share

Open **Live captions and voice shortcuts** on the Streamer dashboard. Choose a microphone and start local recognition. Preview text before adding the OBS Browser Source or enabling voice shortcuts. Keep phrases deliberate and use the provided rehearsal before relying on them during a show.

Open **Screen Draw** in **Greenroom → Guest Room**. Draw on the private canvas, and publish the drawing when ready. Enable a guest’s drawing permission from the same panel. Undo, clear or let strokes expire. The OBS Browser Source displays the published drawing.

## Build an interaction for your stream

Open **Streamer → Dashboard → Production controls → Interaction builder** and start from a template or add a recipe. Choose what starts the recipe, then put its actions in order. For example, a chat command can launch a snowball, its impact can add a point, and reaching the goal can play a celebration. You can also use delivered donations, supported Twitch or Kick rewards, confirmed alert playback, and a saved Launchpad button. Commands work on the chat connections already configured in Mymio. To trigger on an alert’s actual audio ending, pair the donation Browser Source for playback confirmations.

In **Scene & motion**, arrange the layers. Give the portrait canvas its own positions while sharing the recipe and its scores. Layers can stay visible across scene changes or show only in selected OBS scenes. Add animation keyframes to control the timing of a layer’s motion. Use 2D props for the lightest effect, or put an image or the processed Camera Studio feed on a perspective model. Viewer cards can show a channel image supplied by YouTube chat. Other cards use their configured artwork or a text badge. [YouTube author details](https://developers.google.com/youtube/data/reference/rest/v3/liveChatMessages)

Open **Rehearsal** in the editor or Greenroom. Pick a sample event and check which conditions matched, how the actions ran, and what the canvas shows. The rehearsal keeps its own state. When you are ready, save the recipe, enable the live canvas, and add its transparent Browser Source to your OBS scenes. Use the dedicated portrait URL when needed. Add **Pause and clear effects** and **Resume interaction effects** to Launchpad for live control.

Use **Interaction packs** to export a copy of your recipes, scene layers, and uploaded artwork. Imported rules need to be checked and enabled in the receiving workspace. Reconnect any references to local Launchpad buttons and OBS scene names.

## Review a viewer highlight

Start the OBS Replay Buffer before the show. Add **Request a highlight** as an action in a recipe, or use **Capture highlight for review** in Launchpad. Mymio saves the lead-up when the action runs. Open **Viewer highlights**, play the replay, set the start and end, then approve an MP4 or GIF. A GIF can be up to 15 seconds. An MP4 can be up to 45 seconds. The renderer keeps the OBS source recording in the local library.

## Build an overlay from a description

Open **Streamer → Overlay → Describe an overlay**. Try a short description with a color, placement and animation style. Review a sample and apply it to your draft before saving the style. For a donation goal, select a saved goal and copy its formatted Browser Source URL.

## Control an existing Meld Studio session

Open **Launchpad → Quick Controls → Meld Studio controls** on the computer running Meld Studio. Refresh the connection, stage a scene, and check the displayed program and preview before taking it live. Audio monitoring, mute, layers and recording controls appear when supported by Meld's [local WebChannel API](https://github.com/MeldStudio/streamdeck/blob/main/WebChannelAPI.md).
