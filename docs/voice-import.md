# Voice import

Voice import finds possible reference recordings in a YouTube video or local media file. Open **My Voices → Add a voice → YouTube / media** in Live. For a clean WAV that needs no speaker analysis, choose **Upload WAV** instead. Use media you have permission to use.

## Workflow

1. Choose a source and, if prompted, select its audio track. The default range is up to 90 seconds from the YouTube timestamp or the start of the recording. A selected range can be up to six minutes long. Local uploads are limited to 256 MiB and 30 minutes.
2. Choose **Find and create voices**. If tools are missing, the screen asks before installing them. Turn off **Automatically save voices that pass technical checks** to review each candidate before saving.
3. Listen to the suggested clips and confirm the speaker, exact words, and language. Correct uncertain transcripts and trim clips as needed. Save the review before creating voices. Automatic checks and listening approval are recorded separately.
4. Try the sample on new words with a private voice test. You can compare with Fish Audio Drama 3 once it is installed. Create the selected voices and find them in **My Voices**.

## Troubleshooting

- If a source has multiple tracks or microphones, use **Check audio tracks and microphones** to preview the intended one. If YouTube is unavailable, try a local copy you can use.
- If a job runs out of working space or stops, choose **Retry this import** or select a shorter range. Reopen saved imports from the import screen to resume review.
- If speech is mixed with another speaker or background sound, listen against the original and pick a clearer range. Speaker groups are suggestions. If you try cleanup, compare the derivative with the original before accepting it.
- Open **Import activity and troubleshooting** for stage messages and the diagnostics ZIP. Review the ZIP before sharing it. Removing an inactive import workspace keeps profiles and reference recordings already saved to **My Voices**.

## Contributor notes

The browser uses `/api/voice-import`. Its `POST /prepare` route starts the job and `GET /imports/{identifier}` returns its saved state. Source times are measured on the original media timeline. Publication uses the saved review revision and a request ID so retrying an uncertain response can recover the original result. [Browser component](../apps/web/src/components/voice-import.tsx) · [API routes](../core/mymio_heart/voice_import.py)

`POST /imports/{identifier}/preview` and `POST /imports/{identifier}/publish` accept an optional `checkpoint_id`. A preview returns the model ID it used. When publishing, the chosen model applies to new profiles. Existing profiles keep their model when receiving additional takes.

When changing this workflow, cover source and audio selection, cancellation or retry, and saving a reviewed voice. [Backend import tests](../core/tests/test_voice_import_backend.py) · [Browser import tests](../apps/web/tests/voice-import.spec.ts)
