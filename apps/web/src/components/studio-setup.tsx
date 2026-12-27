'use client';

import {runnableVoiceCheckpoints,speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import {AddonSetupSteps} from './addon-setup-steps';
import {ChatDialog} from './chat-dialog';
import {useHeart} from './heart-context';
import Link from './app-link';

const videoReturn=encodeURIComponent('/studio/?tool=video');
const voiceoverReturn=encodeURIComponent('/studio/?tool=voiceover');

export function StudioSetup({tool, onClose, onEditor, onDemo, onCaptions, onReplay, onVoiceover, onPublish}: {
  tool: 'video' | 'sources' | 'voiceover' | 'publish' | null;
  onClose: () => void;
  onEditor: () => void;
  onDemo: () => void;
  onCaptions: () => void;
  onReplay: () => void;
  onVoiceover: () => void;
  onPublish: () => void;
}) {
  const {health, checkpoints, profiles, references, resourceError, refreshing} = useHeart();
  const speechReady = runnableVoiceCheckpoints(health,checkpoints).length>0;
  const speechRuntimeReady=speechRuntimeAvailable(health,checkpoints);
  const voiceAvailable=profiles.length>0||references.length>0;
  const checking = refreshing && !health;
  return <ChatDialog id="studio-addon-setup" title="Studio setup and guide" eyebrow="STUDIO" onClose={onClose}>
    <AddonSetupSteps initialTask={tool === 'sources' ? 'replay' : tool === 'video' || !tool ? 'cut' : tool}
      onClose={onClose} tasks={[
      {
        id: 'cut', title: 'Cut and export a video', summary: 'Start with a recording from your computer.',
        steps: [
          {title: 'Open a recording', detail: 'Select Choose recording in Video editor and pick the file you want to edit.'},
          {title: 'Keep the best part', detail: 'Drag the handles on the Source ruler to set the range. Add it to your edit, then drag clips to reorder them. Right-click a clip for more actions.'},
          {title: 'Save the result', detail: 'Choose a visual frame preset in Export. Check the crop in the monitor, then preview and download the finished MP4.'},
        ],
        status: <p className="addon-setup-status" role="status">
          {checking ? 'Checking video tools…' : !health ? 'Start Mymio to check video export.' : health.ffmpeg_available === false ? 'Video export needs the FFmpeg tools from Mymio setup.' : health.ffmpeg_available ? 'Video tools are ready.' : 'Open a recording to get started.'}
        </p>,
        action: health?.ffmpeg_available === false
          ? <Link href={`/settings/?returnTo=${videoReturn}#setup-help`} className="button primary" onClick={onClose}>Review video setup</Link>
          : <button type="button" className="button primary" onClick={onEditor}>Open Video editor</button>,
      },
      {
        id: 'demo', title: 'Make a product demo', summary: 'Turn screens or recorded steps into a walkthrough.',
        steps: [
          {title: 'Choose the screens', detail: 'Add screenshots and videos, or capture a tab. For automatic scene suggestions, import a recording in Video editor first and use Plan a walkthrough.'},
          {title: 'Direct each scene', detail: 'In Scenes, select a thumbnail, choose a layout and move the focus to the action. Cover private details and check the full preview.'},
          {title: 'Save and share', detail: 'Save a draft, then use Export to render your video. You can also save a frame, download captions and review the publishing notes.'},
        ],
        action: <button type="button" className="button primary" onClick={onDemo}>Open Product demo</button>,
      },
      {
        id: 'repair', title: 'Improve a recording', summary: 'Compare stabilization, voice cleanup and corrected lines.',
        steps: [
          {title: 'Choose a recording', detail: 'Open your footage in Video editor and select Improve recording.'},
          {title: 'Start small', detail: 'Select a short section. Try one picture or sound change and compare the result against the original.'},
          {title: 'Keep the best version', detail: 'Render a separate copy, check the timing and open it in Video editor. The source stays available.'},
        ],
        action: <button type="button" className="button primary" onClick={onEditor}>Open Video editor</button>,
      },
      {
        id: 'captions', title: 'Make captions or highlights', summary: 'Find spoken moments and turn them into captions.',
        steps: [
          {title: 'Open a recording', detail: 'Open Captions to analyze speech, or Tools to find highlights and prepare a draft.'},
          {title: 'Check speech tools if needed', detail: 'Studio shares its local speech tools with voice import. If anything is missing, use the caption setup to see what is installed.'},
          {title: 'Review the suggestions', detail: 'Select a caption on the timeline to check its source line. Review suggested clips with the source monitor before adding them.'},
        ],
        action: <>
          <button type="button" className="button" onClick={onCaptions}>Open caption setup</button>
          <button type="button" className="button primary" onClick={onEditor}>Open Video editor</button>
        </>,
      },
      {
        id: 'replay', title: 'Save an OBS replay', summary: 'Bring the last moments of a stream into the editor.',
        steps: [
          {title: 'Connect OBS', detail: 'Connect OBS Studio from Streamer → Connections.'},
          {title: 'Start Replay Buffer', detail: 'Enable the buffer in OBS Output settings and start it before a moment you want to capture.'},
          {title: 'Save and open a replay', detail: 'Open the OBS tools in Stream sources and choose Save replay to Studio. Select the recording when it appears.'},
        ],
        action: <button type="button" className="button primary" onClick={onReplay}>Open OBS replay tools</button>,
      },
      {
        id: 'voiceover', title: 'Create a voiceover', summary: 'Turn a script into spoken audio with a saved voice.',
        steps: [
          {title: 'Choose a voice', detail: 'Select a saved voice or use an existing reference recording, then paste a script. Add your video if you want to export with narration.'},
          {title: 'Run a quick test', detail: 'Listen to a sample before compiling the full voiceover timeline.'},
          {title: 'Preview and export', detail: 'Check the spoken timing and download the audio, captions or narrated video.'},
        ],
        status: <p className="addon-setup-status" role="status">
          {checking ? 'Checking speech setup…' : !speechRuntimeReady ? 'Set up local speech generation first.' : !speechReady ? 'Choose a speech model before generating narration.' : voiceAvailable ? 'Your speech model is ready and you have recordings available.' : resourceError ? 'Could not check your saved voices.' : 'Record or import a voice in My Voices to generate narration.'}
        </p>,
        action: !speechReady && !checking
          ? speechRuntimeReady
            ? <Link href={`/models/?returnTo=${voiceoverReturn}`} className="button primary" onClick={onClose}>Choose a speech model</Link>
            : <Link href={`/settings/?returnTo=${voiceoverReturn}#workspace-status`} className="button primary" onClick={onClose}>Review speech setup</Link>
          : !voiceAvailable && !resourceError && !checking
            ? <Link href="/voices/?section=create" className="button primary" onClick={onClose}>Open My Voices</Link>
            : <button type="button" className="button primary" onClick={onVoiceover}>Open Voiceover</button>,
      },
      {
        id: 'publish', title: 'Publish to YouTube', summary: 'Review a finished video and choose when to share it.',
        steps: [
          {title: 'Choose a video', detail: 'Select a finished edit or clip from the library, or add an MP4 from your computer.'},
          {title: 'Review and approve', detail: 'Preview the video, check its title and description, then approve it for upload.'},
          {title: 'Confirm the upload', detail: 'Check your YouTube channel, audience and visibility. Keep the video private or choose when to make it public, then confirm.'},
        ],
        action: <button type="button" className="button primary" onClick={onPublish}>Open YouTube</button>,
      },
    ]}/>
  </ChatDialog>;
}
