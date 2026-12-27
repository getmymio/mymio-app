'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, CalendarDays, Check, ExternalLink, History, Link2, Upload, X } from 'lucide-react';
import { api, mediaUrl, type Job } from '@/lib/api';
import { videoTime, type VideoSource } from '@/lib/studio-video';
import { YouTubeConnect, type YouTubeStatus } from './studio-clip-connect';
import { ClipWatch } from './studio-clip-watch';
import './studio-clip-week.css';

type Tab = 'Review'|'Approved'|'Uploads'|'Rejected';
type Visibility = 'private'|'unlisted'|'public'|'scheduled';
export type Clip = {
  kind?:'clip'|'local'|'edit'|'voiceover';
  id:string; revision:number; status:string; title:string; description:string; score?:number;
  format:string; reason?:string; notes:string[]; source_name:string; source_link?:string; duration:number; mp4_url:string;
  url?:string; message?:string; progress:number; channel_title?:string; publish_at?:string;
  made_for_kids?:boolean; privacy?:Visibility; channel_id?:string; schedule_existing?:boolean;
};
const base='/api/studio/video';
const root=base+'/clip-week';
const tabs:Tab[]=['Review','Approved','Uploads','Rejected'];
const group=(row:Clip):Tab=>row.status==='draft'?'Review':row.status==='approved'?'Approved':row.status==='rejected'?'Rejected':'Uploads';
const message=(e:unknown)=>e instanceof Error ? e.message : 'Unable to update this list. Try again.';
const version=(item:Clip)=>({id:item.id,revision:item.revision});
const active=(job:Job|null)=>job && ['queued','running'].includes(job.status);
const localDate=(date:Date)=>[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
const slotDate=(day:string,hour:string,delta:number)=>{
  if (!day || !hour) return '';
  const date=new Date(day+'T12:00');
  date.setDate(date.getDate()+delta);
  return localDate(date)+'T'+hour;
};
const plannedKey='yap.studio.release-plans.v1';
type ScheduleRule={start:string;hours:string[];interval:number;weekdays:number[]};
type Cadence=ScheduleRule & {shorts?:ScheduleRule;excluded:string[];changes:Record<string,string>};
type LocalPlan=Cadence & {ids:string};
const isShort=(item:Clip)=>['vertical','square'].includes(item.format)&&item.duration>0&&item.duration<=180;
const days=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const validRule=(rule:ScheduleRule)=>rule && typeof rule.start==='string' &&
  Array.isArray(rule.hours) && rule.hours.length>=1 && rule.hours.length<=4 &&
  rule.hours.every(h=>typeof h==='string') && [0,1,2,3,7,14].includes(rule.interval) &&
  (rule.weekdays===undefined?rule.interval!==0:Array.isArray(rule.weekdays)&&
    rule.weekdays.every(d=>Number.isInteger(d)&&d>=0&&d<7));

// Count calendar days in the browser's time zone so 18:00 stays 18:00 across DST.
function releaseSlots(rule:ScheduleRule) {
  const {hours,start,interval,weekdays}=rule;
  const firstDay=(new Date(start+'T12:00').getDay()+6)%7;
  const offsets=days.map((_,i)=>i).filter(i=>weekdays.includes((firstDay+i)%7));
  let position=0;
  return ()=>{
    if(!start || (!interval && !offsets.length))return '';
    const dateIndex=Math.floor(position/hours.length);
    const delta=interval?interval*dateIndex:Math.floor(dateIndex/offsets.length)*7+offsets[dateIndex%offsets.length];
    return slotDate(start,hours[position++%hours.length],delta);
  };
}

function ScheduleFields({rule,update,name}:{rule:ScheduleRule;update:(r:ScheduleRule)=>void;name:string}){
  const {start,hours,interval,weekdays}=rule;
  const presets=[['18:00'],['12:00','18:00'],['10:00','14:00','18:00'],['09:00','12:00','15:00','18:00']];
  return <div role="group" aria-label={name||'Release times'} className="cw-rule">
    {name&&<strong>{name}</strong>}
    <div className="cw-fields">
      <label>First date<input type="date" value={start} onChange={e=>update({...rule,start:e.target.value})}/></label>
      <label>Release every<select value={interval} onChange={e=>update({...rule,interval:Number(e.target.value)})}>
        <option value="1">Day</option><option value="0">Selected weekdays</option>
        <option value="2">2 days</option><option value="3">3 days</option>
        <option value="7">Week</option><option value="14">2 weeks</option>
      </select></label>
      <label>Videos per day<select value={hours.length} onChange={e=>update({...rule,hours:presets[Number(e.target.value)-1]})}>
        {[1,2,3,4].map(n=><option key={n}>{n}</option>)}</select></label>
      {hours.map((hour,i)=><label key={i}>Time {i+1}<input type="time" value={hour} onChange={e=>
        update({...rule,hours:hours.map((v,j)=>j===i?e.target.value:v)})}/></label>)}
    </div>
    {!interval&&<div className="cf-row cf-wrap cw-weekdays">
      {days.map((day,i)=><button key={day} type="button" aria-pressed={weekdays.includes(i)} onClick={()=>
        update({...rule,weekdays:weekdays.includes(i)?weekdays.filter(d=>d!==i):[...weekdays,i]})}>{day}</button>)}
    </div>}
  </div>;
}
// Persist only dates and local video identifiers. Never store consent, OAuth information or a send action.
function readPlans():LocalPlan[] {
  try {
    const saved=JSON.parse(localStorage.getItem(plannedKey)||'[]');
    return Array.isArray(saved)?saved.filter(p=>p && typeof p.ids==='string' && validRule(p) &&
      (!p.shorts||validRule(p.shorts)) && Array.isArray(p.excluded) && p.changes && typeof p.changes==='object' &&
      Object.values(p.changes).every(t=>typeof t==='string')):[];
  }catch{return [];}
}
function remember(ids:string,plan?:Cadence) {
  const rest=readPlans().filter(p=>p.ids!==ids);
  if(plan)rest.unshift({ids,...plan});
  localStorage.setItem(plannedKey,JSON.stringify(rest.slice(0,10)));
}
const post=<T,>(path:string,data:unknown,id?:string)=>api<T>(root+path,{
  method:'POST',headers:{'X-Mymio-YouTube':'1',...(id?{'X-Mymio-Request-Id':id}:{})},body:JSON.stringify(data)
});

function Review({item,onChange,skip,busy}:{item:Clip;onChange:(values:Partial<Clip>)=>void;skip:()=>void;busy:boolean}) {
  const [title,setTitle]=useState(item.title);
  const [description,describe]=useState(item.description);
  const valid=!!title.trim() && !/[<>]/.test(title+description) && new TextEncoder().encode(description).length<=5000;
  return <section className="cw-review">
    <video src={mediaUrl(item.mp4_url)} aria-label="Clip preview" controls playsInline preload="metadata" />
    <div className="cw-stack">
      <div><b>{videoTime(item.duration)} · {item.format}{item.score!=null && ' · Score '+item.score}</b>
        <small>{item.source_name}</small></div>
      {item.reason && <p>{item.reason}</p>}
      {item.notes?.map(note=><small key={note} className="cf-warn">{note}</small>)}
      <label>Video title<input value={title} maxLength={100} onChange={e=>setTitle(e.target.value)}/></label>
      <label>Description<textarea value={description} rows={3} maxLength={5000} onChange={e=>describe(e.target.value)}/></label>
      {item.source_link && !description.includes(item.source_link) && <div className="cf-row">
        <button onClick={()=>describe([item.source_link,description].filter(Boolean).join('\n\n'))}>Add source link with timestamp</button>
      </div>}
      {!valid && <span className="cw-error">Add a title, remove angle brackets and keep the description below 5,000 bytes.</span>}
      <div className="cf-row cf-wrap">
        <button className="cf-primary" disabled={!valid || busy} onClick={()=>onChange({title,description,status:'approved'})}>
          <Check size={14}/>{item.status==='rejected'?'Approve':'Approve & next'}</button>
        {item.status==='draft' && <>
          <button disabled={busy} onClick={()=>onChange({status:'rejected'})}><X size={14}/>Reject</button>
          <button disabled={busy} onClick={skip}>Skip for now</button>
        </>}
      </div>
      <small>Approval saves your choice here. You’ll confirm the upload separately.</small>
    </div>
  </section>;
}

export function Schedule({items,channel,done,edit,retry,connect}:{
  items:Clip[];channel?:YouTubeStatus;done:(sent:Clip[])=>void;edit:(clip:Clip)=>void;retry:boolean;connect:()=>void
}) {
  const first=items[0];
  const existing=first.status==='private';
  const planning=existing||items.some(item=>item.status==='draft')||items.length>60;
  const ids=(existing?'private:':'')+items.map(item=>item.id).join(',');
  const [saved]=useState(()=>retry?undefined:readPlans().find(p=>p.ids===ids));
  const [visibility,visibilityTo]=useState<Visibility>(retry ? first.publish_at?'scheduled':first.privacy ?? 'private':planning||saved?'scheduled':'private');
  const [audience,choose]=useState(retry ? first.made_for_kids?'kids':'general':'');
  const [rule,setRule]=useState<ScheduleRule>(()=>({
    start:saved?.start??slotDate(localDate(new Date()),'12:00',1).slice(0,10),
    hours:saved?.hours??(planning?['18:00']:['12:00','18:00']),
    interval:saved?.interval??1,weekdays:saved?.weekdays??[],
  }));
  const [shorts,setShorts]=useState<ScheduleRule|undefined>(saved?.shorts);
  const [excluded,exclude]=useState<string[]>(saved?.excluded??[]);
  const [canSave,setCanSave]=useState(true);
  const [page,setPage]=useState(0);
  const [find,search]=useState('');
  const [changes,adjust]=useState<Record<string,string>>(()=>retry && first.publish_at ? {
    [first.id]:localDate(new Date(first.publish_at))+'T'+new Date(first.publish_at).toTimeString().slice(0,5),
  }: saved?.changes??{});
  const [sending,busy]=useState(false);
  const [error,warn]=useState('');
  const [summary,confirm]=useState('');
  const scheduled=visibility==='scheduled';
  useEffect(()=>{
    if(!scheduled||retry)return;
    try{remember(ids,{...rule,shorts,excluded,changes});setCanSave(true);}
    catch{setCanSave(false);}
  },[ids,rule,shorts,excluded,changes,scheduled,retry]);
  const omitted=new Set(excluded);
  const selected=items.filter(item=>!omitted.has(item.id));
  const positions=new Map(selected.map((item,pos)=>[item.id,pos]));
  const drafts=selected.filter(item=>item.status==='draft').length;
  const next=releaseSlots(rule), nextShort=shorts&&releaseSlots(shorts);
  const dates=selected.map(item=>{
    const stamp=nextShort&&isShort(item)?nextShort():next();
    return changes[item.id]??stamp;
  });
  const shortCount=selected.filter(isShort).length;
  const mixed=items.some(isShort)&&items.some(i=>!isShort(i));
  const invalidIndex=dates.findIndex(stamp=>{
    const value=new Date(stamp);
    return !(value.getTime()>Date.now()+600000 && localDate(value)+'T'+value.toTimeString().slice(0,5)===stamp);
  });
  const used=new Set<string>();
  const duplicate=dates.findIndex(date=>{if(used.has(date))return true;used.add(date);return false;});
  const valid=invalidIndex===-1;
  const missingDays=(r:ScheduleRule)=>!r.interval&&!r.weekdays.length;
  // Older hosts omit this field. False on a current host means Google permission is still needed.
  const needsUpdate=channel!=null&&channel.can_schedule_private===undefined&&(existing||drafts>0||selected.length>60);
  const problem= !selected.length?'Select at least one video.':selected.length>1000?'Choose up to 1,000 videos per upload.':
    needsUpdate?'Update Yap! to 0.2.4 or later and restart to schedule private uploads, include drafts or send more than 60 videos.':
    existing&&channel?.connected&&selected.some(v=>v.channel_id!==channel.channel_id)?'Connect the channel that owns these private uploads.':
    scheduled&&((!shorts||selected.length>shortCount)&&missingDays(rule)||shorts&&shortCount&&missingDays(shorts))?'Choose at least one weekday for each schedule.':
    scheduled && !valid?'Pick a valid local time at least ten minutes ahead for “'+selected[invalidIndex].title+'”.':
    scheduled && duplicate!==-1?'Give “'+selected[duplicate].title+'” a different time. Two videos share a slot.':'';
  const payload={
    channel_id:channel?.channel_id, confirmed:true,
    ...(!existing?{made_for_kids:audience==='kids',privacy:scheduled?'private':visibility}:{}),
    ...(drafts?{approve_drafts:true}:{}),
    items:selected.map((r,i)=>({...version(r),publish_at:scheduled && valid ? new Date(dates[i]).toISOString():null})),
  };
  const signature=JSON.stringify(payload);
  const authorized=channel?.connected&&(!existing||channel.can_schedule_private);
  const ready=summary===signature && (existing||!!audience) && authorized && !problem;
  const count=selected.length;
  const needle=find.trim().toLowerCase();
  const preview=ready?selected.slice():items;
  if(ready&&scheduled)preview.sort((a,b)=>dates[positions.get(a.id)!].localeCompare(dates[positions.get(b.id)!]));
  const filtered=preview.filter(item=>!needle||[item.title,item.source_name].some(text=>text?.toLowerCase().includes(needle)));
  const pageSize=12;
  const offset=page*pageSize;
  const ordered=scheduled&&valid&&count ? [...dates].sort():[];
  const label=(value:string)=>new Date(value).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});
  const action=(scheduled?'Schedule ':'Upload ')+count+(count===1?' video':' videos');
  function setSchedule(value:ScheduleRule,short=false) {
    if(short)setShorts(value);else setRule(value);
    // Editing one calendar must not discard the other format's manual overrides.
    adjust(old=>Object.fromEntries(items.filter(i=>shorts&&isShort(i)!==short&&i.id in old).map(i=>[i.id,old[i.id]])));
  }
  const send=async()=>{
    if(!ready || sending) return;
    busy(true);warn('');
    try {
      await post(existing?'/schedule-private':'/send',payload);
      try{remember(ids);}catch{/* The queue is already persisted by Studio. */}
      done(selected);
    }
    catch(e){warn(message(e));confirm('');}
    finally{busy(false);}
  };
  return <div className="cw-stack">
    <div className="cf-row cf-between cf-wrap">
      <h3>{retry?'Retry upload':count+' selected'}</h3>
      <span className="cw-muted">{channel?.connected ? 'YouTube · '+channel.channel_title:'YouTube disconnected'}</span>
    </div>
    {!ready&&<fieldset disabled={sending} className="cw-stack">
      {existing?<p>Schedule private uploads that have never been public. Yap! only changes the release dates on YouTube. No files will be uploaded again.</p>:<div className="cw-fields">
        <label>Visibility<select aria-label="Visibility" value={visibility} onChange={e=>visibilityTo(e.target.value as Visibility)}>
          <option value="private">Private</option><option value="scheduled">Schedule public releases</option>
          <option value="unlisted">Unlisted</option><option value="public">Public immediately</option>
        </select></label>
        <label>Audience<select aria-label="Audience" value={audience} onChange={e=>choose(e.target.value)}>
          <option value="">Choose for this batch</option><option value="general">Not made for kids</option>
          <option value="kids">Made for kids</option>
        </select></label>
      </div>}
      {scheduled && items.length > 1 && <>
        {mixed&&<div className="cf-row cf-wrap cf-between">
          <label className="cw-split"><input type="checkbox" checked={!!shorts} onChange={e=>{
            setShorts(e.target.checked?{start:rule.start,interval:1,hours:[rule.hours.includes('12:00')?'09:00':'12:00'],weekdays:[]}:undefined);
            adjust({});
          }}/>Separate schedule for Shorts</label>
          <small>{count-shortCount} long · {shortCount} Shorts</small>
        </div>}
        <ScheduleFields rule={rule} update={value=>setSchedule(value)} name={shorts?'Long videos':''}/>
        {shorts&&<ScheduleFields rule={shorts} update={value=>setSchedule(value,true)} name="Shorts"/>}
        <small>{Intl.DateTimeFormat().resolvedOptions().timeZone} · Changing a schedule clears its individual time edits.
          {' '}{canSave?'Dates saved in this browser for this list.':'Local saving unavailable. Keep this window open.'}</small>
      </>}
      {scheduled && items.length === 1 && <small>Local release time · {Intl.DateTimeFormat().resolvedOptions().timeZone}</small>}
      {items.length>1&&<div className="cf-row cf-wrap cw-selection">
        <button onClick={()=>exclude([])}>Select all</button>
        <button onClick={()=>exclude(items.map(i=>i.id))}>Clear selection</button>
        {mixed&&<>
          <button onClick={()=>exclude(items.filter(v=>!isShort(v)).map(i=>i.id))}>Shorts only</button>
          <button onClick={()=>exclude(items.filter(isShort).map(i=>i.id))}>Long videos only</button>
        </>}
      </div>}
    </fieldset>}
    {ready&&scheduled&&<strong>Publication order · {Intl.DateTimeFormat().resolvedOptions().timeZone}</strong>}
    {ordered.length>1&&<strong className="cw-range">{label(ordered[0])} – {label(ordered[ordered.length-1])}</strong>}
    {items.length>pageSize&&<div className="cf-row cf-wrap cw-pages">
      <input type="search" aria-label="Find a release" placeholder="Find in plan" value={find}
        onChange={e=>{search(e.target.value);setPage(0);}}/>
      <span>{filtered.length?offset+1:0}–{Math.min(offset+pageSize,filtered.length)} of {filtered.length}</span>
      <button disabled={!page} onClick={()=>setPage(page-1)}>Previous page</button>
      <button disabled={offset+pageSize>=filtered.length} onClick={()=>setPage(page+1)}>Next page</button>
    </div>}
    <fieldset disabled={sending} className="cw-stack">
      <div className="cw-lineup" key={String(!!ready)+page}>
        {filtered.slice(offset,offset+pageSize).map(item=>{
          const i=positions.get(item.id)??-1;
          return <div key={item.id} className="cf-row cw-slot">
            <label>{!ready&&items.length > 1 && <input type="checkbox" checked={i>=0} onChange={()=>exclude(old=>i<0?old.filter(id=>id!==item.id):[...old,item.id])}/>}
              <span>{item.title}<small>{[item.source_name,isShort(item)?'Short':item.format,videoTime(item.duration)].filter(Boolean).join(' · ')}</small></span>
            </label>
            {scheduled && i>=0 && (ready?<time dateTime={dates[i]}>{label(dates[i])}</time>:
              <input className="cw-time" type="datetime-local" aria-label={'Release '+item.title+' · '+item.source_name}
                value={dates[i]} onChange={e=>adjust({...changes,[item.id]:e.target.value})}/>)}
            {!ready&&!retry&&!existing && <button onClick={()=>edit(item)}>{item.status==='draft'?'Edit details':'Review again'}</button>}
          </div>;
        })}
      </div>
    </fieldset>
    {error && <div role="alert" className="cw-error">{error}</div>}
    {problem && <span role="alert" className="cf-warn">{problem}
      {scheduled&&count>0&&(!valid||duplicate>=0)&&<button onClick={()=>{
        search('');setPage(Math.floor(items.indexOf(selected[valid?duplicate:invalidIndex])/pageSize));
      }}>Show video</button>}
    </span>}
    {ready ? <div className="cw-confirm cw-stack">
      <b>{action} to {channel?.channel_title}{!existing&&' · '+(audience==='kids'?'Made for kids':'Not made for kids')}</b>
      {!!drafts&&<span>Confirming also approves {drafts} {drafts===1?'draft':'drafts'} with their saved titles and descriptions.</span>}
      <span>{existing?'YouTube will make each selected video public at the time shown. Keep Yap! open until the dates are confirmed.':
        scheduled?'Yap! uploads privately starting seven days before each release. Keep Yap! running when transfers are due. YouTube makes each video public at its scheduled time.':
        visibility==='public'?'These videos will be public immediately.':visibility==='unlisted'?'Anyone with the link can watch.':'These uploads will stay private.'}</span>
      <div className="cf-row cf-wrap">
        <button className="cf-primary" disabled={sending} onClick={()=>void send()}><Upload size={14}/>{action}</button>
        <button disabled={sending} onClick={()=>{search('');setPage(0);confirm('');}}>Back to settings</button>
      </div>
    </div> : <div className="cf-row cf-wrap">
      {authorized?<button className="cf-primary" disabled={!!problem || (!existing&&!audience) || sending}
        onClick={()=>{search('');setPage(0);confirm(signature);}}>{existing?'Review schedule':'Review upload'}</button>:
        !needsUpdate&&<button className="cf-primary" onClick={connect}>{existing&&channel?.connected?'Allow scheduling':'Set up YouTube'}</button>}
      <small>{needsUpdate?'You can still upload up to 60 approved videos at a time.':
        existing?'Google requires permission to edit an existing video. You’ll confirm dates separately.':
        scheduled?'Uploads start only after you confirm.':'Only upload videos you have permission to share.'}</small>
    </div>}
  </div>;
}

type Props={
  source:VideoSource|null;freshId:()=>string;focusExport:string;initialNotice:string;
  onLink:()=>void;onLibrary:()=>void;back:(batch?:string)=>void;
};

export function ClipWeek({source,freshId,focusExport,initialNotice,onLink,onLibrary,back}:Props) {
  const [items,list]=useState<Clip[]>([]);
  const [tab,view]=useState<Tab>('Review');
  const [chosen,pick]=useState('');
  const [error,fail]=useState('');
  const [notice,say]=useState(initialNotice);
  const [status,account]=useState<YouTubeStatus>();
  const [busy,lock]=useState(false);
  const [job,track]=useState<Job|null>(null);
  const [batch,setBatch]=useState<string>();
  const [retry,again]=useState('');
  const [reload,update]=useState(0);
  const [sources,recordings]=useState<VideoSource[]>(source?[source]:[]);
  const [input,select]=useState(source?.id ?? '');
  const youtube=useRef<HTMLDetailsElement>(null);
  const last=useRef('');
  const initial=useRef(focusExport);
  const opened=useRef('');
  const refresh=useCallback(()=>update(n=>n+1),[]);
  const seen=items.filter(item=>group(item)===tab);
  const selected=seen.find(item=>item.id===chosen) ?? seen[0];
  const failed=seen.find(item=>item.status==='failed' && item.id===retry);
  const changeTab=(value:Tab)=>{view(value);pick('');again('');fail('');};
  const showConnection=()=>{
    if(!youtube.current) return;
    youtube.current.open=true;
    youtube.current.scrollIntoView({block:'nearest'});
    youtube.current.querySelector('summary')?.focus();
  };

  useEffect(()=>{
    const controller=new AbortController();
    void api<{sources:VideoSource[]}>(base+'/sources',{cache:'no-store',signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted && result.sources?.length) recordings(
        source && !result.sources.some(r=>r.id===source.id) ? [source,...result.sources] : result.sources);
    }).catch(()=>{ /* The current recording remains available. */ });
    return ()=>controller.abort();
  },[source?.id,reload]);

  useEffect(()=>{
    let disposed=false,timer=0;
    const sync=async()=>{
      try{
        if (initial.current) {
          const added=await post<{item:Clip;added:boolean}>('/add',{id:initial.current});
          if(disposed) return;
          initial.current='';
          opened.current=added.item.id;
          pick(added.item.id);view(group(added.item));
          say(added.added?'Saved for review.':'Already in your list. Opened the saved copy.');
        }
        const response=await api<{items:Clip[]}>(root,{cache:'no-store'});
        if(disposed) return;
        // Keep unrelated Studio videos out of Clip Farm's bulk upload selection.
        // An explicitly opened clip can match an earlier local import by content.
        const clips=response.items.filter(r=>!r.kind || r.kind==='clip' || r.id===opened.current);
        list(clips);
        // New renders may arrive while the reviewer is typing.
        const draft=clips.find(r=>group(r)==='Review');
        if(draft) pick(old=>old || draft.id);
        const running=last.current ? await api<Job>('/api/jobs/'+last.current,{cache:'no-store'}):
          await api<Job|null>(root+'/active',{cache:'no-store'});
        if(disposed) return;
        if(running?.id){
          if(active(running)){last.current=running.id;track(running);}
          else {
            last.current='';track(null);say(running.message);
            if(running.status==='complete' && running.result?.batch_id && running.result.source_id===source?.id)
              setBatch(String(running.result.batch_id));
          }
        }
      }catch(e){if(!disposed)fail(message(e));}
      if(!disposed) timer=window.setTimeout(sync,last.current || items.some(r=>['queued','uploading'].includes(r.status))?2000:10000);
    };
    void sync();
    return ()=>{disposed=true;window.clearTimeout(timer);};
  },[reload,source?.id,items.some(r=>['queued','uploading'].includes(r.status))]);

  async function run(action:()=>Promise<void>){
    lock(true);fail('');say('');
    try{await action();}
    catch(e){fail(message(e));}
    finally{lock(false);refresh();}
  }
  function prepare(){
    void run(async()=>{
      const started=await post<Job>('/prepare',{source_id:input},freshId());
      last.current=started.id;track(started);changeTab('Review');
    });
  }
  function review(item:Clip,changes:Partial<Clip>){
    void run(async()=>{
      const saved=await post<Clip>('/review',{...version(item),title:item.title,description:item.description,...changes});
      const others=seen.filter(row=>row.id!==saved.id);
      list(items.map(row=>row.id===saved.id?saved:row));
      if(tab==='Approved'){view('Review');pick(saved.id);}
      else if(!others.length && (saved.status==='approved' || items.some(r=>r.status==='approved'))) changeTab('Approved');
      else pick(others[0]?.id ?? '');
    });
  }
  return <section className="cw-shell" aria-label="Prepare my week">
    <header className="cf-row cf-between cf-wrap">
      <div className="cf-row"><button onClick={()=>back(batch)}><ArrowLeft size={15}/>Back</button><h3>Prepare my week</h3></div>
      <small>Review locally · Upload only after confirmation</small>
    </header>
    <div className="cw-workspace">
      <aside className="cf-scroll cw-stack">
        <div className="cw-stack">
          <h4>Bring in a stream</h4>
          <button onClick={onLink}><Link2 size={15}/>YouTube or Twitch link</button>
          <button onClick={onLibrary}><History size={15}/>Choose a saved clip</button>
          {sources.length>0 && <>
            <label>Studio recording<select value={input} onChange={e=>select(e.target.value)}>
              <option value="">Choose a recording</option>
              {sources.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}
            </select></label>
            <button className="cf-primary" disabled={!input || busy || !!job} onClick={prepare}>Prepare Shorts</button>
          </>}
          <p>Up to 15 vertical clips per recording part, typically 15–45 seconds each. Set up speech analysis for timed captions.</p>
        </div>
        <details><summary>Watch a Twitch channel</summary><ClipWatch onChanged={refresh}/></details>
        <details ref={youtube}><summary>{status?.connected ? 'YouTube · '+status.channel_title:'Connect YouTube'}</summary>
          <YouTubeConnect onStatus={account}/>
        </details>
      </aside>
      <div className="cw-main cw-stack">
        <div className="cf-row cf-wrap cf-tabs">
          {tabs.map(t=><button key={t} aria-pressed={tab===t} onClick={()=>changeTab(t)}>
            {t} · {items.filter(item=>group(item)===t).length}
          </button>)}
        </div>
        {job && <div className="cw-progress cf-row cf-wrap" role="status">
          <progress max={100} value={job.progress ?? 0}/><span>{job.message} · {Math.round(job.progress ?? 0)}%</span>
          <button disabled={busy} onClick={()=>void run(async()=>{await api(base+'/jobs/'+job.id+'/cancel',{method:'POST'});})}>Stop</button>
        </div>}
        {notice && <span role="status" className="cw-notice">{notice}</span>}
        {error && <div role="alert" className="cw-error cf-row cf-wrap">{error}<button onClick={()=>{fail('');refresh();}}>Refresh</button></div>}
        <div className="cf-scroll cw-content">
          {!selected ? <div className="cw-empty">
            <CalendarDays size={26}/>
            <h3>{tab==='Review'?'No clips waiting':tab==='Approved'?'Approve your first clip':tab==='Uploads'?'No uploads yet':'No rejected clips'}</h3>
            <p>{tab==='Review'?'Choose a recording or paste a link. Preview each cut here, then choose when to share the ones you like.':
              tab==='Approved'?'Your approved videos will appear here so you can plan their release.':
              tab==='Uploads'?'Check transfers and open videos on YouTube here.':'Rejected clips stay available if you change your mind.'}</p>
            {tab==='Review' && !job && <button className="cf-primary" onClick={onLink}>Start with a link</button>}
          </div> : tab==='Approved' || failed ?
            <Schedule key={failed?.id ?? 'approved'} items={failed?[failed]:seen} channel={status} connect={showConnection}
              retry={!!failed} edit={row=>review(row,{status:'draft'})} done={()=>{changeTab('Uploads');refresh();say('Uploads queued. Keep Yap! open until they finish.');}}/>
          : tab==='Uploads'? <div className="cw-stack">
            {seen.map(item=><article key={item.id} className="cw-transfer cf-row cf-wrap">
              <div><b>{item.title}</b><small>{item.channel_title} · {item.status}{item.publish_at && ' · '+new Date(item.publish_at).toLocaleString()}</small>
                <p>{item.message}</p></div>
              {['uploading','queued'].includes(item.status) && <>
                <progress max={100} value={item.progress} aria-label={'Upload '+item.title}/>
                <button disabled={busy} onClick={()=>void run(async()=>{await post('/cancel',version(item));})}>Stop</button>
              </>}
              {item.status==='failed' && <button onClick={()=>again(item.id)}>Retry</button>}
              {item.url && <a href={item.url} target="_blank" rel="noopener noreferrer">YouTube <ExternalLink size={13}/></a>}
            </article>)}
          </div> : <>
            <Review key={selected.id+selected.revision} item={selected} busy={busy} onChange={changes=>review(selected,changes)}
              skip={()=>pick(seen[(seen.indexOf(selected)+1)%seen.length].id)}/>
            {seen.length>1 && <div className="cw-picks cf-row">
              {seen.map((row,i)=><button key={row.id} aria-current={row===selected} onClick={()=>pick(row.id)}>{i+1}. {row.title}</button>)}
            </div>}
          </>}
        </div>
      </div>
    </div>
  </section>;
}
