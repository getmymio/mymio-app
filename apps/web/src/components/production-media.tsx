'use client';

import {useEffect,useRef,useState} from 'react';
import {Clapperboard} from 'lucide-react';
import {api,mediaUrl} from '@/lib/api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {streamControlApi} from '@/lib/stream-control-api';
import {ChatDialog} from './chat-dialog';
import './obs-production.css';

const endpoint='/api/production/media-playlist';
const headers={'X-Mymio-Production-Tools':'1'};
type Kind='recording'|'export'|'vertical'|'image';
type Clip={id:string;kind:Kind;in_ms:number;out_ms:number|null;cue:'auto'|'manual';still_ms:number};
type Playlist={name:string;collection:string;scene:string;volume:number;passes:number;finish:'return'|'clear'|'hold';clips:Clip[]};
type Saved=Playlist&{id:string};
type Asset={id:string;kind:Kind;title:string;duration:number|null};
type Status={playlists:Saved[];active:{identifier:string;target:string;index:number;clips:number;title:string;phase:string;paused:boolean;elapsed:number;length:number;pass_number:number}|null;message:string};
type Scenes={collection:string|null;program:string|null;scenes:string[];connected:boolean};
const detail=(error:unknown)=>error instanceof Error?error.message:'The media cue action could not finish.';
const identity=(clip:Pick<Clip,'id'|'kind'>)=>`${clip.kind}/${clip.id}`;
const seconds=(ms:number)=>ms/1000;
const milliseconds=(value:string)=>Math.round(Number(value)*1000);

export function CuePlaylistPanel({online}:{online?:boolean}){
  const [open,setOpen]=useState(false);
  return <>
    <button type="button" className="button" disabled={online===false} onClick={()=>setOpen(true)}><Clapperboard size={16}/> Media playlists</button>
    {open&&<ChatDialog id="production-media" title="Media playlists" description="Cue clips and sponsor slides, then play them in a chosen OBS scene." onClose={()=>setOpen(false)}><PlaylistDesk/></ChatDialog>}
  </>;
}

function PlaylistDesk(){
  const [status,setStatus]=useState<Status|null>(null);
  const [scenes,setScenes]=useState<Scenes|null>(null);
  const [assets,setAssets]=useState<Asset[]>([]);
  const [selected,setSelected]=useState('');
  const [picked,setPicked]=useState('');
  const [draft,setDraft]=useState<Playlist|null>(null);
  const [preview,setPreview]=useState<number|null>(null);
  const [startAt,setStartAt]=useState(0);
  const [confirm,setConfirm]=useState<'play'|'remove'|null>(null);
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const mutation=useRef(false);
  const revision=useRef(0);
  const first=useRef(true);
  const current=status?.playlists.find(list=>list.id===selected);
  const active=status?.active;
  const nameFor=(clip:Clip)=>assets.find(item=>identity(item)===identity(clip))?.title??'Media file unavailable';

  useEffect(()=>{
    const controller=new AbortController();
    let pending=false;
    const stop=pollWhileVisible(()=>{
      if(pending||mutation.current)return;
      pending=true;
      const version=revision.current;
      void streamControlApi<Status>(endpoint,{signal:controller.signal,cache:'no-store'}).then(value=>{
        if(controller.signal.aborted||version!==revision.current)return;
        setStatus(value);
        if(first.current){setSelected(value.active?.identifier??value.playlists[0]?.id??'');first.current=false;}
      }).catch(err=>{if(!controller.signal.aborted&&version===revision.current)setError(detail(err));}).finally(()=>{pending=false;});
    },1200);
    void streamControlApi<Asset[]>(`${endpoint}/assets`,{signal:controller.signal}).then(value=>{if(!controller.signal.aborted)setAssets(value);}).catch(err=>{if(!controller.signal.aborted)setError(detail(err));});
    return()=>{controller.abort();stop();};
  },[]);

  useEffect(()=>{
    const controller=new AbortController();
    void streamControlApi<Scenes>('/api/obs-production',{signal:controller.signal,cache:'no-store'}).then(value=>{if(!controller.signal.aborted)setScenes(value);}).catch(err=>{if(!controller.signal.aborted)setError(detail(err));});
    return()=>controller.abort();
  },[]);

  async function run<T>(label:string, work:()=>Promise<T>, onResult:(value:T)=>void){
    if(mutation.current)return;
    mutation.current=true;revision.current++;
    setBusy(label);setError('');
    try{onResult(await work());}
    catch(err){setError(detail(err));}
    finally{mutation.current=false;setBusy('');}
  }
  const readScenes=()=>streamControlApi<Scenes>('/api/obs-production',{cache:'no-store'});
  const change=(value:Partial<Playlist>)=>setDraft(previous=>previous?{...previous,...value}:null);
  const clipChange=(index:number,value:Partial<Clip>)=>{
    if(draft)change({clips:draft.clips.map((clip,i)=>i===index?{...clip,...value}:clip)});
  };
  function openDraft(){
    setConfirm(null);setPreview(null);
    if(current){const {id,...config}=current;setDraft(config);}
    else setDraft({name:'',collection:scenes?.collection??'',scene:scenes?.program??'',volume:100,passes:1,finish:'return',clips:[]});
  }
  function choose(id:string){setSelected(id);setStartAt(0);setDraft(null);setPreview(null);setConfirm(null);}
  function addAsset(asset:Asset){
    setDraft(previous=>previous&&previous.clips.length<30?{...previous,clips:[...previous.clips,
      {id:asset.id,kind:asset.kind,in_ms:0,out_ms:null,cue:'auto',still_ms:5000}]}:previous);
    setPreview(null);setPicked('');
  }
  function upload(file:File){
    const body=new FormData();body.append('file',file);
    void run('Adding media…',()=>api<Asset>(`${endpoint}/assets`,{method:'POST',headers,body}),asset=>{setAssets(value=>[asset,...value]);addAsset(asset);});
  }
  function move(index:number,delta:number){
    if(!draft||index+delta<0||index+delta>=draft.clips.length)return;
    const clips=[...draft.clips];[clips[index],clips[index+delta]]=[clips[index+delta],clips[index]];
    change({clips});setPreview(null);
  }
  function save(){
    if(!draft)return;
    void run('Saving…',()=>streamControlApi<Status&{id:string}>(`${endpoint}/lists${current?`/${selected}`:''}`,{method:current?'PUT':'POST',headers,body:JSON.stringify(draft)}),value=>{setStatus(value);choose(value.id);});
  }
  function preparePlay(){
    void run('Checking OBS…',readScenes,value=>{
      setScenes(value);
      if(current&&value.connected&&value.program&&value.collection===current.collection&&value.scenes.includes(current.scene))setConfirm('play');
      else setError('Open the playlist’s scene collection in OBS before playing. Edit the playlist to select a different scene.');
    });
  }
  function play(){
    if(!scenes?.program)return;
    void run('Preparing playback…',()=>streamControlApi<Status>(`${endpoint}/play`,{method:'POST',headers,body:JSON.stringify({identifier:selected,expected_program:scenes.program,index:startAt})}),value=>{setStatus(value);setConfirm(null);});
  }
  function control(action:'pause'|'resume'|'next'|'stop'){
    void run('Sending to OBS…',()=>streamControlApi<Status>(`${endpoint}/control/${action}`,{method:'POST',headers}),setStatus);
  }
  const shown=(draft??current)?.clips[preview??-1];
  const pendingPhase=active?.phase==='Playing'||active?.phase==='Paused';
  return <div className="obs-production-content">
    {active&&<section className="obs-production-section" aria-label="Playlist on air">
      <p><strong>{active.phase}</strong> · {active.target} · Clip {active.index+1} of {active.clips}{active.pass_number>1?` · Pass ${active.pass_number}`:''}</p>
      <p>{active.title}</p>
      <progress aria-label="Current clip progress" value={Math.min(active.elapsed,active.length)} max={Math.max(1,active.length)}/>
      <div className="obs-production-bar">
        <button type="button" className="button" disabled={!!busy||!pendingPhase} onClick={()=>control(active.paused?'resume':'pause')}>{active.paused?'Resume':'Pause'}</button>
        <button type="button" className="button" disabled={!!busy||!pendingPhase&&!['Next clip ready','Last frame held'].includes(active.phase)} onClick={()=>control('next')}>{active.phase==='Last frame held'?'End playlist':'Next clip'}</button>
        <button type="button" className="button primary" disabled={!!busy||active.phase==='Stopping'} onClick={()=>control('stop')}>Stop playlist</button>
      </div>
    </section>}
    {!draft&&<div className="obs-production-bar">
      <label>Playlist<select value={selected} onChange={event=>choose(event.target.value)}><option value="">Choose a playlist</option>{status?.playlists.map(list=><option key={list.id} value={list.id}>{list.name}</option>)}</select></label>
      <button type="button" className="button" onClick={()=>{choose('');setDraft({name:'',collection:scenes?.collection??'',scene:scenes?.program??'',volume:100,passes:1,finish:'return',clips:[]});}}>New playlist</button>
      {current&&<button type="button" className="button" onClick={openDraft}>Edit playlist</button>}
    </div>}
    {!draft&&current&&<section className="obs-production-section">
      <p><strong>{current.name}</strong> · {current.scene} · {current.clips.length} {current.clips.length===1?'clip':'clips'}</p>
      <div className="obs-production-bar">
        <label>Start at<select value={startAt} onChange={event=>{setStartAt(Number(event.target.value));setConfirm(null);}}>{current.clips.map((clip,index)=><option value={index} key={index}>{index+1}. {nameFor(clip)}</option>)}</select></label>
        <button type="button" className="button" onClick={()=>setPreview(preview===startAt?null:startAt)}>Preview selected clip</button>
        <button type="button" className="button primary" disabled={!!active||!!busy} onClick={preparePlay}>Play in OBS</button>
        <button type="button" className="text-button" disabled={!!active||!!busy} onClick={()=>setConfirm('remove')}>Remove playlist</button>
      </div>
    </section>}
    {confirm&&<div className="obs-production-section">
      <p>{confirm==='play'?`Put the selected clip on program in ${current?.scene}? Viewers will see it if your OBS stream is on.`:'Remove this playlist? Your media files stay available.'}</p>
      <div className="obs-production-bar"><button type="button" className="button primary" disabled={!!busy} onClick={()=>{
        if(confirm==='play')play();else void run('Removing…',()=>streamControlApi<Status>(`${endpoint}/lists/${selected}`,{method:'DELETE',headers}),value=>{setStatus(value);choose('');});
      }}>{confirm==='play'?'Confirm playback':'Remove'}</button><button type="button" className="button" onClick={()=>setConfirm(null)}>Cancel</button></div>
    </div>}
    {draft&&<form className="obs-production-section" onSubmit={event=>{event.preventDefault();save();}}>
      <div className="obs-production-bar">
        <label>Playlist name<input value={draft.name} onChange={event=>change({name:event.target.value})} maxLength={100} required/></label>
        <label>OBS scene<select required value={draft.scene} onChange={event=>change({scene:event.target.value,collection:scenes?.collection??''})}><option value="">Choose a scene</option>{draft.scene&&!scenes?.scenes.includes(draft.scene)&&<option>{draft.scene}</option>}{scenes?.scenes.map(scene=><option key={scene}>{scene}</option>)}</select></label>
        <button type="button" className="button small" disabled={!!busy} onClick={()=>void run('Checking OBS…',readScenes,setScenes)}>Refresh OBS scenes</button>
      </div>
      <div className="obs-production-bar">
        <label>Reuse saved media<select value={picked} onChange={event=>setPicked(event.target.value)}><option value="">Choose a clip or image</option>{assets.map(asset=><option key={identity(asset)} value={identity(asset)}>{asset.title}</option>)}</select></label>
        <button type="button" className="button" disabled={!picked||!!busy||draft.clips.length>=30} onClick={()=>{const asset=assets.find(item=>identity(item)===picked);if(asset)addAsset(asset);}}>Add to playlist</button>
        <label>Upload a clip or image<input type="file" accept=".mp4,.m4v,.mov,.mkv,.webm,.png,.jpg,.jpeg,.webp" disabled={!!busy||draft.clips.length>=30} onChange={event=>{const file=event.currentTarget.files?.[0];if(file)upload(file);event.currentTarget.value='';}}/></label>
      </div>
      <ol>{draft.clips.map((clip,index)=><li key={`${identity(clip)}-${index}`}>
        <details open={preview===index||undefined} className="obs-production-section">
          <summary>{nameFor(clip)} · {clip.kind==='image'?`${seconds(clip.still_ms)} seconds`:`From ${seconds(clip.in_ms)} s`}</summary>
          <div className="obs-production-bar">
            {clip.kind==='image'?<label>Show for (seconds)<input type="number" min="0.5" max="120" step="0.1" value={seconds(clip.still_ms)} onChange={event=>clipChange(index,{still_ms:milliseconds(event.target.value)})}/></label>:<>
              <label>In (seconds)<input type="number" min="0" step="0.001" value={seconds(clip.in_ms)} onChange={event=>clipChange(index,{in_ms:milliseconds(event.target.value)})}/></label>
              <label>Out (seconds)<input type="number" min="0.3" step="0.001" placeholder="End of clip" value={clip.out_ms===null?'':seconds(clip.out_ms)} onChange={event=>clipChange(index,{out_ms:event.target.value===''?null:milliseconds(event.target.value)})}/></label>
            </>}
            {index>0&&<label>Start this clip<select value={clip.cue} onChange={event=>clipChange(index,{cue:event.target.value as Clip['cue']})}><option value="auto">Automatically</option><option value="manual">When I click Next clip</option></select></label>}
            <button type="button" className="button small" onClick={()=>setPreview(preview===index?null:index)}>Preview</button>
            <button type="button" className="button small" aria-label={`Move clip ${index+1} up`} disabled={index===0} onClick={()=>move(index,-1)}>Move up</button>
            <button type="button" className="button small" aria-label={`Move clip ${index+1} down`} disabled={index===draft.clips.length-1} onClick={()=>move(index,1)}>Move down</button>
            <button type="button" className="text-button" onClick={()=>{change({clips:draft.clips.filter((_,i)=>i!==index)});setPreview(null);}}>Remove clip</button>
          </div>
        </details>
      </li>)}</ol>
      <details className="obs-production-section"><summary>Playback options</summary><div className="obs-production-bar">
        <label>Volume (%)<input type="number" min="0" max="100" value={draft.volume} onChange={event=>change({volume:Number(event.target.value)})}/></label>
        <label>Times to play<input type="number" min="1" max="20" value={draft.passes} onChange={event=>change({passes:Number(event.target.value)})}/></label>
        <label>When finished<select value={draft.finish} onChange={event=>change({finish:event.target.value as Playlist['finish']})}><option value="return">Return to previous scene</option><option value="clear">Clear media from playback scene</option><option value="hold">Hold the last frame until I end the playlist</option></select></label>
      </div></details>
      <div className="obs-production-bar"><button className="button primary" disabled={!!busy||!draft.clips.length||!draft.collection} type="submit">Save playlist</button><button type="button" className="button" onClick={()=>{setDraft(null);setPreview(null);}}>Cancel edit</button></div>
    </form>}
    {shown&&<div className="obs-production-section"><p><strong>Private preview</strong> · {nameFor(shown)}</p>
      {shown.kind==='image'?
        /* eslint-disable-next-line @next/next/no-img-element */
        <img src={mediaUrl(`${endpoint}/preview/${identity(shown)}`)} alt={nameFor(shown)} width={480}/>:
        <video key={`${identity(shown)}-${shown.in_ms}-${shown.out_ms}`} controls preload="metadata" width={480} src={`${mediaUrl(`${endpoint}/preview/${identity(shown)}`)}#t=${seconds(shown.in_ms)}${shown.out_ms!==null?`,${seconds(shown.out_ms)}`:''}`} onError={()=>setError('This file cannot be previewed in the browser. Try exporting as MP4. OBS may support more formats.')}/>}
    </div>}
    {busy&&<p role="status">{busy}</p>}
    {status?.message&&!active&&<p role="status">{status.message}</p>}
    {error&&<p role="alert" className="cue-error">{error}</p>}
  </div>;
}
