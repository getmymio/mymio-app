'use client';

import {Check, CircleAlert, CircleHelp, Download, Headphones, Monitor, RefreshCw, ShieldCheck, Square, Video} from 'lucide-react';
import {useEffect, useId, useRef, useState, type ReactNode, type SyntheticEvent} from 'react';
import {api, mediaUrl} from '@/lib/api';
import {pollWhileVisible} from '@/lib/visible-polling';
import Link from './app-link';
import {useHeart} from './heart-context';
import './greenroom-rehearsal.css';

type Outcome = 'pass' | 'warning' | 'unknown';
type Track = {index: number; label: string; peak_dbfs?: number | null; playback_url: string | null};
type Rehearsal = {
  id: string;
  status: 'recording' | 'finalizing' | 'ready' | 'failed';
  duration_seconds: number;
  remaining_seconds: number;
  message: string;
  filename?: string;
  playback_url?: string | null;
  download_url?: string | null;
  media_note?: string;
  review_note?: string;
  tracks?: Track[];
  audio_routing?: {recording_tracks:number[] | null;stream_track:number | null} | null;
};
type GreenroomStatus = {
  connected: boolean;
  message: string;
  broadcasting: boolean | null;
  recording: boolean | null;
  scene: string | null;
  rehearsal: Rehearsal | null;
};
type AudioInput = {
  name: string;
  muted: boolean | null;
  tracks: number[] | null;
  monitor: string | null;
  active: boolean | null;
};
type Checks = GreenroomStatus & {
  checks: {id: string; label: string; state: Outcome; detail: string}[];
  inputs: AudioInput[];
  stats?: {
    local_latency_ms: number | null;
    fps: number | null;
    render_skipped_frames: number | null;
    encoding_skipped_frames: number | null;
    stream_skipped_frames: number | null;
    stream_total_frames: number | null;
    stream_congestion: number | null;
    stream_reconnecting: boolean | null;
  } | null;
};

const endpoint = '/api/greenroom';
const failureMessage = (error: unknown) => error instanceof Error ? error.message : 'Greenroom could not complete the request. Try again.';
const outcomeLabels: Record<Outcome, string> = {pass:'Ready', warning:'Check this', unknown:'Unverified'};
const outcomeIcons = {pass:Check, warning:CircleAlert, unknown:CircleHelp};
const monitorLabels: Record<string, string> = {
  off:'Off',
  monitor_only:'Listen only',
  monitor_and_output:'Listen and output',
};

export function GreenroomRehearsal({cues, audioOnly=false}: {cues?: (recording: boolean) => ReactNode; audioOnly?: boolean}) {
  const {health, refresh, refreshing} = useHeart();
  const instance = useId();
  const id = audioOnly ? instance : 'greenroom';
  const online = Boolean(health);
  const [status, setStatus] = useState<GreenroomStatus | null>(null);
  const [checks, setChecks] = useState<Checks | null>(null);
  const [action, setAction] = useState<'checking' | 'starting' | 'stopping' | null>(null);
  const [problem, setProblem] = useState('');
  const [readProblem, setReadProblem] = useState('');
  const [seconds, setSeconds] = useState<30 | 60>(30);
  const requestInProgress = useRef(false);
  const currentRead = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const reviewOnFinish = useRef(false);
  const statusRef = useRef<GreenroomStatus | null>(null);
  const rehearsal = status?.rehearsal;
  const recording = rehearsal?.status === 'recording';
  const finalizing = rehearsal?.status === 'finalizing';
  const inProgress = recording || finalizing;
  const readyToStart = online && !readProblem && status?.connected && status.broadcasting === false && status.recording === false && !inProgress;
  const canCue = online && !readProblem && recording && action !== 'stopping' && status?.connected && status.broadcasting === false;
  const remaining = Math.max(0, Math.ceil(rehearsal?.remaining_seconds ?? 0));
  const sameScene = checks?.scene === status?.scene;

  function accept(value: GreenroomStatus) {
    statusRef.current = value;
    setStatus(value);
  }

  useEffect(() => {
    mounted.current = true;
    return () => {mounted.current = false;};
  }, []);

  useEffect(() => {
    if (!online) return;
    let previousIdleRead = -Infinity;
    const stop = pollWhileVisible(() => {
      if (requestInProgress.current || currentRead.current) return;
      const lastPhase = statusRef.current?.rehearsal?.status;
      const now = performance.now();
      if (lastPhase !== 'recording' && lastPhase !== 'finalizing' && now - previousIdleRead < 4000) return;
      previousIdleRead = now;
      const read = new AbortController();
      currentRead.current = read;
      const timeout = setTimeout(() => read.abort('timeout'), 8000);
      void api<GreenroomStatus>(`${endpoint}/status`, {signal:read.signal}).then(value => {
        if (read.signal.aborted) return;
        accept(value);
        setReadProblem('');
      }).catch(error => {
        if (!read.signal.aborted || read.signal.reason === 'timeout') {
          setReadProblem(read.signal.aborted ? 'OBS status took too long to confirm. Greenroom will check again.' : failureMessage(error));
        }
      }).finally(() => {
        clearTimeout(timeout);
        if (currentRead.current === read) currentRead.current = null;
      });
    }, 1000);
    return () => {
      currentRead.current?.abort();
      currentRead.current = null;
      stop();
    };
  }, [online]);

  useEffect(() => {
    if (rehearsal?.status === 'ready' && reviewOnFinish.current) {
      reviewOnFinish.current = false;
      reviewHeading.current?.focus();
    }
  }, [rehearsal?.status]);

  async function act(kind: 'checking' | 'starting' | 'stopping') {
    if (requestInProgress.current) return;
    requestInProgress.current = true;
    currentRead.current?.abort();
    setAction(kind);
    setProblem('');
    const signal = AbortSignal.timeout(kind === 'checking' ? 20000 : 12000);
    try {
      if (kind === 'checking') {
        const value = await api<Checks>(`${endpoint}/checks`, {signal});
        if (!mounted.current) return;
        accept(value);
        setChecks(value);
      } else {
        const path = kind === 'starting' ? 'rehearsals' : `rehearsals/${encodeURIComponent(rehearsal?.id ?? '')}/stop`;
        const value = await api<GreenroomStatus>(`${endpoint}/${path}`, {
          method:'POST',
          headers:{'X-Mymio-Greenroom':'1'},
          ...(kind === 'starting' ? {body:JSON.stringify({duration_seconds:audioOnly ? 10 : seconds})} : {}),
          signal,
        });
        if (!mounted.current) return;
        reviewOnFinish.current = true;
        accept(value);
      }
      setReadProblem('');
    } catch (error) {
      if (mounted.current) {
        setProblem(signal.aborted
          ? kind === 'checking' ? 'OBS did not finish the check in time. Try checking again.' : 'OBS has not confirmed the request. Wait for the status to refresh before trying again.'
          : failureMessage(error));
        if (kind !== 'checking') setReadProblem('Waiting for an updated OBS status.');
      }
    } finally {
      requestInProgress.current = false;
      if (mounted.current) setAction(null);
    }
  }

  const connection = !online ? 'Mymio is offline' : readProblem ? 'Waiting for OBS status' : !status ? 'Checking OBS…' : !status.connected ? 'OBS is disconnected' : status.broadcasting ? 'OBS is broadcasting' : status.recording && !inProgress ? 'OBS is recording outside Greenroom' : status.broadcasting === null || status.recording === null ? 'OBS output is unverified' : 'OBS is connected';
  const connectionMessage = !online ? 'Start Mymio from the desktop launcher, then reconnect.' : readProblem || status?.message;

  return <div className="greenroom-rehearsal">
    {!audioOnly && <section className="greenroom-step" aria-labelledby={id+'-obs-heading'}>
      <div className="greenroom-step-head">
        <div className="greenroom-step-title"><span className="greenroom-step-icon"><Monitor size={19} aria-hidden="true"/></span><div><h2 id={id+'-obs-heading'}>Check OBS</h2><p>Open the scene you plan to use and check how its audio is routed.</p></div></div>
        <button type="button" className="button" disabled={!online || !status?.connected || action !== null || inProgress} onClick={() => void act('checking')}><RefreshCw size={15} aria-hidden="true"/>{action === 'checking' ? 'Checking OBS…' : checks ? 'Run checks again' : 'Run OBS checks'}</button>
      </div>
      <div className="greenroom-connection">
        <div role="status"><strong>{connection}</strong>{status?.scene && online && !readProblem && <span>Program scene · {status.scene}</span>}{connectionMessage && <p>{connectionMessage}</p>}</div>
        {!online ? <button type="button" className="button" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? 'Reconnecting…' : 'Reconnect to Mymio'}</button> : <Link className="button quiet" href="/streamer/?tab=connections#obs-connection-settings">OBS connection settings</Link>}
      </div>
      {checks && sameScene && <><ul className="greenroom-checklist" aria-label="OBS checks">
        {checks.checks.map(check => {
          const Icon = outcomeIcons[check.state];
          return <li data-outcome={check.state} key={check.id}><Icon size={17} aria-hidden="true"/><div><strong>{check.label}</strong><p>{check.detail}</p></div><small>{outcomeLabels[check.state]}</small></li>;
        })}
      </ul>{checks.inputs.length > 0 && <details className="greenroom-details"><summary>OBS audio inputs and tracks</summary><p>These are settings from OBS. Listen to the rehearsal to confirm which sounds were captured.</p><div className="greenroom-table-scroll"><table><thead><tr><th scope="col">Source</th><th scope="col">Audio</th><th scope="col">Assigned tracks</th><th scope="col">Monitoring</th></tr></thead><tbody>
        {checks.inputs.map(input => <tr key={input.name}><th scope="row">{input.name}</th><td>{input.muted === true ? 'Muted' : input.muted === false ? 'Unmuted' : 'Unverified'}{input.active === false ? ' · inactive' : ''}</td><td>{input.tracks === null ? 'Unverified' : input.tracks.length ? input.tracks.join(', ') : 'None'}</td><td>{input.monitor && monitorLabels[input.monitor] || 'Unverified'}</td></tr>)}
      </tbody></table></div></details>}</>}
      {checks && !sameScene && <p className="greenroom-note">The program scene changed. Run the checks again for the current scene.</p>}
      <details className="greenroom-details">
        <summary>Connection and stream delivery</summary>
        <p>{!online || readProblem || !status?.connected ? 'Connect OBS to see its output state.' : status.broadcasting ? 'OBS reports an active stream. Greenroom leaves it untouched.' : status.broadcasting === false ? 'OBS is off air. Use your streaming service’s test mode if you need to verify delivery and the service offers one.' : 'Greenroom cannot confirm if OBS is on air. Check the output indicators in OBS.'}</p>
        {online && !readProblem && status?.connected && checks?.stats && checks.broadcasting === status.broadcasting && <ConnectionStats stats={checks.stats} broadcasting={status.broadcasting === true}/>}
      </details>
    </section>}

    <section className="greenroom-step" aria-labelledby={id+'-record-heading'}>
      <div className="greenroom-step-head"><div className="greenroom-step-title"><span className="greenroom-step-icon"><Video size={19} aria-hidden="true"/></span><div><h2 id={id+'-record-heading'}>{audioOnly ? 'Capture a mix sample' : 'Record a rehearsal'}</h2><p>{audioOnly ? 'Speak into your mic and play any sounds you want to check. OBS saves a ten-second local recording using its current recording tracks.' : 'Speak into your mic, play a sound and trigger an alert. OBS saves a local recording.'}</p></div></div></div>
      <div className="greenroom-off-air"><ShieldCheck size={16} aria-hidden="true"/><p>{audioOnly ? `${connection}. OBS must be off air and idle to record a mix sample.` : status?.broadcasting ? 'Finish streaming in OBS before rehearsing.' : 'Greenroom only records while OBS is off air and idle. Your live alert queue stays separate.'}</p></div>
      {audioOnly && connectionMessage && <p role="status">{connectionMessage}</p>}
      {problem && <p className="greenroom-error" role="alert">{problem}</p>}
      {inProgress ? <div className="greenroom-recording">
        <div className="greenroom-recording-head"><strong role="status">{finalizing ? 'Preparing the recording' : 'Rehearsal in progress'}</strong>{recording && <span>{remaining} sec left</span>}</div>
        {recording && <progress aria-label="Rehearsal elapsed time" max={rehearsal.duration_seconds} value={Math.max(0, rehearsal.duration_seconds - remaining)}/>}
        <p>{!online ? 'Reconnect to Mymio to check this recording. You can stop it in OBS if needed.' : finalizing ? rehearsal.message : 'Try the sounds you want to hear back. You can finish early.'}</p>
        {recording && <button type="button" className="button" disabled={action !== null || !online || Boolean(readProblem)} onClick={() => void act('stopping')}><Square size={14} aria-hidden="true"/>{action === 'stopping' ? 'Finishing…' : 'Finish recording'}</button>}
      </div> : <div className="greenroom-record-controls">
        {!audioOnly && <label>Rehearsal length<select value={seconds} onChange={event => setSeconds(event.target.value === '60' ? 60 : 30)}><option value={30}>30 seconds</option><option value={60}>60 seconds</option></select></label>}
        <button type="button" className="button primary" disabled={!readyToStart || action !== null} onClick={() => void act('starting')}><Video size={16} aria-hidden="true"/>{action === 'starting' ? 'Starting…' : audioOnly ? 'Record 10-second sample' : 'Start private recording'}</button>
      </div>}
      {cues?.(Boolean(canCue))}
    </section>

    <section className="greenroom-step" aria-labelledby={id+'-review-heading'}>
      <div className="greenroom-step-head"><div className="greenroom-step-title"><span className="greenroom-step-icon"><Headphones size={19} aria-hidden="true"/></span><div><h2 id={id+'-review-heading'} tabIndex={-1} ref={reviewHeading}>Review the recording</h2><p>{rehearsal?.status === 'ready' ? (audioOnly ? 'Choose a recorded track and listen to the mix.' : 'Listen for your voice, the game or guest, and the alert. Check that your scene looks right.') : 'Your recording will appear here when it is ready.'}</p></div></div></div>
      {rehearsal?.status === 'failed' && <p role="alert" className="greenroom-error">{rehearsal.message}</p>}
      {rehearsal?.status === 'ready' && <ReviewRecording key={rehearsal.id} rehearsal={rehearsal} audioOnly={audioOnly}/>}
    </section>
  </div>;
}

function ConnectionStats({stats, broadcasting}: {stats:NonNullable<Checks['stats']>; broadcasting:boolean}) {
  const metrics: [string, string | number | null][] = [
    ['Local OBS response', stats.local_latency_ms == null ? null : `${Math.round(stats.local_latency_ms)} ms`],
    ['OBS frame rate', stats.fps == null ? null : `${stats.fps.toFixed(1)} fps`],
    ['Rendering frames skipped', stats.render_skipped_frames],
    ['Encoding frames skipped', stats.encoding_skipped_frames],
  ];
  if (broadcasting) metrics.push(
    ['Streaming connection', stats.stream_reconnecting == null ? null : stats.stream_reconnecting ? 'Reconnecting' : 'Connected'],
    ['Stream frames skipped', stats.stream_skipped_frames == null ? null : stats.stream_total_frames == null ? stats.stream_skipped_frames : `${stats.stream_skipped_frames} of ${stats.stream_total_frames}`],
    ['Stream congestion', stats.stream_congestion == null ? null : `${Math.round(stats.stream_congestion * 100)}%`],
  );
  const known = metrics.filter(([, value]) => value != null);
  if (!known.length) return null;
  return <><p>Snapshot from the last OBS check. Frame counts can include activity before the rehearsal.</p><dl className="greenroom-metrics">
    {known.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl></>;
}

function ReviewRecording({rehearsal, audioOnly}: {rehearsal: Rehearsal; audioOnly: boolean}) {
  const [activeTrack, setTrack] = useState<number | null>(null);
  const [playbackError, setPlaybackError] = useState(false);
  const player = useRef<HTMLMediaElement>(null);
  const resume = useRef<{time: number; playing: boolean} | null>(null);
  const tracks = rehearsal.tracks ?? [];
  const recorded = rehearsal.audio_routing?.recording_tracks;
  const trackMap = recorded?.length === tracks.length ? recorded : undefined;
  const stream = rehearsal.audio_routing?.stream_track;
  const playableTracks = tracks.filter(track => track.playback_url);
  const firstTrack = playableTracks.find(track => stream != null && trackMap?.[track.index] === stream) ?? playableTracks[0];
  const track = playableTracks.find(item => item.index === activeTrack) ?? firstTrack;
  const playback = track?.playback_url ?? rehearsal.playback_url;
  const trackLabel = (item:Track) => trackMap ? `OBS track ${trackMap[item.index]}${stream===trackMap[item.index]?' · stream mix':''}` : item.label;

  function chooseTrack(index: number) {
    if (player.current) resume.current = {time:player.current.currentTime, playing:!player.current.paused};
    setPlaybackError(false);
    setTrack(index);
  }

  function restoreTime(event: SyntheticEvent<HTMLMediaElement>) {
    const previous = resume.current;
    resume.current = null;
    if (!previous) return;
    const player = event.currentTarget;
    player.currentTime = Math.min(previous.time, Number.isFinite(player.duration) ? player.duration : previous.time);
    if (previous.playing) void player.play().catch(() => {});
  }

  return <div className="greenroom-review">
    {playableTracks.length > 1 && <label>Listen to audio track<select value={track?.index} onChange={event => chooseTrack(Number(event.target.value))}>
      {playableTracks.map(item => <option key={item.index} value={item.index}>{trackLabel(item)}</option>)}
    </select></label>}
    {audioOnly && playableTracks.length === 1 && <p>{trackLabel(playableTracks[0])}</p>}
    {track?.peak_dbfs != null && track.peak_dbfs <= -60 && <p className="greenroom-note">{trackLabel(track)} is silent or very quiet. Check the source volume, mute state, and recording track assignment in OBS.</p>}
    {playback && !playbackError && (audioOnly ? <audio key={playback} ref={element=>{player.current=element;}} aria-label="Private OBS audio sample" controls preload="metadata" src={mediaUrl(playback)} onLoadedMetadata={restoreTime} onError={() => setPlaybackError(true)}/> :
      <video key={playback} ref={element=>{player.current=element;}} aria-label="Private rehearsal recording" controls playsInline preload="metadata" src={mediaUrl(playback)} onLoadedMetadata={restoreTime} onError={() => setPlaybackError(true)}/>)}
    {playbackError && <p className="greenroom-note" role="status">This browser could not play the recording. Download it to review it in your video player.</p>}
    {rehearsal.media_note && <p className="greenroom-note">{rehearsal.media_note}</p>}
    {rehearsal.review_note && <p className="greenroom-note">{rehearsal.review_note}</p>}
    <div className="greenroom-download">
      {rehearsal.download_url && <a className="button" href={mediaUrl(rehearsal.download_url)} download={rehearsal.filename ?? 'mymio-rehearsal'}><Download size={15} aria-hidden="true"/>Download recording</a>}
      {rehearsal.filename && <span>{rehearsal.filename}</span>}
    </div>
    {!audioOnly && <details className="greenroom-details greenroom-review-guide"><summary>What to listen and look for</summary><ul>
      <li>Mic and any guest voices are clear over the game or music.</li>
      <li>The sample alert is visible and its audio plays where expected.</li>
      <li>The recording shows the right camera or game with no blank captures.</li>
    </ul></details>}
  </div>;
}
