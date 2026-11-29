import {AudioLines, ListChecks, UserRound} from 'lucide-react';
import {ProcessGuide} from './process-guide';

type VoiceStep = 0 | 1 | 2;
type GuideState = 'ready' | 'working' | 'blocked';

export function VoiceOnboarding({current, state = 'ready', detail, choosingSource=false}: {
  current: VoiceStep;
  state?: GuideState;
  detail?: string;
  choosingSource?:boolean;
}) {
  const steps = [
    {icon: AudioLines, label: choosingSource?'Choose audio':'Record or upload', detail: choosingSource?'Record or upload a short clip, or find speakers in a YouTube link or media file.':'Use your microphone or choose a WAV with one person speaking.'},
    {icon: ListChecks, label: choosingSource?'Check the speech':'Check the words', detail: choosingSource?'Check your clip and its words, or review the speakers found in an import.':'Listen, type the exact words you hear, then save the recording.'},
    {icon: UserRound, label: 'Save your voice', detail: choosingSource?'Find your saved voice here and test a new sentence privately.':'Give your voice a name. Once saved, test a new sentence privately.'}
  ];
  if (detail) steps[current].detail = detail;
  return <ProcessGuide label="Create your first voice" steps={steps} current={current} state={state}/>;
}
