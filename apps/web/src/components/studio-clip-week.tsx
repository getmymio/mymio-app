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
  made_for_kids?:boolean; privacy?:Visibility;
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
  const [visibility,visibilityTo]=useState<Visibility>(retry ? first.publish_at?'scheduled':first.privacy ?? 'private':'private');
  const [audience,choose]=useState(retry ? first.made_for_kids?'kids':'general':'');
  const [start,day]=useState(()=>slotDate(localDate(new Date()),'12:00',1).slice(0,10));
  const [hours,times]=useState(['12:00','18:00']);
  const [excluded,exclude]=useState<string[]>([]);
  const [changes,adjust]=useState<Record<string,string>>(()=>retry && first.publish_at ? {
    [first.id]:localDate(new Date(first.publish_at))+'T'+new Date(first.publish_at).toTimeString().slice(0,5),
  }:{});
  const [sending,busy]=useState(false);
  const [error,warn]=useState('');
  const [summary,confirm]=useState('');
  const scheduled=visibility==='scheduled';
  const selected=items.filter(item=>!excluded.includes(item.id));
  const dates=selected.map((item,i)=>changes[item.id] ?? slotDate(start,hours[i%hours.length],Math.floor(i/hours.length)));
  const valid=dates.every(stamp=>{
    const value=new Date(stamp);
    return value.getTime()>Date.now()+600000 && localDate(value)+'T'+value.toTimeString().slice(0,5)===stamp;
  });
  const problem= !selected.length?'Select at least one video.':selected.length>60?'Choose up to 60 videos per upload.':
    scheduled && !valid?'Pick valid local times at least ten minutes ahead.':
    scheduled && new Set(dates).size!==dates.length?'Give each release its own time.':'';
  const payload={
    channel_id:channel?.channel_id, made_for_kids:audience==='kids', confirmed:true,
    privacy:scheduled?'private':visibility,
    items:selected.map((r,i)=>({...version(r),publish_at:scheduled && valid ? new Date(dates[i]).toISOString():null})),
  };
  const signature=JSON.stringify(payload);
  const ready=summary===signature && !!audience && channel?.connected && !problem;
  const count=selected.length;
  const action=(scheduled?'Schedule ':'Upload ')+count+(count===1?' video':' videos');
  const send=async()=>{
    if(!ready || sending) return;
    busy(true);warn('');
    try {await post('/send',payload);done(selected);}
    catch(e){warn(message(e));confirm('');}
    finally{busy(false);}
  };
  return <div className="cw-stack">
    <div className="cf-row cf-between cf-wrap">
      <h3>{retry?'Retry upload':count+' selected'}</h3>
      <span className="cw-muted">{channel?.connected ? 'YouTube · '+channel.channel_title:'YouTube disconnected'}</span>
    </div>
    <fieldset disabled={!!ready || sending} className="cw-stack">
      <div className="cw-fields">
        <label>Visibility<select aria-label="Visibility" value={visibility} onChange={e=>visibilityTo(e.target.value as Visibility)}>
          <option value="private">Private</option><option value="scheduled">Schedule public releases</option>
          <option value="unlisted">Unlisted</option><option value="public">Public immediately</option>
        </select></label>
        <label>Audience<select aria-label="Audience" value={audience} onChange={e=>choose(e.target.value)}>
          <option value="">Choose for this batch</option><option value="general">Not made for kids</option>
          <option value="kids">Made for kids</option>
        </select></label>
      </div>
      {scheduled && items.length > 1 && <>
        <div className="cw-fields">
          <label>First date<input type="date" value={start} onChange={e=>{day(e.target.value);adjust({});}}/></label>
          <label>Videos per day<select value={hours.length} onChange={e=>{
            times([['18:00'],['12:00','18:00'],['10:00','14:00','18:00'],['09:00','12:00','15:00','18:00']][Number(e.target.value)-1]);adjust({});
          }}>{[1,2,3,4].map(n=><option key={n}>{n}</option>)}</select></label>
          {hours.map((hour,i)=><label key={i}>Time {i+1}<input type="time" value={hour} onChange={e=>{
            times(hours.map((v,j)=>j===i?e.target.value:v));adjust({});
          }}/></label>)}
        </div>
        <small>{Intl.DateTimeFormat().resolvedOptions().timeZone} · Edit individual releases below. Changing the daily plan resets manual times.</small>
      </>}
      {scheduled && items.length === 1 && <small>Local release time · {Intl.DateTimeFormat().resolvedOptions().timeZone}</small>}
      <div className="cw-lineup">
        {items.map(item=>{
          const i=selected.indexOf(item);
          return <div key={item.id} className="cf-row cw-slot">
            <label>{items.length > 1 && <input type="checkbox" checked={i>=0} onChange={()=>exclude(old=>i<0?old.filter(id=>id!==item.id):[...old,item.id])}/>}
              <span>{item.title}<small>{[item.source_name,item.format,videoTime(item.duration)].filter(Boolean).join(' · ')}</small></span>
            </label>
            {scheduled && i>=0 && <input className="cw-time" type="datetime-local" aria-label={'Release '+item.title+' · '+item.source_name}
              value={dates[i]} onChange={e=>adjust({...changes,[item.id]:e.target.value})}/>}
            {!retry && <button onClick={()=>edit(item)}>Review again</button>}
          </div>;
        })}
      </div>
    </fieldset>
    {error && <div role="alert" className="cw-error">{error}</div>}
    {problem && <span className="cf-warn">{problem}</span>}
    {ready ? <div className="cw-confirm cw-stack">
      <b>{action} to {channel?.channel_title} · {audience==='kids'?'Made for kids':'Not made for kids'}</b>
      <span>{scheduled?'YouTube will receive the videos now and make them public at the times above.':
        visibility==='public'?'These videos will be public immediately.':visibility==='unlisted'?'Anyone with the link can watch.':'These uploads will stay private.'}</span>
      <div className="cf-row cf-wrap">
        <button className="cf-primary" disabled={sending} onClick={()=>void send()}><Upload size={14}/>{action}</button>
        <button disabled={sending} onClick={()=>confirm('')}>Back to settings</button>
      </div>
    </div> : <div className="cf-row cf-wrap">
      {channel?.connected?<button className="cf-primary" disabled={!!problem || !audience || sending} onClick={()=>confirm(signature)}>Review upload</button>:
        <button className="cf-primary" onClick={connect}>Set up YouTube</button>}
      <small>Only upload videos you have permission to share.</small>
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
