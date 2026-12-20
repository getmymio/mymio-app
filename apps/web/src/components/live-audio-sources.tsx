'use client';

import {useEffect,useRef,useState} from 'react';
import {AudioLines,ChevronsDown,ChevronsUp,Headphones,Music2,Pause,Play,Plus,RefreshCw,SkipForward,Square} from 'lucide-react';
import {api,mediaUrl} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {streamControlApi} from '@/lib/stream-control-api';
import {videoTime} from '@/lib/studio-video';
import {ChatDialog} from './chat-dialog';
import {Visualizer} from './visualizer';
import {onAirHeaders,onAirIssue,onAirPath,useOnAir,WidgetSource,WidgetStyleFields,
  type MusicDeck,type OnAirSnapshot,type Role,type Track,type WidgetDesign} from './on-air-widgets';
import './producer-tools.css';
import './on-air-tools.css';

const roles:Record<Role,string>={mic:'Microphone',music:'Music',game:'Game',alerts:'Alerts'};
type Signals=Partial<Record<Role,number>>;
type Mixer={connected:boolean;inputs:string[]};
type Control='pause'|'resume'|'stop'|'next'|'play';

export function LiveAudioSources(){
  useProducerAnchor('live-audio-sources');
  const [open,setOpen]=useState(false);
  const [settings,setSettings]=useState(false);
  const [signals,setSignals]=useState<Signals>({});
  const [listen,setListen]=useState(false);
  const [previewStatus,setPreviewStatus]=useState('');
  const state=useOnAir(open);
  const widget=state.snapshot?.widgets.levels;
  useEffect(()=>{
    if(!open||!listen)return;
    const lifetime=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function read(){
      if(!document.hidden){
        try{
          const value=await streamControlApi<Signals>(onAirPath+'/level-preview',{signal:lifetime.signal});
          if(!lifetime.signal.aborted){setSignals(value);setPreviewStatus('');}
        }catch(problem){if(!lifetime.signal.aborted)setPreviewStatus(onAirIssue(problem));}
      }
      if(!lifetime.signal.aborted)timer=setTimeout(()=>void read(),260);
    }
    void read();
    return()=>{lifetime.abort();clearTimeout(timer);};
  },[open,listen]);
  function musicChanged(music:MusicDeck){
    state.setSnapshot(current=>current&&({...current,music}));
  }
  async function addWidget(){
    const result=await state.command<{scene:string}>(onAirPath+'/widgets/levels/obs','POST');
    if(result)state.setNotice('Audio levels added to '+result.scene+'.');
  }
  return <details id="live-audio-sources" className="panel producer-tool" onToggle={event=>{
    const visible=event.currentTarget.open;setOpen(visible);if(!visible)setListen(false);
  }}>
    <summary><AudioLines size={17}/>Live audio &amp; music</summary>
    {open&&<div className="producer-tool-content on-air-panel">
      {state.error&&<p role="alert" className="notice">{state.error}</p>}
      {state.notice&&<p role="status">{state.notice}</p>}
      {!widget&&!state.error&&<p role="status">Opening audio tools…</p>}
      {widget&&state.snapshot&&<>
        <section className="on-air-block" aria-label="OBS audio meter">
          <div className="on-air-widget-summary"><div><h3>OBS audio meter</h3>
            <p>Show microphone, music, game or alert levels from your OBS mixer.</p></div>
            <span className="on-air-badge" data-active={widget.visible}>{widget.visible?'On output':'Hidden'}</span></div>
          <div className="producer-controls">
            <button type="button" className="button primary" onClick={()=>setSettings(true)}>Choose audio inputs</button>
            <button type="button" className="button small" disabled={!!state.busy||!Object.values(widget.design.sources).some(Boolean)}
              onClick={()=>void state.command<OnAirSnapshot>(onAirPath+'/widgets/levels/display','POST',
                {visible:!widget.visible},widget.visible?'Audio meter hidden.':'Audio meter enabled on its Browser Source.')}>
              {widget.visible?'Hide meter':'Show meter'}</button>
            <button type="button" className="button small" disabled={!state.snapshot.music.connected||!Object.values(widget.design.sources).some(Boolean)}
              onClick={()=>{setSignals({});setListen(value=>!value);}}>{listen?'Stop preview':'Preview levels'}</button>
          </div>
          {listen&&<div className="on-air-meters" aria-label="Live OBS levels">
            {previewStatus&&<p role="alert">{previewStatus}</p>}
            {Object.keys(signals).length===0&&!previewStatus&&<p role="status">Waiting for mapped OBS inputs.</p>}
            {Object.entries(signals).map(([role,db])=><div key={role}><span>{roles[role as Role]}</span>
              <meter aria-label={roles[role as Role]} min={-65} max={6} value={db}/><strong>{db.toFixed(1)} dB</strong></div>)}
          </div>}
          <WidgetSource widget={widget} disabled={!state.snapshot.music.connected||!!state.busy} onAdd={()=>void addWidget()} onNotice={state.setNotice}/>
        </section>
        <MusicQueue deck={state.snapshot.music} accept={musicChanged} command={state.command} busy={state.busy}
          setError={state.setError} setNotice={state.setNotice}/>
        {settings&&<AudioSourceEditor initial={widget.design} busy={!!state.busy} error={state.error} close={()=>setSettings(false)}
          save={async value=>{
            const saved=await state.command<OnAirSnapshot>(onAirPath+'/widgets/levels','PUT',value,
              widget.visible?'Audio meter saved. Hide and show it to update the output.':'Audio meter saved.');
            if(saved)setSettings(false);
          }}/>}
      </>}
    </div>}
  </details>;
}

function AudioSourceEditor({initial,busy,error,close,save}:{initial:WidgetDesign;busy:boolean;error:string;close:()=>void;
  save:(value:WidgetDesign)=>Promise<void>}){
  const [draft,setDraft]=useState(initial);
  const [sources,setSources]=useState<Mixer|null>(null);
  const [errorLocal,setErrorLocal]=useState('');
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    const ctl=new AbortController();
    setErrorLocal('');
    void streamControlApi<Mixer>(onAirPath+'/inputs',{signal:ctl.signal}).then(value=>{
      if(!ctl.signal.aborted)setSources(value);
    }).catch(failure=>{if(!ctl.signal.aborted)setErrorLocal(onAirIssue(failure));});
    return()=>ctl.abort();
  },[refresh]);
  const change=(patch:Partial<WidgetDesign>)=>setDraft(value=>({...value,...patch}));
  return <ChatDialog id="on-air-audio-meter" title="Choose audio inputs" onClose={close}>
    <form className="on-air-form" onSubmit={event=>{event.preventDefault();void save(draft);}}>
      {!sources&&!errorLocal&&<p role="status">Reading inputs from OBS…</p>}
      {sources&&!sources.connected&&<p>Connect OBS in Streamer, then refresh the input list.</p>}
      {sources?.connected&&!sources.inputs.length&&<p>OBS has no audio inputs to map. Add a source in OBS and refresh this list.</p>}
      <div className="producer-controls"><button type="button" className="button small" onClick={()=>setRefresh(value=>value+1)}>
        <RefreshCw size={15}/>Refresh inputs</button></div>
      <div className="on-air-fields">{Object.entries(roles).map(([raw,label])=>{
        const role=raw as Role,selected=draft.sources[role]??'';
        return <label key={role}>{label}<select aria-label={label} value={selected}
          onChange={event=>change({sources:{...draft.sources,[role]:event.target.value}})}>
          <option value="">Hide this input</option>
          {selected&&!sources?.inputs.includes(selected)&&<option value={selected}>{selected} · unavailable</option>}
          {sources?.inputs.map(item=><option key={item} value={item}>{item}</option>)}
        </select></label>;
      })}</div>
      <label>Meter display<select aria-label="Meter display" value={draft.meter_style}
        onChange={event=>change({meter_style:event.target.value as WidgetDesign['meter_style']})}>
        <option value="bars">Level bars</option><option value="history">Recent level trace</option>
      </select></label>
      <small>OBS sends measured levels for each input. Donation overlays and local track previews can show frequency bars from audio samples.</small>
      <WidgetStyleFields design={draft} change={change}/>
      {(error||errorLocal)&&<p role="alert" className="notice">{error||errorLocal}</p>}
      <div className="producer-controls"><button className="button primary" disabled={busy}>Save meter</button>
        <button type="button" className="button small" onClick={close}>Done</button></div>
    </form>
  </ChatDialog>;
}

type Command=ReturnType<typeof useOnAir>['command'];
function MusicQueue({deck,accept,command,busy,setError,setNotice}:{deck:MusicDeck;accept:(value:MusicDeck)=>void;
  command:Command;busy:string;setError:(text:string)=>void;setNotice:(text:string)=>void}){
  const file=useRef<HTMLInputElement>(null);
  const [uploading,setUploading]=useState(false);
  const [options,setOptions]=useState(false);
  const [preview,setPreview]=useState<Track|null>(null);
  const [db,setDb]=useState(12);
  const current=deck.tracks.find(item=>item.id===deck.active);
  async function operation(path:string,method:string,body?:object,message?:string){
    const result=await command<MusicDeck>(onAirPath+'/music'+path,method,body,message);
    if(result)accept(result);
  }
  function control(action:Control,track?:string){
    return operation('/control','POST',{action,...(track?{track}:{})});
  }
  async function add(files:FileList|null){
    if(!files?.length||uploading)return;
    setUploading(true);setError('');setNotice('');
    let added=0;
    try{
      for(const selected of Array.from(files).slice(0,40)){
        const form=new FormData();form.append('file',selected);
        const result=await api<MusicDeck>(onAirPath+'/music/tracks',{method:'POST',headers:onAirHeaders,
          body:form,signal:AbortSignal.timeout(35000)});
        accept(result);added++;
      }
    }catch(error){setError(onAirIssue(error));}
    finally{
      if(added)setNotice(`${added} ${added===1?'track':'tracks'} added to the music queue.`);
      if(file.current)file.current.value='';
      setUploading(false);
    }
  }
  return <details className="on-air-block">
    <summary><Music2 size={16}/>Music queue{current&&<strong> · {current.title}</strong>}</summary>
    <div className="on-air-form">
      <p>Play local tracks through one OBS Media Source. Add it as an existing source in each scene that needs music.</p>
      <div className="producer-controls">
        <input ref={file} type="file" multiple hidden accept=".wav,.mp3,.m4a,.flac,.ogg" onChange={event=>void add(event.target.files)}/>
        <button type="button" className="button small" disabled={uploading} onClick={()=>file.current?.click()}>
          <Plus size={15}/>{uploading?'Checking tracks…':'Add local audio'}</button>
        <button type="button" className="button small" disabled={!!busy||!deck.connected||!deck.tracks.length}
          onClick={()=>void operation('/obs','POST',undefined,`Music source ready in ${deck.scene??'OBS'}.`)}>Add music to current OBS scene</button>
        <button type="button" className="button small" aria-expanded={options} onClick={()=>setOptions(value=>!value)}>Playback options</button>
      </div>
      {!deck.connected&&<p>Connect OBS to play the queue. You can still add and preview tracks here.</p>}
      {deck.error&&<p role="alert" className="notice">{deck.error}</p>}
      {current&&<div className="on-air-widget-summary"><div><h4>{current.title}</h4><p>{deck.phase==='paused'?'Paused in OBS':'Playing through OBS'}</p></div>
        <div className="producer-controls">
          <button type="button" className="button small" disabled={!!busy} onClick={()=>void control(deck.phase==='paused'?'resume':'pause')}>
            {deck.phase==='paused'?<Play size={15}/>:<Pause size={15}/>} {deck.phase==='paused'?'Resume':'Pause'}</button>
          <button type="button" className="button small" disabled={!!busy} onClick={()=>void control('stop')}><Square size={15}/>Stop</button>
          <button type="button" className="button small" disabled={!!busy||deck.tracks.at(-1)?.id===deck.active}
            onClick={()=>void control('next')}><SkipForward size={15}/>Next</button>
        </div>
      </div>}
      {options&&<div className="on-air-form on-air-option-group">
        <label className="on-air-check"><input type="checkbox" checked={deck.auto_next} disabled={!!busy}
          onChange={event=>void operation('','PUT',{auto_next:event.target.checked},'Queue behavior saved.')}/>Play the next track when one finishes</label>
        <label>Lower music during spoken alerts <output>{db} dB</output><input type="range" min={2} max={30} value={db}
          onChange={event=>setDb(Number(event.target.value))}/></label>
        <div className="producer-controls">
          <button type="button" className="button small" disabled={!deck.connected||!!busy}
            onClick={()=>void operation('/ducking','PUT',{db},'Alert ducking enabled for this music source.')}>Enable ducking</button>
          <button type="button" className="button small" disabled={!deck.connected||!!busy}
            onClick={()=>void operation('/ducking','PUT',{db:null},'Music ducking disabled for this source.')}>Disable ducking</button>
          <a className="text-button" href="/live/streamer/#on-air-widgets">Set up Now playing</a>
        </div>
      </div>}
      {!deck.tracks.length&&<p>Your queue is empty. Add up to 40 local tracks.</p>}
      {deck.tracks.length>0&&<ol className="on-air-track-list" aria-label="Music queue">
        {deck.tracks.map((track,index)=><li key={track.id}>
          <div><strong>{track.title}</strong><small>{videoTime(track.seconds)}{track.id===deck.active?' · On the deck':''}</small></div>
          <button type="button" className="button small" aria-label={`Play ${track.title} in OBS`} disabled={!!busy||!deck.connected}
            onClick={()=>void control('play',track.id)}><Play size={15}/>Play</button>
          <button type="button" className="button small" aria-label={`Preview ${track.title}`} onClick={()=>setPreview(track)}><Headphones size={15}/>Preview</button>
          <details><summary>Track options</summary><div className="producer-controls">
            <button type="button" className="button small" disabled={!!busy||index===0} aria-label={`Move ${track.title} earlier`}
              onClick={()=>void operation('/tracks/'+track.id,'PATCH',{direction:'earlier'})}><ChevronsUp size={15}/>Earlier</button>
            <button type="button" className="button small" disabled={!!busy||index===deck.tracks.length-1} aria-label={`Move ${track.title} later`}
              onClick={()=>void operation('/tracks/'+track.id,'PATCH',{direction:'later'})}><ChevronsDown size={15}/>Later</button>
            <button type="button" className="button small" disabled={!!busy||track.id===deck.active}
              onClick={()=>void operation('/tracks/'+track.id,'DELETE',undefined,'Track removed from this queue.')}>Remove track</button>
          </div></details>
        </li>)}
      </ol>}
      {preview&&<TrackPreview key={preview.id} value={preview} close={()=>setPreview(null)}/>}
    </div>
  </details>;
}

function TrackPreview({value,close}:{value:Track;close:()=>void}){
  const player=useRef<HTMLAudioElement>(null);
  const context=useRef<AudioContext|null>(null);
  const gain=useRef<GainNode|null>(null);
  const [analyser,setAnalyser]=useState<AnalyserNode|null>(null);
  const [playing,setPlaying]=useState(false);
  const [sound,setSound]=useState(false);
  const [error,setError]=useState('');
  const [mode,setMode]=useState('bars');
  useEffect(()=>()=>{if(context.current)void context.current.close();},[]);
  async function play(){
    const audio=player.current;
    if(!audio)return;
    if(audio.paused){
      try{
        if(!context.current){
          const graph=new AudioContext();
          context.current=graph;
          const meter=graph.createAnalyser();
          meter.fftSize=2048;
          graph.createMediaElementSource(audio).connect(meter);
          gain.current=graph.createGain();
          gain.current.gain.value=sound?1:0;
          meter.connect(gain.current).connect(graph.destination);
          setAnalyser(meter);
        }
        await context.current.resume();
        await audio.play();
        setError('');
      }catch(failure){setError(onAirIssue(failure));}
    }else audio.pause();
  }
  return <ChatDialog id="on-air-track-preview" title={value.title} description="Preview the frequency display for this file. Sound starts muted." onClose={close}>
    <div className="on-air-form">
      <audio ref={player} crossOrigin="anonymous" preload="metadata" src={mediaUrl(onAirPath+`/music/tracks/${value.id}/preview`)}
        onPlay={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onEnded={()=>setPlaying(false)}
        onError={()=>setError('The browser could not play this audio format. OBS may still be able to play it.')}/>
      <div className="on-air-spectrum">
        <Visualizer analyser={analyser} idle={!playing} mode={mode}/></div>
      <div className="producer-controls"><button className="button primary" type="button" onClick={()=>void play()}>{playing?'Pause preview':'Play preview'}</button>
        <label>Frequency display<select aria-label="Frequency display" value={mode} onChange={event=>setMode(event.target.value)}>
          <option value="bars">Bars</option><option value="waveform">Spectrum trace</option></select></label></div>
      <label className="on-air-check"><input type="checkbox" checked={sound} onChange={event=>{
        const audible=event.target.checked;
        setSound(audible);
        if(gain.current)gain.current.gain.value=audible?1:0;
      }}/>Play preview sound</label>
      {sound&&<small>OBS can hear this browser if it captures desktop audio.</small>}
      {error&&<p role="alert" className="notice">{error}</p>}
    </div>
  </ChatDialog>;
}
