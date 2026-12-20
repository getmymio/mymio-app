'use client';

import {useEffect,useState} from 'react';
import {Cast,Clipboard,ExternalLink,PanelsTopLeft,Settings2,Timer} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {useProducerAnchor} from '@/lib/producer-anchor';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {ChatDialog} from './chat-dialog';
import './producer-tools.css';
import './on-air-tools.css';

export const onAirPath='/api/production/on-air';
export const onAirHeaders={'X-Mymio-Production-Tools':'1'};
export const onAirIssue=(error:unknown)=>error instanceof Error?error.message:'Mymio could not complete that action.';
export const widgetTitles={levels:'Audio levels',countdown:'Countdown',clock:'Clock','lower-third':'Lower third',sponsor:'Sponsor card',
  viewers:'Viewer counts','now-playing':'Now playing'} as const;
export type Role='mic'|'music'|'game'|'alerts';
export type WidgetKind=keyof typeof widgetTitles;
type Platform='twitch'|'youtube'|'kick';
const platforms={twitch:'Twitch',youtube:'YouTube',kick:'Kick'} as const;
export type WidgetDesign={theme:'ink'|'snow'|'clear';accent:string;align:'left'|'center'|'right';scale:number;title:string;
  subtitle:string;seconds:number;meter_style:'bars'|'history';clock_format?:'12-hour'|'24-hour';sources:Partial<Record<Role,string>>;platforms:Platform[]};
export type Widget={design:WidgetDesign;visible:boolean;output:string;size:[number,number]};
type Countdown={title:string;finish_text:string;duration_seconds:number;ends_at_ms:number|null;paused_ms:number|null;revision:number};
export type MusicDeck={tracks:Track[];source:string;connected:boolean;scene:string|null;active:string|null;
  phase:'playing'|'paused'|'stopped';last_track:string|null;error:string|null;auto_next:boolean;duck_db?:number|null};
export type Track={id:string;title:string;seconds:number;extension:string;bytes:number};
export type OnAirSnapshot={widgets:Record<WidgetKind,Widget>;countdown:Countdown;music:MusicDeck;message?:string};
const kinds=['countdown','clock','lower-third','sponsor','viewers','now-playing'] as const;
type Graphic=typeof kinds[number];

function isSnapshot(value:unknown):value is OnAirSnapshot{
  return !!value&&typeof value==='object'&&'widgets' in value&&'countdown' in value&&'music' in value;
}

export function useOnAir(open:boolean){
  const [snapshot,setSnapshot]=useState<OnAirSnapshot|null>(null);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState('');
  useEffect(()=>{
    if(!open)return;
    const ctl=new AbortController();
    let pending=false;
    const stop=pollWhileVisible(()=>{
      if(pending||busy)return;
      pending=true;
      void streamControlApi<OnAirSnapshot>(onAirPath,{signal:ctl.signal}).then(value=>{
        if(!ctl.signal.aborted)setSnapshot(value);
      }).catch(problem=>{if(!ctl.signal.aborted)setError(onAirIssue(problem));}).finally(()=>{pending=false;});
    },2400);
    return()=>{ctl.abort();stop();};
  },[open,busy]);
  async function command<T>(path:string,method:string,body?:object,success?:string,moreHeaders?:Record<string,string>){
    if(busy)return null;
    setBusy(success??'Saving');setError('');setNotice('');
    try{
      const result=await streamControlApi<T>(path,{method,headers:{...onAirHeaders,...moreHeaders},body:body?JSON.stringify(body):undefined});
      if(isSnapshot(result))setSnapshot(result);
      if(success)setNotice(success);
      return result;
    }catch(problem){setError(onAirIssue(problem));return null;}
    finally{setBusy('');}
  }
  return {snapshot,setSnapshot,notice,setNotice,error,setError,busy,command};
}

export function WidgetStyleFields({design,change}:{design:WidgetDesign;change:(patch:Partial<WidgetDesign>)=>void}){
  return <div className="on-air-fields">
    <label>Finish<select aria-label="Finish" value={design.theme} onChange={event=>change({theme:event.target.value as WidgetDesign['theme']})}>
      <option value="ink">Dark panel</option><option value="snow">Light panel</option><option value="clear">Transparent</option>
    </select></label>
    <label>Accent<input type="color" value={design.accent} onChange={event=>change({accent:event.target.value})}/></label>
    <label>Align<select aria-label="Align" value={design.align} onChange={event=>change({align:event.target.value as WidgetDesign['align']})}>
      <option value="left">Left</option><option value="center">Center</option><option value="right">Right</option>
    </select></label>
    <label>Text size <output>{design.scale}%</output><input type="range" min={75} max={150} step={5} value={design.scale}
      onChange={event=>change({scale:Number(event.target.value)})}/></label>
  </div>;
}

export function WidgetSource({widget,disabled,onAdd,onNotice}:{widget:Widget;disabled:boolean;onAdd:()=>void;onNotice:(value:string)=>void}){
  const url=mediaUrl(widget.output);
  return <details className="on-air-source"><summary>Browser Source</summary>
    <p>{widget.size[0]} × {widget.size[1]} px. Add it to your OBS scene, then position it on the canvas.</p>
    <label>Browser Source URL<input value={url} readOnly onFocus={event=>event.target.select()}/></label>
    <div className="producer-controls">
      <button type="button" className="button small" onClick={()=>void navigator.clipboard.writeText(url)
        .then(()=>onNotice('Browser Source link copied.')).catch(()=>onNotice('Select and copy the URL in the field above.'))}><Clipboard size={15}/>Copy URL</button>
      <button type="button" className="button small" disabled={disabled} onClick={onAdd}><Cast size={15}/>Add to current OBS scene</button>
      <a className="button small" href={url} target="_blank" rel="noopener noreferrer"><ExternalLink size={15}/>Open output</a>
    </div>
  </details>;
}

export function OnAirWidgets(){
  useProducerAnchor('on-air-widgets');
  const [open,setOpen]=useState(false);
  const [kind,setKind]=useState<Graphic>('countdown');
  const [editing,setEditing]=useState(false);
  const state=useOnAir(open);
  const widget=state.snapshot?.widgets[kind];
  function countdown(operation:'start'|'pause'|'resume'|'reset'){
    return state.command<{countdown:Countdown}>('/api/streamer/countdown/'+operation,'POST',undefined,'Countdown updated.',{'X-Mymio-Launchpad':'1'})
      .then(result=>{if(result)state.setSnapshot(previous=>previous&&({...previous,countdown:result.countdown}));});
  }
  function addToScene(){
    void state.command<{scene:string}>(onAirPath+`/widgets/${kind}/obs`,'POST').then(result=>{
      if(result)state.setNotice('Browser Source added to '+result.scene+'.');
    });
  }
  const time=state.snapshot?.countdown;
  const running=Boolean(time?.ends_at_ms&&time.ends_at_ms>Date.now());
  return <details id="on-air-widgets" className="panel producer-tool" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><PanelsTopLeft size={17}/>On-air widgets</summary>
    {open&&<div className="producer-tool-content on-air-panel">
      {state.error&&<p className="notice" role="alert">{state.error}</p>}
      {state.notice&&<p role="status">{state.notice}</p>}
      {!widget&&!state.error&&<p role="status">Opening widgets…</p>}
      {widget&&<>
        <div className="on-air-picker" aria-label="Widget type">{kinds.map(item=><button key={item} type="button"
          className="button small" aria-pressed={kind===item} onClick={()=>setKind(item)}>{widgetTitles[item]}</button>)}</div>
        <div className="on-air-widget-summary">
          <div><h3>{widgetTitles[kind]}</h3>
            <p>{kind==='now-playing'?'Shows the current OBS music queue track.':kind==='viewers'?'Shows counts supplied by your connected live channels.':kind==='countdown'?'Uses the same countdown as Launchpad.':kind==='clock'?'Shows the local time on your OBS computer.':widget.design.title||'Add the on-air text.'}</p>
            {kind==='countdown'&&time&&<small><Timer size={13}/>{running?'Running':time.paused_ms!==null?'Paused':time.ends_at_ms?'Finished':'Ready'}</small>}
          </div>
          <span className="on-air-badge" data-active={widget.visible}>{widget.visible?'On output':'Hidden'}</span>
        </div>
        <div className="producer-controls">
          <button type="button" className="button primary" disabled={!!state.busy} onClick={()=>void state.command<OnAirSnapshot>(
            `${onAirPath}/widgets/${kind}/display`,'POST',{visible:!widget.visible},widget.visible?'Widget hidden.':'Widget enabled on its Browser Source.')}>
            {widget.visible?'Hide widget':'Show widget'}</button>
          <button type="button" className="button small" onClick={()=>setEditing(true)}><Settings2 size={15}/>Edit appearance</button>
          {kind==='countdown'&&time&&<>
            <button type="button" className="button small" disabled={!!state.busy} onClick={()=>void countdown(running?'pause':time.paused_ms!==null?'resume':'start')}>
              {running?'Pause countdown':time.paused_ms!==null?'Resume countdown':'Start countdown'}</button>
            <button type="button" className="button small" disabled={!!state.busy||time.ends_at_ms===null&&time.paused_ms===null}
              onClick={()=>void countdown('reset')}>Reset</button>
          </>}
        </div>
        <WidgetSource widget={widget} disabled={!!state.busy||!state.snapshot?.music.connected} onAdd={addToScene} onNotice={state.setNotice}/>
        {editing&&time&&<WidgetEditor key={kind} kind={kind} widget={widget} countdown={time} busy={!!state.busy}
          error={state.error} close={()=>setEditing(false)} onSave={async (design,settings)=>{
            const different=settings.title!==time.title||settings.finish_text!==time.finish_text||settings.duration_seconds!==time.duration_seconds;
            if(kind==='countdown'&&different){
              const result=await state.command('/api/streamer/countdown','PUT',{
                revision:time.revision,title:settings.title,finish_text:settings.finish_text,duration_seconds:settings.duration_seconds,
              },undefined,{'X-Mymio-Launchpad':'1'});
              if(!result)return;
            }
            const result=await state.command<OnAirSnapshot>(onAirPath+`/widgets/${kind}`,'PUT',design,
              widget.visible?'Appearance saved. Hide and show the widget to apply it live.':'Appearance saved.');
            if(result)setEditing(false);
          }}/>}
      </>}
    </div>}
  </details>;
}

function WidgetEditor({kind,widget,countdown,busy,error,onSave,close}:{kind:Graphic;widget:Widget;countdown:Countdown;
  busy:boolean;error:string;onSave:(design:WidgetDesign,countdown:Countdown)=>Promise<void>;close:()=>void}){
  const [design,setDesign]=useState(widget.design);
  const [timer,setTimer]=useState(countdown);
  const update=(draft:Partial<WidgetDesign>)=>setDesign(current=>({...current,...draft}));
  const canEditTimer=!countdown.ends_at_ms&&countdown.paused_ms===null||Boolean(countdown.ends_at_ms&&countdown.ends_at_ms<Date.now());
  const previewTitle=kind==='countdown'?timer.title:kind==='now-playing'?'Now playing':design.title;
  const previewBody=kind==='countdown'?new Date(Math.min(14400,Math.max(0,timer.duration_seconds))*1000).toISOString().slice(11,19):
    kind==='clock'?new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit',second:'2-digit',hourCycle:design.clock_format==='12-hour'?'h12':'h23'}).format(new Date()):
    kind==='viewers'?'Connected platform counts appear here.':kind==='now-playing'?'Track title appears during playback.':design.subtitle;
  return <ChatDialog id={`on-air-${kind}-style`} title={widgetTitles[kind]} onClose={close}>
    <form className="on-air-form" onSubmit={event=>{event.preventDefault();void onSave(design,timer);}}>
      <div className="on-air-graphic-preview" data-theme={design.theme} data-align={design.align}
        style={{borderColor:design.accent,fontSize:`${design.scale}%`}} aria-label="Private style preview">
        <strong>{previewTitle}</strong><span>{previewBody}</span>
      </div>
      {kind==='countdown'?<fieldset disabled={!canEditTimer}>
        <label>Countdown title<input value={timer.title} maxLength={80} required onChange={event=>setTimer({...timer,title:event.target.value})}/></label>
        <label>Time in seconds<input type="number" min={5} max={14400} value={timer.duration_seconds||''} required
          onChange={event=>setTimer({...timer,duration_seconds:Number(event.target.value)})}/></label>
        <label>At zero<input value={timer.finish_text} maxLength={80} required onChange={event=>setTimer({...timer,finish_text:event.target.value})}/></label>
        {!canEditTimer&&<small>Reset the countdown to change its text or duration.</small>}
      </fieldset>:kind!=='now-playing'&&<label>{kind==='lower-third'?'Name':'Heading'}<input value={design.title}
        required={kind==='lower-third'||kind==='sponsor'} maxLength={80} onChange={event=>update({title:event.target.value})}/></label>}
      {kind==='clock'&&<label>Time format<select value={design.clock_format??'24-hour'} onChange={event=>update({clock_format:event.target.value==='12-hour'?'12-hour':'24-hour'})}>
        <option value="24-hour">24-hour</option><option value="12-hour">12-hour</option>
      </select></label>}
      {(kind==='lower-third'||kind==='sponsor')&&<>
        <label>{kind==='lower-third'?'Role or subtitle':'Sponsor message'}<input value={design.subtitle} maxLength={145}
          onChange={event=>update({subtitle:event.target.value})}/></label>
        <label>Hide after seconds<input type="number" min={0} max={3600} value={design.seconds}
          onChange={event=>update({seconds:Number(event.target.value)})}/><small>Use 0 to hide it manually.</small></label>
      </>}
      {kind==='viewers'&&<fieldset><legend>Platforms to show</legend>{Object.entries(platforms).map(([key,label])=><label className="on-air-check" key={key}>
        <input type="checkbox" checked={design.platforms.includes(key as Platform)} onChange={event=>update({platforms:event.target.checked?
          [...design.platforms,key as Platform]:design.platforms.filter(row=>row!==key)})}/>{label}</label>)}</fieldset>}
      <WidgetStyleFields design={design} change={update}/>
      {error&&<p role="alert" className="notice">{error}</p>}
      <div className="producer-controls"><button className="button primary" disabled={busy}>Save appearance</button>
        <button type="button" className="button small" onClick={close}>Done</button></div>
    </form>
  </ChatDialog>;
}
