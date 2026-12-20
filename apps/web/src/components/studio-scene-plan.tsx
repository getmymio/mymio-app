'use client';

import {useEffect, useMemo, useRef, useState} from 'react';
import {ChevronDown, ChevronRight, ListVideo, Pause, Play, ScanLine} from 'lucide-react';
import {api, mediaUrl} from '@/lib/api';
import type {Box} from '@/lib/studio-demo';
import {videoTime, type VideoCue, type VideoRange, type VideoSource} from '@/lib/studio-video';

type Clip = VideoRange & {title: string; focus?: {x: number; y: number}; hidden?: Box[]};
type Props = {
  session?: Walkthrough | null;
  onSession?: (value: Walkthrough) => void;
  source: VideoSource;
  cues: VideoCue[];
  language?: string | null;
  range: VideoRange;
  available: number;
  seconds?: number;
  onBuild: (items: Clip[]) => void;
};
const kinds = {region: 'Detail changes', screen: 'Screen changes', motion: 'Movement settles', speech: 'Speech only', still: 'Screen text'};
const warnings = {
  privacy: 'Check for private details in the picture and speech. Hide them before sharing.',
  claim: 'Check figures or claims against the screen.',
  correction: 'The speaker may have corrected an earlier statement. Check both takes.',
  boundary: 'The cut may start or end mid-sentence.',
  speech_only: 'The words match. No screen change was detected here.',
  figures: 'Numbers in the spoken and visible text differ. Verify them before using this clip.',
  mismatch: 'The picture may not match your request. Compare both frames before including this clip.',
};
const visionLabels = {
  match: 'The visual model suggests a match.',
  unrelated: 'The visual model suggests a different action.',
  uncertain: 'The visual model was unsure about this change.',
};
type VisionState = 'ready' | 'model' | 'runtime' | 'projector';
type Suggestion = VideoRange & {
  id: number; kind: keyof typeof kinds; at: number; before: number; after: number; hold: number;
  title: string; quote: string; focus: Clip['focus'] | null; flags: (keyof typeof warnings)[];
  visible?: string; covers?: Box[]; omitCovers?: boolean;
  visual?: keyof typeof visionLabels;
  fit: boolean; ai: boolean; selected: boolean;
};
type Plan = {items: Suggestion[]; notice: string};
export type Walkthrough = {
  source:string; start:number; end:number; whole:boolean; target:number; brief:string;
  ai:boolean; readText:boolean; visual:boolean; markers:boolean; index:number; plan:Plan|null; open:boolean;
};
type Progress = {percent: number; message: string};
const duration = (item: VideoRange) => Math.round((item.end-item.start)*30)/30;
const stamp = (t: number) => videoTime(Math.round(t*100)/100, true);
const usable = ({start, end}: VideoRange) => end-start >= 1 && end-start <= 3600;
const times = ({start, end}: VideoRange) => stamp(start)+' – '+stamp(end);
const unit = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;

function verified(result: Plan, range: VideoRange) {
  if (!Array.isArray(result?.items) || result.items.length > 32 || typeof result.notice !== 'string') return false;
  const ids = new Set<number>();
  return result.items.every((item, index, rows) => {
    if (!item || !Number.isSafeInteger(item.id) || ids.has(item.id) || !Object.hasOwn(kinds, item.kind)) return false;
    ids.add(item.id);
    return [item.start, item.end, item.before, item.after, item.at].every(Number.isFinite)
      && item.start >= range.start-.001 && item.end <= range.end+.001
      && item.end-item.start >= .1 && item.end-item.start <= 120
      && item.at >= item.start-.001 && item.at <= item.end+.001
      && (!index || item.at >= rows[index-1].at)
      && typeof item.title === 'string' && typeof item.quote === 'string'
      && typeof item.selected === 'boolean' && Array.isArray(item.flags)
      && (!item.flags.length || !item.selected) && item.flags.every(flag => Object.hasOwn(warnings, flag))
      && (!item.focus || unit(item.focus.x) && unit(item.focus.y))
      && (!item.covers || Array.isArray(item.covers) && item.covers.length <= 8
        && item.covers.every(box => [box.x, box.y, box.w, box.h].every(unit)
          && box.x+box.w <= 1.001 && box.y+box.h <= 1.001));
  });
}

function ReviewFrame({source, item}: {source: VideoSource; item: Suggestion}) {
  const player = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState(false);
  const [ready, setReady] = useState(false);
  const [at, setAt] = useState(item.after);
  const speech = item.kind === 'speech' || item.kind === 'still';
  const show = (t: number) => {
    const v = player.current;
    if (!v) return;
    v.pause();
    v.currentTime = Math.max(item.start, Math.min(t, item.end-.03));
    setAt(t);
  };
  useEffect(() => {
    const v = player.current;
    if (!v) return;
    // Leaving Screens or collapsing the review must silence this player.
    const visibility = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) v.pause(); });
    visibility.observe(v);
    return () => { visibility.disconnect(); v.pause(); };
  }, []);
  if (error) return <small role="alert">This browser cannot preview the recording. Check it in Studio before adding this clip.</small>;
  return <>
    <video aria-label={'Review '+times(item)} ref={player} preload="metadata" playsInline
      src={mediaUrl(source.media_url)}
      onLoadedMetadata={() => { setReady(true); show(speech ? item.start : item.after); }}
      onTimeUpdate={e => { if (e.currentTarget.currentTime >= item.end) e.currentTarget.pause(); }}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onError={() => setError(true)}/>
    <div className="sdp-actions">
      <button className="button" type="button" disabled={!ready} aria-label={playing ? 'Pause clip' : 'Play clip'}
        onClick={() => {
          if (playing) { player.current?.pause(); return; }
          show(item.start);
          void player.current?.play().catch(e => { if (e.name !== 'AbortError') setError(true); });
        }}>{playing ? <Pause size={14}/> : <Play size={14}/>} {speech && 'Play clip'}</button>
      {!speech && ([['Before', item.before], ['Change', item.at], ['After', item.after]] as const).map(([name, t]) =>
        <button key={name} className="button" type="button" disabled={!ready} aria-pressed={at === t && !playing}
          onClick={() => show(t)}>{name}</button>)}
    </div>
  </>;
}

function PlanPanel({source, cues, range, language, available, seconds = 120, onBuild, session, onSession, open}: Props & {open:boolean}) {
  const fullRange = {start: 0, end: source.duration};
  const [whole, setWhole] = useState(session?.whole ?? (!usable(range) && usable(fullRange)));
  const marked = whole ? fullRange : range;
  const [target, setTarget] = useState(session?.target ?? 30);
  const [brief, setBrief] = useState(session?.brief ?? '');
  const [ai, setAi] = useState(session?.ai ?? false);
  const [readText, setReadText] = useState(session?.readText ?? false);
  const [visual, setVisual] = useState(session?.visual ?? false);
  const [visionState, setVisionState] = useState<VisionState>();
  const [checking, setChecking] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(session?.plan ?? null);
  const [index, setIndex] = useState(session?.index ?? 0);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState('');
  const [markers, setMarkers] = useState(session?.markers ?? true);
  useEffect(()=>{
    if(open || session)onSession?.({source:source.id, start:range.start, end:range.end, whole, target, brief,
      ai, readText, visual, plan, index, markers, open});
  },[source.id,range.start,range.end,whole,target,brief,ai,readText,visual,plan,index,markers,open,onSession]);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const transcript = useMemo(() => cues.filter(c => c.start < marked.end && c.end > marked.start && c.text.trim()),
    [cues, marked.start, marked.end]);
  const canRank = !!brief.trim() && (transcript.length > 0 || readText);
  const limit = Math.floor(Math.min(120, seconds, marked.end-marked.start)*100)/100;
  const aim = Math.min(limit, target);
  const endpoint = '/api/studio/video/sources/'+source.id+'/scene-plan';

  async function checkVision(install = false) {
    setChecking(true);
    setError('');
    try {
      const {state} = await api<{state: VisionState}>('/api/studio/video/scene-vision'+(install ? '/install' : ''),
        {method: install ? 'POST' : 'GET'});
      setVisionState(state);
      setVisual(state === 'ready');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Restart Studio to check picture review.');
    } finally {
      setChecking(false);
    }
  }

  async function propose() {
    if (controller.current) return;
    const active = new AbortController();
    const {signal} = active;
    controller.current = active;
    const requestId = crypto.randomUUID().replaceAll('-', '');
    setProgress({percent: 0, message: 'Reading the recording locally'});
    setError('');
    let polling = false;
    const timer = window.setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const status = await api<Progress>(endpoint+'/'+requestId, {signal});
        if (!signal.aborted && status.percent) setProgress(status);
      } catch { /* The analysis request owns errors. */ }
      finally { polling = false; }
    }, 1000);
    try {
      const result = await api<Plan>(endpoint, {method: 'POST', signal, body: JSON.stringify({
        ...marked, target: aim, available, brief: brief.trim(), use_ai: ai && canRank, language: language || 'auto',
        request_id: requestId, read_text: readText, visual: visual && !!brief.trim(),
        cues: transcript.map(({start, end, text}) => ({start, end, text})),
      })});
      if (signal.aborted) return;
      if (!verified(result, marked)) throw new Error('Studio could not verify these scenes. Try scanning a shorter range.');
      setPlan(result);
      setIndex(Math.max(0, result.items.findIndex(item => item.selected)));
    } catch (e) {
      if (!signal.aborted) setError((e as {status?: number})?.status === 404
        ? 'Reopen the recording in Studio. If this still fails, update and restart the app to enable scene planning.'
        : e instanceof Error ? e.message : 'Could not plan scenes. Retry with a shorter range.');
    } finally {
      window.clearInterval(timer);
      active.abort();
      controller.current = null;
      setProgress(null);
    }
  }
  if (progress) return <div className="sdp-suggestion" role="status">
    <strong>{progress.message}</strong>
    <progress aria-label="Screen review progress" max={100} value={progress.percent || undefined}/>
    <button type="button" className="button" onClick={() => controller.current?.abort()}>Stop review</button>
  </div>;
  const options = Array.from(new Set([15, 30, 60, 120, aim].map(n => Math.min(n, limit)))).sort((a,b) => a-b);
  if (!plan) return <div className="sdp-suggestion">
    <small>Find actions and the results that stay on screen. Review every clip before adding it.</small>
    {range.start === 0 && range.end === source.duration
      ? <strong>Recording · {times(range)}</strong>
      : <label>Search in<select value={whole ? 'whole' : 'range'} onChange={e => setWhole(e.target.value === 'whole')}>
        <option value="range">Marked range · {times(range)}</option>
        <option value="whole" disabled={!usable(fullRange)}>Full recording · {stamp(source.duration)}</option>
      </select></label>}
    {!usable(marked) ? <small role="alert">Mark a range of one second to one hour in Studio.</small>
      : available < 1 || limit < 1 ? <small>Shorten or remove a scene to make space for new clips.</small>
      : <>
        <label>What should the viewer learn? (optional)
          <input value={brief} maxLength={400} placeholder="How to invite a teammate" onChange={e => setBrief(e.target.value)}/>
        </label>
        <label>Length of added clips<select value={aim} onChange={e => setTarget(+e.target.value)}>
          {options.map(n => <option key={n} value={n}>Up to {n} seconds</option>)}
        </select></label>
        <label><input type="checkbox" checked={readText} onChange={e => setReadText(e.target.checked)}/>
          Read screen text on Windows</label>
        {readText && <small>Check up to 12 frames locally for matching labels and possible private details.</small>}
        {canRank && <label><input type="checkbox" checked={ai} onChange={e => setAi(e.target.checked)}/>
          Use local AI to rank matching quotes{readText ? ' and labels' : ''}</label>}
        {brief.trim() && <>
          <label><input type="checkbox" disabled={checking} checked={visual}
            onChange={e => e.target.checked ? void checkVision() : setVisual(false)}/>
            Compare pictures with local AI</label>
          {checking && <small role="status">{visionState === 'projector' ? 'Downloading and checking the picture pack…' : 'Checking local models…'}</small>}
          {visual && <small>Check up to three before and after pairs against your brief. Frames stay on this computer. This step takes longer.</small>}
          {!checking && visionState === 'projector' && <>
            <small>Picture review requires a separate vision file. Only the model is downloaded from Hugging Face.</small>
            <button type="button" className="button" onClick={() => void checkVision(true)}>Install picture pack · 205 MB</button>
          </>}
          {!checking && (visionState === 'model' || visionState === 'runtime') && <small role="status">
            In Chat persona, set up local chat and install Qwen3.5 0.8B – Lightweight. Return here and check this option again.
          </small>}
        </>}
        {!transcript.length && <small>No transcript here. Studio can find visual changes. Transcribe this section first to match spoken words.</small>}
        <button className="button primary" type="button" disabled={checking} onClick={() => void propose()}><ScanLine size={15}/>Find video scenes</button>
      </>}
    {error && <small role="alert">{error}</small>}
  </div>;

  const items = plan.items;
  const item = items[index];
  const chosen = items.filter(row => row.selected);
  const used = chosen.reduce((n, row) => n+duration(row), 0);
  const excess = used-aim;
  const overlaps = chosen.some((row, i) => i > 0 && row.start < chosen[i-1].end);
  const patch = (id: number, changes: Partial<Suggestion>) =>
    setPlan({...plan, items: items.map(row => row.id === id ? {...row, ...changes} : row)});
  const add = () => onBuild(chosen.map(({start, end, title, focus, covers, omitCovers}) =>
    ({start, end, title: title.trim(), ...(focus && markers ? {focus} : {}),
      ...(covers?.length && !omitCovers ? {hidden: covers} : {})})));
  return <div className="sdp-suggestion">
    <div className="sdp-row">
      <strong>{items.length ? 'Review scenes' : 'No matches'}</strong>
      <button className="button" type="button" onClick={() => setPlan(null)}>Edit search</button>
    </div>
    {plan.notice && <small role="status">{plan.notice}</small>}
    {!item ? <small>Try another range with a visible change, or use the marked video directly.</small>
      : <>
        {brief && !items.some(row => row.fit || row.ai) && <small>No matching text. These suggestions are based on screen changes.</small>}
        <label>Compare suggestions<select value={index} onChange={e => setIndex(+e.target.value)}>
          {items.map((row, i) => <option key={row.id} value={i}>
            {row.selected ? '✓ ' : row.flags.length ? 'Check · ' : ''}{stamp(row.at)} · {row.title.slice(0, 40)}
          </option>)}
        </select></label>
        <small>{kinds[item.kind]} · {times(item)}
          {item.ai ? ' · AI choice' : item.fit ? ' · Matched words' : ''}</small>
        <ReviewFrame key={item.id} source={source} item={item}/>
        {item.visible && <small>Screen text · {item.visible}</small>}
        {item.quote && <small>Heard · {item.quote}</small>}
        {item.visual && <small>{visionLabels[item.visual]}</small>}
        {item.flags.map(flag => <small key={flag} role="alert">{warnings[flag]}</small>)}
        {!!item.covers?.length && <>
          <label><input type="checkbox" checked={!item.omitCovers} onChange={e => patch(item.id, {omitCovers: !e.target.checked})}/>
            Cover detected lines when adding</label>
          <small>After adding, check each cover in Screens. It stays in one position, even if the content moves.</small>
        </>}
        <label>Scene title<input maxLength={140} value={item.title} onChange={e => patch(item.id, {title: e.target.value})}/></label>
        <div className="sdp-row">
          <label><input type="checkbox" checked={item.selected} onChange={e => patch(item.id, {selected: e.target.checked})}/>
            {item.flags.length ? 'Reviewed, include' : 'Include clip'}</label>
          <button type="button" className="button" aria-label="Previous suggestion" disabled={!index} onClick={() => setIndex(index-1)}>‹</button>
          {index+1}/{items.length}
          <button type="button" className="button" aria-label="Next suggestion" disabled={index+1 >= items.length} onClick={() => setIndex(index+1)}>›</button>
        </div>
        {chosen.some(row => row.focus) && <label><input type="checkbox" checked={markers} onChange={e => setMarkers(e.target.checked)}/>
          Point to changed details</label>}
        {!readText && <small>Check the footage for private details. Warnings only cover transcript text.</small>}
        <strong>{chosen.length} of {available} spaces · {used.toFixed(1)} / {aim} seconds</strong>
        {overlaps && <small role="alert">Selected clips overlap. Leave one out.</small>}
        {chosen.length > available && <small role="alert">Leave out {chosen.length-available} clips to fit this presentation.</small>}
        {excess > .001 && <div className="sdp-actions">
          {used <= limit ? <button type="button" className="button" onClick={() => setTarget(Math.ceil(used*100)/100)}>
            Allow {Math.ceil(excess*10)/10} more seconds</button>
            : <small role="alert">Free up {Math.ceil((used-limit)*10)/10} seconds or leave out a clip.</small>}
        </div>}
        <button type="button" className="button primary" disabled={!chosen.length || chosen.length > available || excess > .001 || overlaps}
          onClick={add}>Add {chosen.length} {chosen.length === 1 ? 'scene' : 'scenes'} in order</button>
      </>}
  </div>;
}

export function StudioScenePlan(props: Props) {
  const {source, range} = props;
  const saved = props.session?.source===source.id && props.session.start===range.start &&
    props.session.end===range.end ? props.session : null;
  const [open, setOpen] = useState(saved?.open??false);
  return <details open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="sdp-row"><span><ListVideo size={15}/> Plan a walkthrough</span>
      {open ? <ChevronDown size={15}/> : <ChevronRight size={15}/>}</summary>
    <PlanPanel key={[source.id, range.start, range.end].join(':')} {...props} session={saved} open={open}/>
  </details>;
}
