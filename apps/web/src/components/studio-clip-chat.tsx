'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { chatStyles, type ChatStyle, type ChatReplay, type Spec } from '@/lib/studio-clip-farm';
import { videoTime } from '@/lib/studio-video';

type Message = { time: number; author: string; text: string; platform: ChatStyle; color?: string };
type Snapshot = { entries: Message[]; version: string; recent_count: number; recent_twitch_count?: number; notice: string; skipped: number; emotes?: Record<string,string> };
type Emotes = ReadonlyMap<string,HTMLImageElement>;
type PanelProps = {
  source: string;
  value?: ChatReplay | null;
  set: (value: ChatReplay | null) => void;
  playhead?: number;
  jump?: (time: number) => void;
  panel?: boolean;
  start?: number;
  end?: number;
};
const colors = ['#c8aaff', '#78e1fb', '#ffad79', '#82edbb', '#fc95bf', '#ffe287'];
const looks = {
  twitch: ['Stream Chat', '#c5a3ff', '#18181be9'],
  youtube: ['Live chat', '#ff5252', '#101010ed'],
  kick: ['CHAT', '#53fc18', '#101318ee'],
  x: ['Live replies', '#48b2ff', '#04080eef'],
  tiktok: ['LIVE', '#ff4164', ''],
  instagram: ['Live', '#ff81b0', ''],
};
const endpoint = (id: string) => '/api/studio/video/sources/' + id + '/clip-chat';
const problem = (e: unknown) => e instanceof Error ? e.message : 'Chat could not be opened.';

// Decode the saved thumbnail once per image, including when several aliases share it.
// A new snapshot must never reuse another recording's channel-specific aliases.
function useEmotes(sources?: Snapshot['emotes']) {
  const [ready, setReady] = useState<{sources: Snapshot['emotes']; images: Emotes}>();
  useEffect(() => {
    if (!sources) { setReady(undefined); return; }
    let active = true;
    const cache = new Map<string,Promise<HTMLImageElement | undefined>>();
    const images = new Map<string,HTMLImageElement>();
    void Promise.all(Object.entries(sources).map(async ([code,src]) => {
      if (!code || typeof src !== 'string' || !src.startsWith('data:image/png;base64,')) return;
      let decoded = cache.get(src);
      if (!decoded) {
        const img = new Image();
        img.src = src;
        decoded = img.decode().then(() => img, () => undefined);
        cache.set(src,decoded);
      }
      const img = await decoded;
      if (img?.naturalWidth && img.naturalHeight) images.set(code,img);
    })).then(() => { if (active) setReady({sources,images}); });
    return () => { active = false; };
  },[sources]);
  return ready?.sources === sources ? ready?.images : undefined;
}

function messageParts(row:Message, emotes?:Emotes) {
  if (!emotes?.size || row.platform !== 'twitch') return [row.text];
  const parts: (string | {img:HTMLImageElement; code:string; width:number; height:number})[] = [];
  let start = 0;
  for (const token of row.text.matchAll(/\S+/gu)) {
    const img = emotes.get(token[0]);
    if (!img) continue;
    if (token.index > start) parts.push(row.text.slice(start,token.index));
    const scale = Math.min(24 / img.naturalHeight,72 / img.naturalWidth);
    parts.push({img,code:token[0],width:Math.max(1,Math.round(img.naturalWidth*scale)),
      height:Math.max(1,Math.round(img.naturalHeight*scale))});
    start = token.index + token[0].length;
  }
  if (start < row.text.length) parts.push(row.text.slice(start));
  return parts;
}

export function EmoteCount({images}: {images?: Emotes}) {
  if (!images?.size) return null;
  return <small>{images.size} 7TV {images.size === 1 ? 'emote' : 'emotes'} ready for replay</small>;
}

// Only keep the current feed in memory. The clip stores its immutable version, never the message text.
export function useReplay(source: string, version: string | undefined, open: boolean) {
  const [saved, save] = useState<{source:string; snapshot:Snapshot} | null>(null);
  const data = saved?.source === source ? saved.snapshot : null;
  const setData = (snapshot: Snapshot) => save({source, snapshot});
  const [error, fail] = useState('');
  const [loading, setLoading] = useState(false);
  const [retry, again] = useState(0);
  const needed = !!source && (!!version || open);
  useEffect(() => {
    const invalidate = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== source) return;
      save(null);
      again(n => n+1);
    };
    window.addEventListener('studio-chat-cleared',invalidate);
    return () => window.removeEventListener('studio-chat-cleared',invalidate);
  }, [source]);
  useEffect(() => {
    if (!needed || (version && data?.version === version)) {
      setLoading(false);
      fail('');
      return;
    }
    const ctl = new AbortController();
    fail('');
    setLoading(true);
    const suffix = version ? '?version=' + encodeURIComponent(version) : '';
    void api<Snapshot>(endpoint(source) + suffix, { cache:'no-store', signal:ctl.signal })
      .then((snapshot) => { if (!ctl.signal.aborted) save({source, snapshot}); })
      .catch((e) => { if (!ctl.signal.aborted) fail(problem(e)); })
      .finally(() => { if (!ctl.signal.aborted) setLoading(false); });
    return () => ctl.abort();
  }, [source, version, needed, retry]);
  const emotes = useEmotes(data?.emotes);
  return {data, emotes, setData, error, fail, loading, retry: () => { save(null); again(n => n+1); }};
}

// Binary search keeps scrubbing independent of stream length.
function after(rows: Message[], time: number) {
  let a=0, b=rows.length;
  while(a<b) {
    const mid=(a+b)>>>1;
    if(rows[mid].time<=time+1e-7) a=mid+1;
    else b=mid;
  }
  return a;
}

export function paintReplay(ctx:CanvasRenderingContext2D, spec:Spec, rows:Message[], time:number, emotes?:Emotes) {
  const opts=spec.chat;
  if (!opts) return;
  const w=ctx.canvas.width, h=ctx.canvas.height;
  const panel=spec.panels.find(p=>p.source==='chat');
  const when=spec.start+Math.floor((time-spec.start)*5+1e-7)/5-opts.offset;
  const end=after(rows,when), first=Math.max(end-opts.count,after(rows,when-opts.hold));
  if(first>=end) return;
  const [heading,accent,bg]=looks[opts.style] ?? looks.twitch;
  const height=52+opts.count*58;
  const scale=panel ? Math.min(panel.w*w/420,panel.h*h/height) : Math.min(1,w*.60/420,h*.65/height);
  const x=panel ? w*(panel.x+panel.w/2)-210*scale : opts.position.endsWith('left') ? 22 : w-22-420*scale;
  const y=panel ? h*(panel.y+panel.h/2)-height*scale/2 : opts.position.startsWith('top') ? 22 : h-22-height*scale;
  ctx.save();
  ctx.translate(x,y);
  ctx.scale(scale,scale);
  function rect(x:number,y:number,w:number,h:number,r:number,color:string){
    ctx.fillStyle=color; ctx.beginPath(); ctx.roundRect(x,y,w,h,r); ctx.fill();
  }
  function label(text:string, x:number, y:number, color:string, bold=true) {
    ctx.font=(bold ? 'bold 19px' : '18px')+' "Segoe UI", sans-serif';
    ctx.fillStyle=color;
    const limit=420-x-18;
    if(ctx.measureText(text).width>limit) {
      const letters=Array.from(text);
      let a=0, b=letters.length;
      while(a+1<b) {
        const mid=(a+b)>>>1;
        if(ctx.measureText(letters.slice(0,mid).join('')+'…').width<=limit) a=mid; else b=mid;
      }
      text=letters.slice(0,a).join('')+'…';
    }
    ctx.fillText(text,x,y);
  }
  if(bg){
    rect(0,0,420,height,opts.style==='kick'?3:15,bg);
    rect(0,41,420,2,0,'#ffffff34');
    if(opts.style==='kick') rect(0,0,5,height,0,accent);
    rect(17,16,10,10,5,accent);
    label(heading,36,28,'white');
  } else {
    rect(8,3,72,33,9,accent); label(heading,22,26,'white');
  }
  for(let index=first;index<end;index++){
    const row=rows[index], top=44+(index-first)*58;
    const author=opts.anonymous?'Viewer':row.author;
    const tone=(!opts.anonymous && row.color) || colors[Array.from(author).reduce((sum,c)=>sum+c.codePointAt(0)!,0)%colors.length];
    if(!bg) rect(3,top,414,55,opts.style==='tiktok'?25:12,'#060912c9');
    const icon=opts.style!=='twitch'&&opts.style!=='kick';
    if(icon){
      rect(11,top+7,40,40,20,bg?tone:accent);
      if(!bg) rect(14,top+10,34,34,17,tone);
      ctx.textAlign='center';
      label(Array.from(author)[0]?.toUpperCase()??'',31,top+33,'#17171a');
      ctx.textAlign='left';
    }
    if(opts.style==='x') rect(61,top+55,345,1,0,'#64758277');
    label(author,icon?61:17,top+21,opts.style==='kick'?accent:tone);
    let pen=icon?61:17;
    for (const part of messageParts(row,emotes)) {
      if (pen>=402) break;
      if (typeof part==='string') {
        label(part,pen,top+45,'white',false);
        pen+=ctx.measureText(part).width;
      } else if (pen+part.width<=402) {
        ctx.drawImage(part.img,pen,top+26+(24-part.height)/2,part.width,part.height);
        pen+=part.width;
      } else {
        if (pen<=384) label('…',pen,top+45,'white',false);
        break;
      }
    }
  }
  ctx.restore();
}

export function ChatSource({source,feed,active,twitchOnly=false,attach,onClear}:{
  source:string;
  feed:ReturnType<typeof useReplay>;
  active:boolean;
  twitchOnly?:boolean;
  attach:(snapshot:Snapshot,platform:ChatStyle)=>void;
  onClear:()=>void;
}) {
  const [kind,choose]=useState<'file'|'recent'|'replay'>('file');
  const [file,select]=useState<File|null>(null);
  const [style,selectStyle]=useState<ChatStyle>('twitch');
  const [sevenTV, loadSevenTV]=useState(false);
  const [url,link]=useState(''), [date,clock]=useState(''), [offset,shift]=useState(0);
  const [busy,working]=useState(false);
  const [confirmClear,confirm]=useState(false);
  const ref=useRef<AbortController|null>(null);
  useEffect(()=>()=>ref.current?.abort(),[]);
  const {data,error,fail,setData}=feed;

  const recent=twitchOnly?data?.recent_twitch_count:data?.recent_count;
  const recordingStart=<label>Recording start · local time<input type="datetime-local" step={1} value={date} onChange={e=>clock(e.target.value)}/></label>;
  async function clear() {
    if (busy || !confirmClear) return;
    const ctl = new AbortController();
    ref.current = ctl;
    working(true);
    fail('');
    try {
      await api<Snapshot>(endpoint(source), {method:'DELETE', signal:ctl.signal});
      if (ctl.signal.aborted) return;
      window.dispatchEvent(new CustomEvent('studio-chat-cleared',{detail:source}));
      onClear();
      confirm(false);
    } catch(e) {
      if (!ctl.signal.aborted) fail(problem(e));
    } finally {
      if (!ctl.signal.aborted) working(false);
    }
  }
  async function pull(){
    if(busy)return;
    const ctl=new AbortController();
    ref.current=ctl;
    working(true);fail('');
    try {
      if(kind==='file'&&(!file||file.size>16*1024*1024)) throw Error('Choose a chat file up to 16 MiB.');
      const body={kind, platform:style, ...(twitchOnly && {twitch_only:true}),
        ...(kind==='file' && style==='twitch' && sevenTV && {seven_tv:true}), offset, url:kind==='replay'?url.trim():'',
        start_time:date && kind!=='replay'?new Date(date).toISOString():'',
        content:kind==='file'?await file!.text():''};
      const result=await api<Snapshot>(endpoint(source),{method:'POST',body:JSON.stringify(body),signal:ctl.signal});
      if(ctl.signal.aborted) return;
      setData(result);
      attach(result,result.entries[0]?.platform??style);
      select(null);
      loadSevenTV(false);
    }catch(e){if(!ctl.signal.aborted)fail(problem(e));}
    finally{if(!ctl.signal.aborted)working(false);}
  }

  return <>
    {error && <div role="alert">{error} <button type="button" onClick={feed.retry}>Reload chat</button></div>}
    {feed.loading && <small role="status">Checking saved chat…</small>}
    <details key={active?'replace':'import'} open={!active && (twitchOnly || !data?.version)}>
      <summary>{active?'Change chat source':twitchOnly?'Twitch messages':'Add chat replay'}</summary>
      <small>{twitchOnly?'Use a timed Twitch export or recent Twitch messages saved in Yap!.':'Use timed messages even when chat was missing from the recording.'}</small>
      <label>Get messages from<select aria-label={twitchOnly?'Twitch chat source':undefined} value={kind} onChange={e=>choose(e.target.value as typeof kind)}>
        <option value="file">Chat export file</option>
        <option value="recent">Connected chat · {recent??0} recent</option>
        {!twitchOnly && <option value="replay">YouTube replay link</option>}
      </select></label>
      {kind==='file' && <>
        {!twitchOnly && <label>Source platform<select value={style} onChange={e=>selectStyle(e.target.value as ChatStyle)}>
          {Object.entries(chatStyles).map(([k,name])=><option key={k} value={k}>{name}</option>)}
        </select></label>}
        <input type="file" aria-label={twitchOnly?'Twitch chat file':'Chat export file'} accept=".json,.jsonl,.csv,.tsv,.txt"
          onChange={e=>select(e.target.files?.[0]??null)}/>
        <small>JSON, JSONL, CSV, TSV or TXT up to 16 MiB. Example<br/>[00:00:11] Kasia: Cześć!</small>
        {style==='twitch' && <>
          <label><input type="checkbox" checked={sevenTV} onChange={e=>loadSevenTV(e.target.checked)}/>Load 7TV emotes</label>
          {sevenTV && <small>Fetch public 7TV images for replay. Channel emotes need a Twitch channel ID in the file. Messages stay local.</small>}
        </>}
      </>}
      {kind==='recent' && <small>Only the recent messages still in Yap! are available. Use an export for the full stream.</small>}
      {kind==='recent' && !recent && !feed.loading && <button type="button" onClick={feed.retry}>Check for new messages</button>}
      {kind==='recent' && twitchOnly && <>
        {recordingStart}
        {!date && <small>Leave blank only if the first available message is at the start of the recording. It will be placed at 0:00.</small>}
      </>}
      {kind==='replay' && <label>Public replay URL<input type="url" value={url} placeholder="https://www.youtube.com/watch?v=…" onChange={e=>link(e.target.value)}/><small>Requires saved live chat. Fetches messages only.</small></label>}
      <details><summary>Match recording time</summary>
        {kind!=='replay' && !(kind==='recent' && twitchOnly) && recordingStart}
        <label>Import offset (seconds)<input type="number" step={.1} value={offset} onChange={e=>shift(+e.target.value)}/></label>
        <small>If your recording starts 60 seconds into the stream, enter −60. Messages outside the recording are skipped.</small>
      </details>
      <button className="cf-yes" disabled={busy||feed.loading||(kind==='file'&&!file)||(kind==='recent'&&!recent)||(kind==='replay'&&!url.trim())}
        onClick={()=>void pull()}>{busy?'Loading chat…':twitchOnly?(kind==='file'?'Import Twitch chat':'Pull Twitch chat'):kind==='file'?'Import chat':'Pull chat'}</button>
      {data?.version && (!confirmClear
        ? <button type="button" disabled={busy} onClick={()=>confirm(true)}>Clear saved chats</button>
        : <>
          <small role="alert">This deletes every saved chat for this recording. Before exporting affected clips again, attach chat or turn it off. Existing MP4s stay unchanged.</small>
          <div className="cf-row cf-wrap">
            <button type="button" disabled={busy} onClick={()=>confirm(false)}>Cancel</button>
            <button type="button" disabled={busy} onClick={()=>void clear()}>Delete all saved chats</button>
          </div>
        </>)}
    </details>
  </>;
}

export function ReplayPanel({ source,value,set,playhead,jump,panel,start=0,end=Infinity,feed }:PanelProps&{
  feed:ReturnType<typeof useReplay>
}) {
  const {data}=feed;
  const rows=data?.entries??[];
  const active=!!value && data?.version===value.version;
  const update=(patch:Partial<ChatReplay>)=>value && set({...value,...patch});
  function attach(snapshot:Snapshot,look:ChatStyle) {
    set({position:'bottom-left',count:4,hold:15,anonymous:false,...value,version:snapshot.version,style:look,offset:0});
  }
  const first=after(rows,start-(value?.offset??0)-.0001);
  const nearby=rows.slice(first,after(rows,end-(value?.offset??0)-.0001));
  const index=playhead===undefined?0:Math.max(0,after(nearby,playhead-(value?.offset??0))-1);
  return <div className="cf-replay">
    {value && <label><input type="checkbox" checked onChange={()=>set(null)}/>Show chat in export</label>}
    {!value && data?.version && <button onClick={()=>attach(data,data.entries[0]?.platform??'twitch')}>Use saved chat · {rows.length} messages</button>}
    {active && <>
      <div className="cf-chat-styles">
        {(Object.keys(chatStyles) as ChatStyle[]).map(k=>
          <button key={k} aria-pressed={value.style===k} onClick={()=>update({style:k})}>
            <i style={{background:looks[k][1]}}/>{chatStyles[k]}
          </button>)}
      </div>
      {panel ? <small>Replay fills the chat layer. Drag it in Layout.</small> :
        <label>Chat position<select value={value.position} onChange={e=>update({position:e.target.value as ChatReplay['position']})}>
          <option value="bottom-left">Bottom left</option><option value="bottom-right">Bottom right</option>
          <option value="top-left">Top left</option><option value="top-right">Top right</option>
        </select></label>}
      <div className="cf-row">
        <label>Rows<select value={value.count} onChange={e=>update({count:+e.target.value})}>
          {[2,3,4,5,6,7].map(n=><option key={n}>{n}</option>)}</select></label>
        <label>On screen<select value={value.hold} onChange={e=>update({hold:+e.target.value})}>
          {[5,10,15,30,60].map(n=><option value={n} key={n}>{n} s</option>)}</select></label>
        <label>Offset (s)<input aria-label="Chat offset in seconds" type="number" min={-14400} max={14400} step={.1} value={value.offset}
          onChange={e=>update({offset:Math.max(-14400,Math.min(14400,+e.target.value))})}/></label>
      </div>
      <label><input type="checkbox" checked={value.anonymous} onChange={e=>update({anonymous:e.target.checked})}/>Hide usernames</label>
      <small>Positive offsets delay chat. {rows.length} messages loaded{jump?' · '+nearby.length+' in this cut':''}.
        {data.skipped>0?' Skipped '+data.skipped+' outside this recording or unreadable.':''} {data.notice}</small>
      <EmoteCount images={feed.emotes}/>
      {jump && !nearby.length && <small role="status">No new messages here. Check the timing or try another cut.</small>}
      {jump && nearby.slice(index,index+3).map((m,i)=>
        <button className="cf-message" key={index+i} onClick={()=>jump(m.time+value.offset)}>
          <time>{videoTime(m.time+value.offset)}</time>
          <span title={m.text}>{messageParts(m,feed.emotes).map((part,n)=>typeof part==='string'?part:
            <img key={n} src={part.img.src} width={part.width} height={part.height} alt={part.code}
              style={{display:'inline-block',verticalAlign:'middle'}}/>)}</span>
        </button>)}
    </>}
    <ChatSource source={source} feed={feed} active={active} attach={attach} onClear={()=>set(null)}/>
  </div>;
}
