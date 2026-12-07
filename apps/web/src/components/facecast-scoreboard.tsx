'use client';

import {useEffect,useRef,useState,type FormEvent} from 'react';
import {Check,Copy,ExternalLink,Trophy} from 'lucide-react';
import {API,api,websocket} from '@/lib/api';
import {useHeartOrigin} from '@/lib/use-heart-origin';
import {appUrl} from '@/lib/application';
import './facecast-scoreboard.css';

type ScoreMode='frags'|'level';
type Settings={enabled:boolean;mode:ScoreMode};
type Player={id:string;user:string;platform:string;rank:number;frags:number;level:number;hits_in_level:number;hits_for_next_level:number};
type Scoreboard=Settings&{players:Player[];total_players:number};

const gamePath='/api/facecast/game';
const boardPath=gamePath+'/leaderboard?limit=8';
const sourcePath=appUrl('live','/facecast-scoreboard/');
const operatorHeaders={'X-Mymio-Launchpad':'1'};

function useScoreboard(active:boolean){
  const [board,setBoard]=useState<Scoreboard|null>(null);
  const [error,setError]=useState('');
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    if(!active)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>|undefined;
    let deadline:ReturnType<typeof setTimeout>|undefined;
    let request:AbortController|undefined;
    let loading=false,pending=false,enabled=false;
    let socket:WebSocket|undefined;
    function schedule(){
      if(!controller.signal.aborted)timer=setTimeout(read,socket?.readyState===WebSocket.OPEN?30000:enabled?2500:7000);
    }
    async function read(){
      clearTimeout(timer);
      if(loading){pending=true;return;}
      loading=true;
      request=new AbortController();
      deadline=setTimeout(()=>request?.abort(),8000);
      try{
        const value=await api<Scoreboard>(boardPath,{cache:'no-store',signal:request.signal});
        if(controller.signal.aborted)return;
        enabled=value.enabled;
        setBoard(value);
        setError('');
      }catch(cause){
        if(!controller.signal.aborted){
          const status=cause&&typeof cause==='object'&&'status'in cause?cause.status:undefined;
          setError(status===404?'Restart Mymio from the tray to load the updated scoreboard.':request.signal.aborted?'The scoreboard took too long to load. Try again.':cause instanceof Error?cause.message:'Could not load the scoreboard.');
        }
      }finally{
        clearTimeout(deadline);
        request=undefined;
        loading=false;
        if(pending && !controller.signal.aborted){pending=false;void read();}
        else schedule();
      }
    }
    try{
      socket=new WebSocket(websocket('/ws/events?delivery=2'));
      socket.onclose=()=>void read();
      socket.onmessage=event=>{
        if(typeof event.data!=='string'||event.data.length>64_000)return;
        try{if(JSON.parse(event.data)?.type==='facecast_game_changed')void read();}catch{}
      };
    }catch{/* The read interval also follows updates if the event stream is unavailable. */}
    void read();
    return()=>{
      controller.abort();
      request?.abort();
      clearTimeout(timer);
      clearTimeout(deadline);
      if(socket){socket.onmessage=null;socket.onclose=null;socket.close();}
    };
  },[active,retry]);
  return {board,error,retry:()=>setRetry(value=>value+1),apply:(settings:Settings)=>setBoard(value=>value&&({...value,...settings}))};
}

function ScoreboardGraphic({board}:{board:Scoreboard}){
  const levels=board.mode==='level';
  return <section className="facecast-scoreboard-graphic" aria-label="Facecast leaderboard" data-score-mode={board.mode}>
    <header className="facecast-scoreboard-title"><Trophy size={19} aria-hidden="true"/><h2>Facecast leaderboard</h2><span>{levels?'Level':'Frags'}</span></header>
    {board.players.length>0?<ol className="facecast-scoreboard-list">
      {board.players.map(player=>{
        const percent=Math.min(100,Math.round(player.hits_in_level/Math.max(1,player.hits_for_next_level)*100));
        const progress=`${player.hits_in_level} / ${player.hits_for_next_level} hits`;
        return <li key={player.id}>
          <span className="facecast-scoreboard-rank" aria-label={`Rank ${player.rank}`}>{player.rank}</span>
          <span className="facecast-scoreboard-player"><span className="facecast-scoreboard-name"><strong dir="auto">{player.user}</strong>{board.players.some(other=>player.id!==other.id&&player.user===other.user)&&<small>{player.platform}</small>}</span>{levels&&<span className="facecast-scoreboard-progress" role="progressbar" aria-label={`${player.user}’s progress to the next level`} aria-valuenow={percent} aria-valuetext={progress}><span style={{width:percent+'%'}}/></span>}</span>
          <span className="facecast-scoreboard-score"><strong>{levels?`Lv. ${player.level}`:player.frags}</strong>{levels&&<small>{progress}</small>}</span>
        </li>;
      })}
    </ol>:<p className="facecast-scoreboard-empty">Waiting for the first hit.</p>}
  </section>;
}

export function FacecastScoreboardSource(){
  const {board}=useScoreboard(true);
  return <main className="facecast-scoreboard-source">{board?.enabled&&<ScoreboardGraphic board={board}/>}</main>;
}

function CopyAddress({label,url,copyLabel}:{label:string;url:string;copyLabel:string}){
  const input=useRef<HTMLInputElement>(null);
  const [confirmation,setConfirmation]=useState<{url:string;message:string}|null>(null);
  const message=confirmation?.url===url?confirmation.message:'';
  async function copy(){
    try{await navigator.clipboard.writeText(url);setConfirmation({url,message:'Copied.'});}
    catch{input.current?.focus();input.current?.select();setConfirmation({url,message:'Press Ctrl+C to copy the selected address.'});}
  }
  return <div className="facecast-scoreboard-address">
    <label>{label}<input ref={input} readOnly value={url} onFocus={event=>event.currentTarget.select()}/></label>
    <div className="facecast-scoreboard-actions">
      <button type="button" className="button" onClick={()=>void copy()}>{message==='Copied.'?<Check size={15}/>:<Copy size={15}/>} {copyLabel}</button>
      <a className="button" href={url} target="_blank" rel="noopener noreferrer" aria-label={'Open '+label}>Open <ExternalLink size={15} aria-hidden="true"/></a>
      {message&&<span role="status">{message}</span>}
    </div>
  </div>;
}

function BotScoreboardLink(){
  const [limit,setLimit]=useState('10');
  const [user,setUser]=useState('');
  const count=Number(limit);
  const validLimit=Number.isInteger(count)&&count>=1&&count<=100;
  const origin=useHeartOrigin();
  const url=new URL(gamePath+'/leaderboard',origin);
  if(validLimit)url.searchParams.set('limit',String(count));
  const username=user.trim();
  if(username)url.searchParams.set('user',username);

  return <details><summary>Read scores from a bot</summary><div className="facecast-scoreboard-details">
    <p>Use this read-only JSON link for the top scores. Enter a username for an exact match that ignores capitalization, or leave it blank for overall standings.</p>
    <label>Scores to include<input type="number" min={1} max={100} step={1} value={limit} onChange={event=>setLimit(event.currentTarget.value)}/></label>
    <label>Username (optional)<input value={user} maxLength={80} autoComplete="off" onChange={event=>setUser(event.currentTarget.value)}/></label>
    {validLimit?<CopyAddress label="Leaderboard API URL" url={url.href} copyLabel="Copy API URL"/>:<p role="status">Enter a whole number from 1 to 100 to get a link.</p>}
    <p>Add <code>&amp;platform=twitch</code> to filter by platform, or look up a saved player ID at <code>{gamePath}/players/&lt;player_id&gt;</code>.</p>
  </div></details>;
}

export function FacecastGameTools(){
  const [open,setOpen]=useState(false);
  const [draft,setDraft]=useState<Settings|null>(null);
  const [saving,setSaving]=useState(false);
  const [notice,setNotice]=useState<{text:string;error?:boolean}|null>(null);
  const [sourceUrl,setSourceUrl]=useState('');
  const panel=useRef<HTMLDetailsElement>(null);
  const {board,error,retry,apply}=useScoreboard(open);
  const settings=draft ?? board;
  const changed=Boolean(draft && board && (draft.enabled!==board.enabled || draft.mode!==board.mode));

  useEffect(()=>{
    setSourceUrl(new URL(sourcePath,process.env.NODE_ENV==='production'?location.origin:API).href);
    if(location.hash==='#facecast-scoreboard-tools'&&panel.current)panel.current.open=true;
  },[]);

  function change(patch:Partial<Settings>){
    if(settings)setDraft({enabled:settings.enabled,mode:settings.mode,...patch});
    setNotice(null);
  }

  async function save(event:FormEvent){
    event.preventDefault();
    if(!draft || !changed || saving)return;
    setSaving(true);
    setNotice(null);
    try{
      const saved=await api<Settings>(gamePath+'/settings',{method:'PUT',headers:operatorHeaders,body:JSON.stringify(draft)});
      apply(saved);
      setDraft(null);
      setNotice({text:'Scoreboard settings saved.'});
      retry();
    }catch(cause){setNotice({text:cause instanceof Error?cause.message:'Could not save the scoreboard.',error:true});}
    finally{setSaving(false);}
  }

  return <details ref={panel} id="facecast-scoreboard-tools" className="panel facecast-scoreboard-tools" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><Trophy size={17} aria-hidden="true"/> Facecast game and scoreboard</summary>
    {open&&<div className="facecast-scoreboard-controls">
      <p>Give viewers a point when their shot lands on the avatar. Enable viewer interactions and connect a donation provider or a Twitch reward to start.</p>
      {!settings&&!error&&<p role="status">Loading the scoreboard…</p>}
      {error&&<div role="alert" className="notice error-text">{error} <button type="button" className="button small" onClick={retry}>Retry</button></div>}
      {settings&&<form className="facecast-scoreboard-form" onSubmit={save}>
        <label className="check-label"><input type="checkbox" checked={settings.enabled} disabled={saving} onChange={event=>change({enabled:event.currentTarget.checked})}/> Enable the Facecast game</label>
        <label>Scoreboard type<select value={settings.mode} disabled={saving} onChange={event=>change({mode:event.currentTarget.value as ScoreMode})}><option value="frags">Frags</option><option value="level">Level</option></select></label>
        <p>{settings.mode==='frags'?'Each landed shot adds one frag.':'Level 2 requires 3 landed shots. The target grows 20% each level before rounding up.'}</p>
        <button type="submit" className="button primary" disabled={!changed||saving}>{saving?'Saving…':'Save scoreboard settings'}</button>
      </form>}
      {notice&&<p role={notice.error?'alert':'status'}>{notice.text}</p>}
      {board?.enabled?<ScoreboardGraphic board={board}/>:board&&<p>The OBS scoreboard appears when you enable the game.</p>}
      <details><summary>Add scoreboard to OBS</summary><div className="facecast-scoreboard-details">
        <p>Add a Browser Source, paste this URL, and set the size to <strong>480 × 520</strong>. The same URL follows your saved scoreboard type.</p>
        {sourceUrl&&<CopyAddress label="Scoreboard Browser Source URL" url={sourceUrl} copyLabel="Copy OBS URL"/>}
      </div></details>
      <BotScoreboardLink/>
    </div>}
  </details>;
}
