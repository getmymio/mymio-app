'use client';
import {useEffect,useRef,useState} from 'react';
import {Music2,Play,Square,Upload,Volume2} from 'lucide-react';
import {api,mediaUrl,type AlertSound,type Appearance,type OverlaySoundtrack} from '@/lib/api';
import {prepareOverlayAudio} from '@/lib/overlay-audio-import';
import {stockSounds,createStockSound} from '@/lib/overlay-stock-audio';
import {useStreamer} from '@/lib/streamer-context';
import './overlay-audio-editor.css';

type Props={appearance:Appearance;onChange:(patch:Partial<Appearance>)=>void;onDone:()=>void};
type Channel='intro'|'background';
const endpoints={intro:'/api/live/sounds',background:'/api/live/background-sounds'};

export function OverlayAudioEditor({appearance,onChange,onDone}:Props){
  const {settings}=useStreamer();
  const [audition,setAudition]=useState<Channel|null>(null);
  const [pending,setPending]=useState({intro:false,background:false});
  const audio=useRef<HTMLAudioElement|null>(null);
  const latest=useRef({appearance,onChange});latest.current={appearance,onChange};
  function update(changes:Partial<OverlaySoundtrack>){
    const soundtrack={...latest.current.appearance.soundtrack,...changes};
    latest.current.appearance={...latest.current.appearance,soundtrack};
    latest.current.onChange({soundtrack});
  }
  function stop(){
    const player=audio.current;
    if(player){player.onended=null;player.onerror=null;player.pause();player.removeAttribute('src');player.load();}
    audio.current=null;setAudition(null);
  }
  useEffect(()=>()=>{const player=audio.current;if(player){player.onended=null;player.onerror=null;player.pause();player.removeAttribute('src');player.load();}},[]);
  function preview(channel:Channel,sound:AlertSound,volume:number,fail:(message:string)=>void){
    stop();if(audition===channel)return;
    const player=new Audio(mediaUrl(sound.audio_url));audio.current=player;player.volume=volume;
    const failed=()=>{if(audio.current===player){stop();fail('The preview could not play. Check the sound file and try again.');}};
    player.onended=()=>{if(audio.current===player)stop();};player.onerror=failed;
    setAudition(channel);void player.play().catch(failed);
  }
  return <div className="overlay-audio-editor">{(['intro','background'] as const).map(channel=>
    <SoundChannel key={channel} channel={channel} mix={appearance.soundtrack??{}} inherited={settings.alert_sound_id}
      update={update} active={audition===channel} onPreview={preview} onChangeSource={stop}
      onBusy={value=>setPending(current=>({...current,[channel]:value}))}
      onVolume={level=>{if(audition===channel&&audio.current)audio.current.volume=level;}}/>)}
    <div className="overlay-tools-done"><button type="button" className="button primary" disabled={pending.intro||pending.background} onClick={onDone}>Done</button></div>
  </div>;
}

function SoundChannel({channel,mix,inherited,update,active,onPreview,onChangeSource,onVolume,onBusy}:{
  channel:Channel;mix:OverlaySoundtrack;inherited?:string|null;update:(patch:Partial<OverlaySoundtrack>)=>void;active:boolean;
  onPreview:(channel:Channel,sound:AlertSound,level:number,fail:(message:string)=>void)=>void;onChangeSource:()=>void;onVolume:(level:number)=>void;onBusy:(value:boolean)=>void;
}){
  const intro=channel==='intro',title=intro?'Intro sound':'Background track',endpoint=endpoints[channel];
  const [sounds,setSounds]=useState<AlertSound[]>([]),[attempt,setAttempt]=useState(0),[busy,setBusy]=useState(false);
  const [loading,setLoading]=useState(true),[loadError,setLoadError]=useState(''),[issue,setIssue]=useState(''),[message,setMessage]=useState('');
  const [confirm,setConfirm]=useState(false);
  const fileInput=useRef<HTMLInputElement>(null),mounted=useRef(false),uploadController=useRef<AbortController|null>(null);
  const select=intro?(mix.intro_mode==='off'?'':mix.intro_mode==='custom'?mix.intro_id??'':'inherit'):mix.background_id??'';
  const selected=sounds.find(s=>s.id===(select==='inherit'?inherited:select));
  const level=intro?mix.intro_volume??selected?.volume??1:mix.background_volume??.18;
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;uploadController.current?.abort();};},[]);
  useEffect(()=>{
    const ctrl=new AbortController();setLoading(true);setLoadError('');
    api<AlertSound[]>(endpoint,{signal:ctrl.signal}).then(rows=>{if(!ctrl.signal.aborted)setSounds(rows);})
      .catch(e=>{if(!ctrl.signal.aborted)setLoadError(!intro&&e?.status===404
        ?'This version of the running Mymio service does not have background tracks. When your stream is finished, choose Quit MyMio Core from the tray, reopen Yap!, then retry.'
        :e instanceof Error?e.message:'The audio library could not be read.');})
      .finally(()=>{if(!ctrl.signal.aborted)setLoading(false);});
    return ()=>ctrl.abort();
  },[endpoint,attempt,intro]);
  function choose(id:string){
    onChangeSource();setIssue('');setMessage('');setConfirm(false);
    if(intro)update({intro_mode:id==='inherit'?'inherit':id?'custom':'off',intro_id:id&&id!=='inherit'?id:null});
    else update({background_id:id||null});
  }
  async function upload(file:File,prepared=false){
    if(busy)return;
    const ctrl=new AbortController();uploadController.current=ctrl;
    setBusy(true);onBusy(true);setIssue('');setMessage('Importing '+file.name+'…');
    try{
      const wav=prepared?file:await prepareOverlayAudio(file,channel,ctrl.signal);if(ctrl.signal.aborted)return;
      const form=new FormData();form.append('file',wav,file.name.replace(/\.[^.]+$/,'')+'.wav');
      const created=await api<AlertSound>(endpoint,{method:'POST',body:form,signal:ctrl.signal});if(ctrl.signal.aborted)return;
      setSounds(previous=>previous.some(sound=>sound.id===created.id)?previous:[...previous,created]);choose(created.id);setMessage('Added to this design.');
    }catch(e){if(!ctrl.signal.aborted){setMessage('');setIssue(e instanceof Error?e.message:'The audio file could not be imported.');}}
    finally{if(mounted.current){onBusy(false);setBusy(false);if(fileInput.current)fileInput.current.value='';}}
  }
  async function remove(){
    if(!selected||busy)return;
    setBusy(true);onBusy(true);setIssue('');setMessage('');
    try{
      await api(endpoint+'/'+encodeURIComponent(selected.id),{method:'DELETE'});if(!mounted.current)return;
      setSounds(rows=>rows.filter(row=>row.id!==selected.id));choose('');setMessage('Removed from your local library.');
    }catch(e){if(mounted.current)setIssue(e instanceof Error?e.message:'The sound could not be removed.');}
    finally{if(mounted.current){onBusy(false);setBusy(false);setConfirm(false);}}
  }
  return <fieldset><legend>{intro?<Volume2 size={17}/>:<Music2 size={17}/>} {title}</legend>
    <p>{intro?'Plays once before donation speech. A specific sound or silence in an amount rule takes priority.':'Plays under the alert and stops when the overlay leaves the screen.'}</p>
    <div className="overlay-audio-files"><label>{title} file<select value={select} disabled={busy||loading||Boolean(loadError)} onChange={e=>{
      const stock=stockSounds.find(cue=>cue.channel===channel&&e.target.value==='stock/'+cue.id);
      if(stock){void upload(createStockSound(stock),true);return;}
      choose(e.target.value);
    }}>
      {intro&&<option value="inherit">Use the default donation sound</option>}<option value="">None</option>
      <optgroup label="Built-in sounds">{stockSounds.filter(cue=>cue.channel===channel).map(cue=><option key={cue.id} value={'stock/'+cue.id}>{cue.name} · {cue.seconds} s</option>)}</optgroup>
      {select&&select!=='inherit'&&!selected&&<option value={select}>Unavailable file</option>}
      {sounds.map(s=><option key={s.id} value={s.id}>{s.name} · {s.duration.toFixed(1)} s</option>)}</select></label>
      <button type="button" className="button" disabled={busy||loading||Boolean(loadError)||sounds.length>=20} onClick={()=>fileInput.current?.click()}><Upload size={15}/>{busy?'Working…':`Upload ${intro?'intro':'background'}`}</button>
      <input ref={fileInput} hidden type="file" accept=".wav,.mp3,.m4a,.ogg,audio/wav,audio/mpeg,audio/mp4,audio/ogg" aria-label={`Upload ${title.toLowerCase()} file`} onChange={e=>{if(e.target.files?.[0])void upload(e.target.files[0]);}}/>
    </div>
    <small>WAV, MP3, M4A or Ogg · {intro?'10 seconds':'2 minutes'} maximum</small>
    {loadError&&<div role="alert">{loadError} <button className="text-button" type="button" onClick={()=>setAttempt(n=>n+1)}>Retry</button></div>}
    {(selected||intro&&select==='inherit')&&<label className="overlay-channel-gain">{title} volume <output>{Math.round(level*100)}%</output>
      <input aria-label={`${title} volume`} type="range" min="0" max="100" step="1" value={Math.round(level*100)} onChange={e=>{const v=Number(e.target.value)/100;update(intro?{intro_volume:v}:{background_volume:v});onVolume(v);}}/></label>}
    {selected&&!intro&&<><label><input type="checkbox" checked={mix.loop_background!==false} onChange={e=>update({loop_background:e.target.checked})}/> Loop until the alert ends</label>
      <label><input type="checkbox" checked={mix.duck_background!==false} onChange={e=>update({duck_background:e.target.checked})}/> Lower background volume while the voice speaks</label></>}
    {selected&&<div className="overlay-audio-actions"><button type="button" className="button small" disabled={!level&&!active} onClick={()=>onPreview(channel,selected,level,setIssue)}>{active?<Square size={14}/>:<Play size={14}/>} {active?'Stop audition':`Audition ${title.toLowerCase()}`}</button>
      {!intro&&<button type="button" className="text-button" disabled={busy} onClick={()=>setConfirm(true)}>Remove track from library</button>}</div>}
    {confirm&&<div>Remove this file from the background library? <button type="button" className="button small" disabled={busy} onClick={()=>void remove()}>Remove file</button> <button type="button" className="text-button" onClick={()=>setConfirm(false)}>Keep file</button></div>}
    {sounds.length>=20&&<small>Library full. Remove an unused {intro?'sound in Voice rules':'track'} to upload another.</small>}
    {issue&&<p role="alert">{issue}</p>}{message&&<p role="status">{message}</p>}
  </fieldset>;
}
