# Revoice

Open **Revoice** from **Add-ons**. Import a video or paste a YouTube link, choose the languages and time range, then select **Prepare audio editor**. For excerpts of up to six minutes, Revoice prepares the original picture, dialogue, background and timestamped speaker tracks together.

## Resume work

Reopen Revoice in the same browser at the same address to recover your setup and unfinished changes. Select the same project to resume its timeline, masks, audio settings and dialogue. Use **Save changes** to commit the timeline to the project. Reattach any local video that had not finished importing.

If a newer project or another window conflicts with your work, keep the window open and choose **Download recovery copy** before resetting. The JSON file preserves the draft for reference. Review and approve changes yourself before rendering.

## Edit the dialogue

Use the video monitor and the waveform timeline to review the excerpt. Scrub the ruler to jump to a moment, zoom in to make a precise edit, or drag a clip to change when it plays. Use the inspector to trim a clip, change its track or edit its text. Use masks for a selected range that needs muting, removal, track routing, gain, fades or filtering. Edits leave your source video and recordings intact.

On desktop, drag the divider between the preview and timeline to give either pane more room. Focus the divider to resize with the arrow keys, or double-click it to reset. The inspector, tracks, and script lists scroll independently while the ruler and review actions stay in place. Open **Files & downloads** or **Project activity** from the project bar to see saved stages and processing details.

Right-click a clip, stem, mask, or the ruler for its actions. Use **Shift+F10** to open the menu from the keyboard. Split at the playhead with **Ctrl+K** on Windows or **Cmd+K** on macOS. After splitting dialogue, check the words on both sides. Use **I** and **O** to mark a range for a mask.

Open **Keyboard shortcuts** in the Dub editor to change, add, clear, or reset bindings. Shortcuts are saved in the browser used to edit. The split and navigation defaults follow familiar editing conventions. [Premiere keyboard shortcuts](https://helpx.adobe.com/premiere/desktop/get-started/keyboard-shortcuts/default-keyboard-shortcuts.html) · [Final Cut Pro keyboard shortcuts](https://support.apple.com/en-au/guide/final-cut-pro/ver90ba5929/mac)

Review **Unassigned or overlapping speech** before preparing the script. Assign the text to a speaker, or add separate lines for each speaker who talks at the same time. You can use the detected transcript or type each line. Focused separation analyzes the chosen time range again and gives you results to review before you apply them. It may still leave speech together when voices are difficult to distinguish.

**Studio cleanup** separates dialogue from its backing using an installed Revoice or Akustia separator. It applies any installed echo reduction, noise reduction and restoration tools before levelling the dialogue. **Detailed speaker analysis** can use an expected speaker count or estimate it. For clean sources, choose **Standard cleanup**.

## Review the script and render

1. Mark the timeline as reviewed and prepare the translated script. Edit any line to fix wording, timing, or pronunciation. Turn on automatic approval if you want complete scripts approved as soon as the translation finishes.
2. Approve the script and choose a verified **My Voices** profile for every dubbed track. If Revoice found a usable speaker sample, open the stem settings and select **Save speaker as a voice** to create and assign a profile. A line can also keep its original speech. Get Fish Audio Drama 3 from **Models** before rendering new dialogue.
3. Generate the dub. Revoice adds delivery directions to the approved words, renders each voice on its own track, mixes the background, and exports video, audio and subtitles. Voice choices and mix adjustments keep script approval. Changes to the words require a fresh approval. Render the current timeline before doing lip-sync or comparing the current dub.

If you install the speech model or add a voice while editing, select **Check voice setup** to refresh the available voices and models. Open **Files & downloads** to play or download the current dub and browse earlier renders and intermediate files.

The local model selected in **Settings → Speech defaults** can analyze delivery for Fish Audio. Revoice uses punctuation-based delivery when automatic analysis is enabled and no analysis model is available. [Fish Audio Drama 3](https://fish.audio/blog/fish-audio-drama-3/)

Use **A · Original** and **B · Translated** to compare the two mixes at the current playhead. Select **A/B** on a speaker track to listen to that track by itself. If the source contains overlapping voices that could not be separated, Revoice labels the original as shared audio.

## Restore and separate audio

Open **Audio tools** from the timeline or right-click a clip or track. Mark a range to process part of the audio. Download a separation model once from its tool to process the audio on your computer.

- **Restore dialogue** reduces rumble and background noise. Adjust the strength and add levelling when needed. Room echo reduction and detail restoration use compatible local models from the shared audio library.
- **Voice and backing** separates speech from everything else in the soundtrack. It can reuse the dialogue and backing prepared with the excerpt.
- **Dialogue, music and effects** separates a scene into three stems.
- **Overlapping speakers** estimates two separate voices in the same audio. Use a short range with the same two people and check both results. **Find speaker turns** is a separate tool for identifying who spoke when.
- **Music stems** separates singing, drums, bass and other instruments. **Drum kit** separates kick, snare, cymbals (including hi-hats) and toms, with automatic drum isolation for a full mix.

Compare the original with the processed audio at the same time position. Listen to individual stems or audition a mix with separate levels and mutes. Add chosen stems as muted reference tracks, download their WAV files or use them in place of a clip range. Revoice keeps the muted original on the timeline when you use a stem mix. Review newly separated dialogue before translating or rendering it.

Repeating separation of the same recorded audio in an excerpt reuses its saved stems. **Voice and backing** can reuse scene separation, and **Drum kit** can reuse drums from music separation. These CPU workers follow the **Audio analysis CPU threads** setting.

## Longer videos

Choose **Full video** or **Custom long range** to prepare the source in excerpts. Use **Match known speakers** to help Revoice recognise voices across excerpts. The project overview takes you to the next excerpt that needs attention. Choose **Export full project** after every excerpt has a current render.

After exporting, open **Compare full project audio** to switch between the original and translated mixes across the entire selected range. The full video uses the first rendered excerpt’s frame rate and preserves portrait resolution up to 1080 × 1920.

Existing drafts can still be corrected in the original review tools. If preparation fails to start, open the saved long project to try again. Paused work resumes from its saved stage, including a retry of flagged lines.

## Optional lip-sync

Revoice uses a local audio.cpp runner and compatible LatentSync 1.6 GGUF weights. Install the runner with its libraries and `latentsync-1.6-q8_0-f16.gguf` under `data/revoice-runtime`. If the assets are somewhere else, create `data/revoice-runtime/runtime.json` with absolute `cli` and `weights` paths and a `backend` of `vulkan` or `cpu`. When Vulkan cannot run and enough memory is available, Revoice can retry on CPU. [audio.cpp setup and licences](https://github.com/0xShug0/audio.cpp/blob/v0.9.8/docs/models/latentsync.md)

Automatic lip-sync applies to shots with one detectable, stable speaking face. To adjust another shot, open the dub, select the face and choose a 0.4–8 second window with dubbed speech. Revoice blends the selected face back at the video’s original frame cadence and copies the existing dub audio. Lip-sync follows the **Audio analysis CPU threads** setting. Review each edit before exporting.
