'use client';

import {useEffect, useRef, useState, type ReactNode} from 'react';
import {AudioLines, CircleAlert, CircleCheck, Pause, Play, SlidersHorizontal} from 'lucide-react';
import Link from './app-link';
import {mediaUrl, type Profile, type Reference, type VoiceSample} from '@/lib/api';
import {application} from '@/lib/application';
import {emotionName, speechTypeName} from '@/lib/voice-samples';
import type {VoiceNextStep} from '@/lib/setup-next-step';
import {listeningMessage} from './recording-evidence';
import {VoiceStyleCoverage} from './voice-style-guide';
import {ImportedVoiceCompletion} from './voice-import-completion';

type RowProps = {
  profile: Profile;
  next: VoiceNextStep | null;
  samples: VoiceSample[];
  model: string;
  primary?: Reference;
  references: Reference[];
  byId: Map<string, Reference>;
  selected: boolean;
  locked: boolean;
  online: boolean;
  onEdit: () => void;
  onSettings: () => void;
  onRefresh: () => void;
  children: ReactNode;
};

export function VoiceLibraryRow({
  profile, next, samples, model, primary, references, byId, selected, locked, online,
  onEdit, onSettings, onRefresh, children,
}: RowProps) {
  const player = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const takes = samples.map(sample => byId.get(sample.reference_id));
  const incomplete = takes.find(item => item && item.id !== profile.reference_id && !item.transcript.trim());
  const listening = takes.find(item => item && listeningMessage(item));
  const styles = new Set(samples.map(sample => sample.emotion + ':' + sample.speech_type)).size;
  const id = encodeURIComponent(profile.id);
  const label = (playing ? 'Pause recording for ' : 'Play recording for ') + profile.name;

  useEffect(() => {
    const audio = player.current;
    setFailed(false);
    setPlaying(false);
    return () => audio?.pause();
  }, [primary?.url]);

  async function preview() {
    const audio = player.current;
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    setFailed(false);
    if (audio.error) audio.load();
    try {
      await audio.play();
    } catch (error) {
      if ((error as Error).name !== 'AbortError') setFailed(true);
    }
  }

  return <article id={'voice-profile-' + profile.id} tabIndex={-1} data-requested={selected || undefined}
    className="voice-card roster-row" aria-label={'Voice profile ' + profile.name}>
    <div className="roster-main">
      <div className="roster-title">
        {primary
          ? <button className="roster-play" type="button" aria-label={label} title={label}
              data-playing={playing} onClick={() => void preview()}>
              {playing ? <Pause size={16} fill="currentColor"/> : <Play size={16} fill="currentColor"/>}
            </button>
          : <span className="roster-play"><AudioLines size={18}/></span>}
        <div className="roster-name">
          <h3>{profile.name}</h3>
          <div className="roster-facts">
            {primary?.language_id && <span>{primary.language_id.toUpperCase()}</span>}
            {primary && <span>{primary.duration.toFixed(1)} s</span>}
            <span>{model}</span>
            <span>{profile.speed}× speed</span>
          </div>
        </div>
      </div>
      <div className="voice-profile-readiness" aria-label="Voice readiness">
        <span className="roster-status" data-problem={Boolean(next)}>
          {next ? <CircleAlert size={16}/> : <CircleCheck size={16}/>}
          {next ? 'Needs attention' : <><span className="sr-only">Ready for a private preview</span><span aria-hidden="true">Ready to test</span></>}
        </span>
        {next && <p className="roster-issue">{next.message}</p>}
      </div>
      <div className="roster-actions">
        {children}
        <button type="button" className="button small" disabled={locked} aria-label={'Edit ' + profile.name} onClick={onEdit}>Edit</button>
        <button type="button" className="button small" aria-label={'Voice settings for ' + profile.name}
          title="Voice settings" disabled={locked} onClick={onSettings}><SlidersHorizontal size={16}/><span>Voice settings</span></button>
      </div>
    </div>
    {failed && <p role="alert" className="roster-issue">Couldn’t play this sample. Check the recording and try again.</p>}
    {!next && <>
      {takes.includes(undefined) && <p className="roster-issue">Edit this profile to replace a missing style recording.</p>}
      {incomplete && <p className="roster-issue">Add the exact words for {incomplete.name} before using that style. <a href={'?section=recordings#reference-recording-' + incomplete.id}>Review recording</a></p>}
      {Boolean(profile.pending_speaker_references?.length) && <p className="roster-issue">Edit this voice to compare its pending takes with the Everyday recording.</p>}
      {listening && listening !== incomplete && !(profile.import_completion && listening === primary) && <p className="roster-note">{listeningMessage(listening)} <a href={'?section=recordings#reference-recording-' + listening.id}>Review {listening.name}</a></p>}
    </>}
    {profile.import_completion && <ImportedVoiceCompletion value={profile.import_completion} profile={profile}
      reference={primary} online={online} onSaved={onRefresh}/>}
    <div className="roster-extras">
      {primary && <details className="voice-reference-player">
        <summary>Reference recording</summary>
        <p><strong>{primary.normalization?.changed ? 'Prepared reference recording' : 'Original reference recording'}</strong>
          <span>Listen to the saved clip here. Use Test voice to hear a new sentence in private.</span>
        </p>
        <audio ref={player} controls preload="none" src={mediaUrl(primary.url)} aria-label={'Reference for ' + profile.name}
          onPlay={() => {setPlaying(true);setFailed(false);}} onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)} onError={() => {setPlaying(false);setFailed(true);}}/>
      </details>}
      <details data-advanced className="voice-card-styles">
        <summary>Speaking styles <span>{styles}</span></summary>
        <VoiceStyleCoverage samples={samples} references={references} primaryId={profile.reference_id} saved/>
      </details>
      <details>
        <summary>Profile details <span>{samples.length} {samples.length===1?'recording':'recordings'}</span></summary>
        <small className="muted">Profile ID: {profile.id}</small>
        <div className="voice-profile-details-list">
          {samples.map((sample, index) => {
            const item = takes[index];
            return <div key={sample.reference_id}>
              <strong>{item?.name ?? 'Unavailable recording'}{sample.reference_id === profile.reference_id ? ' (default recording)' : ''}</strong>
              <small>{emotionName(sample.emotion)}, {speechTypeName(sample.speech_type)}</small>
              {item && <audio controls preload="none" src={mediaUrl(item.url)} aria-label={'Sample ' + (index+1) + ' for ' + profile.name}/>}
            </div>;
          })}
        </div>
      </details>
      <details className="roster-more">
        <summary>More actions</summary>
        <Link data-advanced className="button small" href={application==='live'?'/settings/?voice='+id+'#expression-private-preview':'/studio/?voice='+id+'&delivery=manual'}>Edit delivery in {application==='live'?'Settings':'Studio'}</Link>
        <Link className="button small" href={'/studio/?voice='+id}>Use in Studio</Link>
      </details>
      <Link className="roster-live" href={'/streamer/?tab=voices&voice='+id}>Set up for Streamer</Link>
    </div>
  </article>;
}

// A continuous sound ribbon resolves into samples. This is an illustration,
// separate from the user's recordings and their measured audio levels.
export function VoiceRibbon() {
  return <svg viewBox="0 0 400 136" className="voice-ribbon" aria-hidden="true" fill="none"
    stroke="currentColor" strokeLinecap="round">
    {Array.from({length: 14}, (_, i) => {
      const v = i / 13;
      return <path key={i} opacity={0.28 + 0.68*v} strokeWidth={1.2}
        d={`M 4 68 C 42 68 52 ${60-30*v} 80 ${72-26*v} S 126 ${100+54*v} 162 68
        S 210 ${-12+94*v} 238 68 Q 250 ${88-35*v} 266 68`}/>;
    })}
    {Array.from({length: 31}, (_, i) => {
      const x = 272 + 4*i;
      const amplitude = 2 + Math.pow(Math.sin((i + 2)*0.22),2) * (42 - i*1.2) * (0.8 + 0.2*Math.sin(i*2.3));
      return <path key={i} strokeWidth={2.2} opacity={1 - i*0.018} d={`M ${x} ${68-amplitude} v ${2*amplitude}`}/>;
    })}
  </svg>;
}
