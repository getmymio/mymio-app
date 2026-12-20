'use client';

import {useEffect,useRef,useState,type RefObject} from 'react';
import {ArrowUpRight,Camera as CameraIcon,Copy,Play} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {ChatDialog} from './chat-dialog';
import './phone-camera-panel.css';

type Presentation={framing:'auto'|'landscape'|'portrait';rotation:-90|0|90|180;fallback:'blank'|'card'};
type Pair=Presentation&{facing:'rear'|'front';microphone:boolean};
type Camera=Pair&{id:string;paired:boolean;active:boolean;ready:boolean;on_air:boolean;lost:boolean;expires:number;
  offset:number|null;obs_scene:string|null};
type Snapshot={camera:Camera|null;obs_commit:boolean;output_path:string;output_url:string;connection:{port:number;public_address:string|null;
  tunnel:'off'|'starting'|'ready'|'error';cloudflared:boolean;cloudflared_installable:boolean;message:string|null};invite_url?:string};

const setup:Pair={facing:'rear',microphone:false,framing:'auto',rotation:0,fallback:'blank'};
const base='/api/phone-camera';

function request(path='',method='GET',body?:object,signal?:AbortSignal){
  return streamControlApi<Snapshot>(base+path,{method,cache:'no-store',signal,
    headers:{'X-Mymio-Phone-Camera':'1'},body:body?JSON.stringify(body):undefined});
}

function CameraCode({text}:{text:string}){
  const [drawing,setDrawing]=useState<{path:string;size:number}|null>(null);
  useEffect(()=>{
    let mounted=true;
    setDrawing(null);
    void import('qrcode-generator').then(({default:generate})=>{
      const qr=generate(0,'M');
      qr.addData(text,'Byte');qr.make();
      const size=qr.getModuleCount();
      const squares:string[]=[];
      for(let row=0;row<size;row++)for(let col=0;col<size;col++)if(qr.isDark(row,col))squares.push(`M${col+4} ${row+4}h1v1h-1z`);
      if(mounted)setDrawing({path:squares.join(''),size:size+8});
    }).catch(()=>{});
    return()=>{mounted=false;};
  },[text]);
  if(!drawing)return null;
  return <svg role="img" aria-label="Scan to pair your phone camera" viewBox={`0 0 ${drawing.size} ${drawing.size}`} shapeRendering="crispEdges">
    <rect width={drawing.size} height={drawing.size} fill="#fff"/><path d={drawing.path} fill="#101417"/>
  </svg>;
}

export function PhoneCameraPanel(){
  const [open,setOpen]=useState(false);
  const [state,setState]=useState<Snapshot|null>(null);
  const [form,setForm]=useState<Pair>(setup);
  const [settings,setSettings]=useState<Presentation|null>(null);
  const [invite,setInvite]=useState('');
  const [address,setAddress]=useState('');
  const [busy,setBusy]=useState('');
  const [note,setNote]=useState('');
  const [issue,setIssue]=useState('');
  const [preview,setPreview]=useState(false);
  const [confirm,setConfirm]=useState<'take'|'disconnect'|null>(null);
  const [sync,setSync]=useState('');
  const [refresh,setRefresh]=useState(0);
  const disclosure=useRef<HTMLDetailsElement>(null);
  const pending=useRef(false);
  const revision=useRef(0);
  const link=useRef<HTMLInputElement>(null);
  const source=useRef<HTMLInputElement>(null);
  const camera=state?.camera;

  useEffect(()=>{setOpen(Boolean(disclosure.current?.open));},[]);
  useEffect(()=>{
    if(!open)return;
    const lifetime=new AbortController();
    let reading=false;
    const stop=pollWhileVisible(()=>{
      if(reading||pending.current)return;
      const version=revision.current;
      reading=true;
      void request('','GET',undefined,lifetime.signal).then(next=>{
        if(!lifetime.signal.aborted&&version===revision.current)setState(next);
      }).catch(error=>{
        if(!lifetime.signal.aborted&&version===revision.current)setIssue(error instanceof Error?error.message:'Phone camera status is unavailable.');
      }).finally(()=>{reading=false;});
    },state?.connection.tunnel==='starting'?1200:2200);
    return()=>{stop();lifetime.abort();};
  },[open,refresh,state?.connection.tunnel]);

  async function change(id:string,path:string,method='POST',body?:object){
    if(pending.current)return null;
    pending.current=true;revision.current++;setBusy(id);setIssue('');setNote('');
    try{
      const next=await request(path,method,body);
      setState(next);return next;
    }catch(error){setIssue(error instanceof Error?error.message:'Mymio could not complete this camera action.');return null;}
    finally{pending.current=false;setBusy('');}
  }

  async function copy(value:string,field:RefObject<HTMLInputElement|null>,label:string){
    try{await navigator.clipboard.writeText(value);setNote(label+' copied.');}
    catch{field.current?.focus();field.current?.select();setNote('The link is selected. Copy it to share.');}
  }

  function updatePresentation(next:Presentation){
    if(camera)setSettings(next);
    else setForm(current=>({...current,...next}));
  }

  const look=settings??camera??form;
  const stateText=camera?.on_air?'On screen':camera?.lost?'Connection interrupted':camera?.ready?'Preview ready':camera?.active?'Waiting for a picture':
    camera?.paired?'Phone paired':camera?'Waiting for phone':'Not connected';

  return <details className="panel phone-camera-panel" ref={disclosure} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><CameraIcon size={18}/>Phone as second camera <small>{stateText}</small></summary>
    <div className="phone-camera-body">
      {issue&&<p role="alert" className="workspace-feedback is-error">{issue} {!state&&<button className="text-button" type="button" onClick={()=>{setIssue('');setRefresh(n=>n+1);}}>Retry</button>}</p>}
      {note&&<p role="status">{note}</p>}
      {!state&&!issue&&<p role="status">Checking the camera connection…</p>}
      {state&&!state.connection.public_address&&<section>
        <p>Use your phone browser as a second angle. Set up a secure link, then scan the code on your phone.</p>
        {(state.connection.cloudflared||state.connection.cloudflared_installable)&&<button type="button" className="button primary" disabled={Boolean(busy)||state.connection.tunnel==='starting'}
          onClick={()=>void change('connection','/tunnel')}>{state.connection.tunnel==='starting'?'Preparing secure link…':'Set up secure link'}</button>}
        {state.connection.message&&<p role="status">{state.connection.message}</p>}
        <details><summary>Use an existing HTTPS tunnel</summary>
          <p>Point it to the local Guest Room port, {state.connection.port}.</p>
          <form className="phone-camera-actions" onSubmit={event=>{event.preventDefault();void change('address','/address','PUT',{url:address.trim()});}}>
            <label>Public HTTPS address<input type="url" placeholder="https://camera.example.com" value={address} required onChange={event=>setAddress(event.target.value)}/></label>
            <button className="button" disabled={Boolean(busy)||!address.trim()}>Use this address</button>
          </form>
        </details>
      </section>}
      {state?.connection.public_address&&!camera?.paired&&<section>
        <p>Choose the camera and scan the invitation with the phone’s Camera app. The link works once and expires after 10 minutes.</p>
        <form className="phone-camera-actions" onSubmit={async event=>{
          event.preventDefault();const next=await change('invite','/invite','POST',form);
          if(next?.invite_url){setInvite(next.invite_url);setNote('Scan the new code on your phone.');}
        }}>
          <label>Lens<select value={form.facing} onChange={event=>setForm({...form,facing:event.target.value==='front'?'front':'rear'})}>
            <option value="rear">Rear camera</option><option value="front">Front camera</option></select></label>
          <label className="phone-check"><input type="checkbox" checked={form.microphone} onChange={event=>setForm({...form,microphone:event.target.checked})}/>Use phone microphone</label>
          <button className="button primary" disabled={Boolean(busy)}>{camera?'Make a new code':'Create pairing code'}</button>
        </form>
        {invite&&camera&&<div className="phone-pair-code">
          <CameraCode text={invite}/><div><label>Phone invitation<input ref={link} value={invite} readOnly onFocus={event=>event.target.select()}/></label>
            <button className="button small" type="button" onClick={()=>void copy(invite,link,'Pairing link')}><Copy size={15}/>Copy link</button>
            <p>Expires at {new Date(camera.expires*1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}.</p></div>
        </div>}
      </section>}
      {camera?.paired&&state&&<>
        <div className="phone-camera-actions">
          <button type="button" className="button" onClick={()=>setPreview(value=>!value)}>{preview?'Close private preview':'Open private preview'}</button>
          {camera.on_air?<button type="button" className="button primary" disabled={Boolean(busy)} onClick={()=>void change('off','/stage/off','POST',{identifier:camera.id})}>Take off screen</button>:
            <button type="button" className="button primary" disabled={!camera.ready||Boolean(busy)} onClick={()=>setConfirm('take')}><Play size={15}/>Bring phone on screen</button>}
          <button type="button" className="text-button" onClick={()=>setConfirm('disconnect')}>Disconnect phone</button>
        </div>
        {!camera.on_air&&!camera.ready&&<p>{camera.lost?'The camera is off screen. Once the picture returns, check the preview and take it live again.':
          preview?'Wait for the phone’s picture before bringing it on screen.':'Start the camera on the phone, then open its private preview.'}</p>}
        {preview&&open&&<iframe className="phone-private-preview" title="Private phone camera preview" src={mediaUrl(state.output_path)+'?view=preview'} referrerPolicy="no-referrer"/>}
        <details><summary>Framing and backup view</summary>
          <form className="phone-camera-actions" onSubmit={async event=>{
            event.preventDefault();if(await change('framing','/presentation','PUT',{framing:look.framing,rotation:look.rotation,fallback:look.fallback}))setSettings(null);
          }}>
            <label>Frame<select disabled={camera.on_air} value={look.framing} onChange={event=>updatePresentation({...look,framing:event.target.value as Presentation['framing']})}>
              <option value="auto">Match phone</option><option value="landscape">Landscape</option><option value="portrait">Portrait</option></select></label>
            <label>Rotate<select disabled={camera.on_air} value={look.rotation} onChange={event=>updatePresentation({...look,rotation:Number(event.target.value) as Presentation['rotation']})}>
              <option value={0}>No rotation</option><option value={90}>Right 90°</option><option value={-90}>Left 90°</option><option value={180}>180°</option></select></label>
            <label>If the signal drops<select disabled={camera.on_air} value={look.fallback} onChange={event=>updatePresentation({...look,fallback:event.target.value as Presentation['fallback']})}>
              <option value="blank">Transparent</option><option value="card">Reconnection card</option></select></label>
            <button className="button" disabled={!settings||camera.on_air||Boolean(busy)}>Save framing</button>
          </form>
        </details>
        <details><summary>OBS source and audio sync</summary>
          <p>Add the source to each OBS scene where you want the phone. The source is clear until you bring the phone on screen.</p>
          <div className="phone-camera-actions">
            <button type="button" className="button" disabled={Boolean(busy)||!state.obs_commit||camera.on_air} onClick={async()=>{
              const next=await change('obs','/obs-source');if(next?.camera?.obs_scene)setNote('Phone camera added to '+next.camera.obs_scene+'.');
            }}>Add to current OBS scene</button>
            <a className="button" href={mediaUrl(state.output_path)+'?view=preview'} target="_blank" rel="noreferrer">Open preview in browser <ArrowUpRight size={14}/></a>
          </div>
          <label>OBS Browser Source URL<input ref={source} readOnly value={state.output_url} onFocus={event=>event.target.select()}/></label>
          <button type="button" className="button small" onClick={()=>void copy(state.output_url,source,'OBS link')}><Copy size={15}/>Copy OBS link</button>
          {camera.microphone&&camera.offset!==null&&<form className="phone-camera-actions" onSubmit={async event=>{
            event.preventDefault();const next=await change('sync','/sync','PUT',{milliseconds:Number(sync||camera.offset)});
            if(next){setSync('');setNote('OBS confirmed the audio sync offset.');}
          }}>
            <label>Phone microphone offset <small>(milliseconds)</small><input type="number" min={-950} max={2000} step={1} value={sync||camera.offset}
              onChange={event=>setSync(event.target.value)}/></label>
            <button className="button" disabled={Boolean(busy)||!state.obs_commit}>Apply offset</button>
            <p>Positive values delay the phone microphone. Adjust the desktop microphone separately in OBS.</p>
          </form>}
          {camera.microphone&&camera.offset===null&&<p>Add the source through Mymio to check whether OBS exposes microphone sync.</p>}
        </details>
      </>}
      {confirm&&camera&&<ChatDialog id="phone-camera-confirmation" title={confirm==='take'?'Bring phone on screen?':'Disconnect this phone?'} onClose={()=>{if(!busy)setConfirm(null);}}>
        <p>{confirm==='take'?'The current preview will appear in any visible Mymio Phone Camera source.':
          'The camera will go off screen. Pair with a new code to use this phone again.'}</p>
        <div className="phone-camera-actions"><button className="button" type="button" disabled={Boolean(busy)} onClick={()=>setConfirm(null)}>Cancel</button>
          <button className="button primary" type="button" disabled={Boolean(busy)} onClick={async()=>{
            const next=confirm==='take'?await change('take','/stage/take','POST',{identifier:camera.id}):await change('disconnect','/pair','DELETE');
            if(next&&confirm==='disconnect'){setPreview(false);setInvite('');setSettings(null);setSync('');}
            setConfirm(null);
          }}>{confirm==='take'?'Take live':'Disconnect'}</button></div>
      </ChatDialog>}
    </div>
  </details>;
}
