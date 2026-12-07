'use client';

import {isReadyVoiceCheckpoint} from '@/lib/voice-checkpoint';
import {AddonSetupSteps} from './addon-setup-steps';
import {ChatDialog} from './chat-dialog';
import {useHeart} from './heart-context';
import {SetupRepairLink} from './setup-continuation';
import Link from './app-link';

export function StudioSetup({tool, onClose, onEditor, onCaptions, onReplay, onVoiceover}: {
  tool: 'video' | 'sources' | 'voiceover' | null;
  onClose: () => void;
  onEditor: () => void;
  onCaptions: () => void;
  onReplay: () => void;
  onVoiceover: () => void;
}) {
  const {health, checkpoints, profiles, resourceError, refreshing} = useHeart();
  const speechReady = Boolean(health?.engine_available && checkpoints.some(isReadyVoiceCheckpoint));
  const checking = refreshing && !health;
  return <ChatDialog id="studio-addon-setup" title="Studio setup and guide" eyebrow="STUDIO" onClose={onClose}>
    <AddonSetupSteps initialTask={tool === 'sources' ? 'replay' : tool === 'voiceover' ? 'voiceover' : 'cut'}
      onClose={onClose} tasks={[
      {
        id: 'cut', title: 'Cut and export a video', summary: 'Start with a recording from your computer.',
        steps: [
          {title: 'Open a recording', detail: 'Select Choose recording in Video editor and pick the file you want to edit.'},
          {title: 'Keep the best part', detail: 'Set the start and end points and add the range to your edit. Preview how it looks in landscape or vertical format.'},
          {title: 'Save the result', detail: 'Export the finished clip and check the file before posting it.'},
        ],
        status: <p className="addon-setup-status" role="status">
          {checking ? 'Checking video tools…' : !health ? 'Start Mymio to check video export.' : health.ffmpeg_available === false ? 'Video export needs the FFmpeg tools from Mymio setup.' : 'Video tools are ready. Manual editing can start with a recording.'}
        </p>,
        action: health?.ffmpeg_available === false
          ? <SetupRepairLink fallback="/studio/?tool=video" label="Review video setup" className="button primary" focusHelp onContinue={onClose}/>
          : <button type="button" className="button primary" onClick={onEditor}>Open Video editor</button>,
      },
      {
        id: 'captions', title: 'Make captions or highlights', summary: 'Use the local speech recognizer to find spoken moments.',
        steps: [
          {title: 'Check the speech tools', detail: 'Studio shares Whisper and the CPU media runtime with voice import. Setup shows what is already installed.'},
          {title: 'Analyze a recording', detail: 'Add a video and choose Analyze speech. Studio reads the audio on this computer.'},
          {title: 'Review the suggestions', detail: 'Correct the words and timing before adding captions or using an automatic cut.'},
        ],
        action: <button type="button" className="button primary" onClick={onCaptions}>Open caption setup</button>,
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
          {title: 'Choose a voice', detail: 'Select a profile from My Voices and paste a script. Add your video if you want to export with narration.'},
          {title: 'Run a quick test', detail: 'Listen to a sample before compiling the full voiceover timeline.'},
          {title: 'Preview and export', detail: 'Check the spoken timing and download the audio, captions or narrated video.'},
        ],
        status: <p className="addon-setup-status" role="status">
          {checking ? 'Checking speech setup…' : !speechReady ? 'Voiceover needs a ready speech engine and model.' : profiles.length ? 'Your speech model and saved voices are ready.' : resourceError ? 'Could not check your saved voices.' : 'Record or import a voice in My Voices to generate narration.'}
        </p>,
        action: !speechReady && !checking
          ? <SetupRepairLink fallback="/studio/?tool=voiceover" label="Review speech setup" className="button primary" onContinue={onClose}/>
          : profiles.length === 0 && !resourceError && !checking
            ? <Link href="/voices/?section=create" className="button primary" onClick={onClose}>Open My Voices</Link>
            : <button type="button" className="button primary" onClick={onVoiceover}>Open Voiceover</button>,
      },
    ]}/>
  </ChatDialog>;
}
