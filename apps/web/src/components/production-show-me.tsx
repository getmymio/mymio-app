'use client';

import {useRef,useState,type FormEvent} from 'react';
import {Search} from 'lucide-react';
import Link from './app-link';
import {ChatDialog} from './chat-dialog';
import {streamControlApi} from '@/lib/stream-control-api';
import './producer-tools.css';

type Check={id:string;label:string;state:'pass'|'warning'|'unknown';detail:string};
type Audio={name:string;active:boolean|null;muted:boolean|null;monitor:string|null;tracks:number[]|null};
type Snapshot={connected:boolean;scene:string|null;inputs:Audio[];checks:Check[];routing?:{stream_track:number|null};broadcasting:boolean|null};
type Direction={topic:string;message:string;rows:Check[];href:string;link:string};

const options=['Why can’t viewers hear my guest?','Why is the stream reconnecting?','How do I go to the next scene?','How can I keep a highlight?','How do I check the portrait feed?','How do I test a viewer interaction?'];

function sharedInput(row:Audio,track:number|null){
  if(row.muted)return 'Muted in OBS';
  if(row.monitor==='monitor_only')return 'Monitoring only';
  if(row.tracks?.length===0)return 'No audio tracks assigned';
  if(track&&row.tracks?.length&&!row.tracks.includes(track))return 'Missing from stream track '+track;
  return null;
}

function guide(text:string,status:Snapshot|null):Direction{
  const query=text.toLowerCase();
  const choose=(...ids:string[])=>status?.checks?.filter(row=>ids.includes(row.id))??[];
  if(/viewer interaction|recipe|snowball|physics|chat effect|throw.*prop/.test(query))return {topic:'Rehearse a viewer interaction',
    message:'Open Greenroom and choose a saved interaction. Try a sample event and read the action trace before enabling the live canvas.',
    rows:[],href:'/sandbox/?tab=rehearsal#interaction-rehearsal',link:'Open interaction rehearsal'};
  if(/viewer highlight|highlight request|export.*gif|gif.*clip/.test(query))return {topic:'Review a viewer highlight',
    message:'Open a saved replay, trim it around the moment, then approve an MP4 or GIF export.',
    rows:choose('connection'),href:'/streamer/?tab=dashboard#viewer-highlights',link:'Open Viewer highlights'};
  if(/caption|subtitle|voice shortcuts|napisy/.test(query))return {topic:'Set up live captions',
    message:'Open Live captions, choose a microphone, and check the transcript privately. Copy its Browser Source when ready.',
    rows:choose('connection','audio'),href:'/streamer/?tab=dashboard#live-captions',link:'Open Live captions'};
  if(/snapshot|restore settings|restore a show|migawk/.test(query))return {topic:'Compare a saved setup',
    message:'Open Show snapshots, choose a checkpoint and compare it with OBS. Restore is available off air.',
    rows:choose('connection','scene'),href:'/cue-cards/#show-snapshots',link:'Open Show snapshots'};
  if(/scene kit|setup a scene|scene template|szablon scen/.test(query))return {topic:'Set up new OBS scenes',
    message:'Match your camera, screen and alerts in OBS scene kits. Preview the layout, then stage a copy alongside your current scenes.',
    rows:choose('connection','scene'),href:'/cue-cards/#scene-kits',link:'Open OBS scene kits'};
  if(/go live|going live|before stream|preflight|przed stream/.test(query))return {topic:'Review your broadcast setup',
    message:'Check the current scene, connected destinations, stream details and audio routing in Go Live review.',
    rows:choose('connection','scene','output_audio','stream_connection'),href:'/streamer/?tab=dashboard#go-live-review',link:'Open Go Live review'};
  if(/portrait|vertical|pion|vertikal|verticale/.test(query))return {topic:'Check the portrait feed',
    message:'Open Portrait production to compare the landscape and portrait scenes. Verify framing and the safe area before starting the portrait output.',
    rows:choose('connection','scene'),href:'/streamer/?tab=dashboard#portrait-production',link:'Open Portrait production'};
  if(/scene|preview|holding|scena|scenę|szen|scène/.test(query))return {topic:'Prepare the next OBS scene',
    message:'Open OBS production in Cue Cards. Choose a scene in Preview, inspect it, then use Take live when it is ready.',
    rows:choose('connection','scene'),href:'/cue-cards/#obs-production',link:'Open Cue Cards production'};
  if(/highlight|replay|clip|klip|powtór/.test(query))return {topic:'Save a moment',
    message:'Queue a replay in Cue Cards or mark a moment for Studio. A queued replay plays privately here until you choose to take it live.',
    rows:choose('connection'),href:'/cue-cards/#instant-replay',link:'Open Instant replay'};
  if(/reconnect|drop|lag|stream|transmisj|zerwan/.test(query)&&!/(hear|audio|mic|sound|sły|dźwię|micro|son\b)/.test(query))return {
    topic:'Check broadcast delivery',message:'OBS can report dropped frames and connection trouble. Use Broadcast outputs to check what OBS is sending and the status from a paired relay.',
    rows:choose('connection','stream_connection'),href:'/streamer/?tab=dashboard#broadcast-outputs',link:'Open Broadcast outputs'};
  if(/hear|audio|guest|mic|sound|sły|gośc|dźwię|głos|micro|son\b/.test(query)){
    const guests=status?.inputs?.filter(row=>/guest|gość|gast|invité/i.test(row.name))??[];
    const inputs=guests.length?guests:status?.inputs?.filter(row=>row.active===true)??[];
    const warnings=inputs.flatMap(row=>{
      const detail=sharedInput(row,status?.routing?.stream_track??null);
      return detail?[{id:row.name,label:row.name,state:'warning' as const,detail}]:[];
    });
    return {topic:'Check what your audience can hear',
      message:status?.connected?(warnings.length?'OBS reported the source settings below. Listen to a private recording after adjusting the desired source.':
        'Check that the guest source is on the program scene, then record a short test in Greenroom and listen back.'):
        'Connect OBS first so Mymio can inspect the program scene and its audio routing.',
      rows:[...warnings,...choose('connection','audio','output_audio')],
      href:status?.connected?'/sandbox/?tab=rehearsal#greenroom-obs-heading':'/streamer/?tab=connections#obs-connection-settings',
      link:status?.connected?'Open the audio rehearsal':'Open OBS connection'};
  }
  return {topic:'Check your current setup',message:'Choose a common question above, or open Greenroom to check the current OBS scene, sources, and recordings.',
    rows:choose('connection','scene'),href:'/sandbox/?tab=rehearsal',link:'Open Greenroom rehearsal'};
}

export function ProductionShowMe(){
  const [open,setOpen]=useState(false);
  const [text,setText]=useState('');
  const [busy,setBusy]=useState(false);
  const [answer,setAnswer]=useState<Direction|null>(null);
  const [problem,setProblem]=useState('');
  const current=useRef<AbortController|null>(null);
  const first=useRef<HTMLButtonElement|null>(null);

  async function check(value:string){
    if(!value.trim())return;
    current.current?.abort();
    const ctl=new AbortController();current.current=ctl;
    setText(value);setBusy(true);setProblem('');
    try{
      const status=await streamControlApi<Snapshot>('/api/greenroom/checks',{signal:ctl.signal});
      if(!ctl.signal.aborted)setAnswer(guide(value,status));
    }catch(reason){
      if(!ctl.signal.aborted){setAnswer(guide(value,null));setProblem(reason instanceof Error?reason.message:'OBS status is unavailable.');}
    }finally{if(current.current===ctl&&!ctl.signal.aborted)setBusy(false);}
  }

  function submit(event:FormEvent){event.preventDefault();void check(text);}
  return <>
    <button ref={first} type="button" className="button small" onClick={()=>setOpen(true)}><Search size={15}/>Show me</button>
    {open&&<ChatDialog id="production-show-me" title="Show me" closeLabel="Close Show me" onClose={()=>{
      current.current?.abort();setBusy(false);setOpen(false);requestAnimationFrame(()=>first.current?.focus());
    }}>
      <div className="producer-tool-content">
        <form className="producer-controls" onSubmit={submit}>
          <label>What are you trying to do?<input value={text} maxLength={240} onChange={event=>setText(event.target.value)} placeholder="e.g. Why is the guest quiet?"/></label>
          <button className="button primary" disabled={busy||!text.trim()}>Check</button>
        </form>
        <div className="producer-controls">{options.map(option=><button key={option} type="button" className="button small" onClick={()=>void check(option)}>{option}</button>)}</div>
        {busy&&<p role="status">Checking your current OBS setup…</p>}
        {problem&&<p role="alert">{problem}</p>}
        {answer&&!busy&&<section className="producer-subsection">
          <h3>{answer.topic}</h3><p>{answer.message}</p>
          {answer.rows.length>0&&<ul>{answer.rows.map(row=><li key={row.id}><strong>{row.label}</strong> · {row.detail}</li>)}</ul>}
          <Link className="button" href={answer.href} onClick={()=>setOpen(false)}>{answer.link}</Link>
        </section>}
      </div>
    </ChatDialog>}
  </>;
}
