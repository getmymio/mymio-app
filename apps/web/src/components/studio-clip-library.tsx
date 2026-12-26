'use client';
import { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronLeft, ChevronRight, Download, Film, Link2, Play, Search } from 'lucide-react';
import { api, mediaUrl } from '@/lib/api';
import { videoTime, type VideoSource } from '@/lib/studio-video';

type RecordInfo = {id:string; title:string; duration:number; created_at:string};
type Render = RecordInfo & {source_name:string; format:string; mp4_url:string; srt_url:string|null};
type TwitchClip = RecordInfo & {source_id:string; channel:string; creator:string; views:number; download_url:string; exported:boolean};
export type LibraryStart = {channel?:string; message?:string; warning?:string};
const root = '/api/studio/video';
const pageSize = 20;
const date = new Intl.DateTimeFormat(undefined, {dateStyle:'medium',timeStyle:'short'});

type Props = {
  start: LibraryStart;
  back: () => void;
  open: (source: VideoSource) => void;
  twitch: (channel?:string) => void;
  addToWeek: (id:string) => void;
};

export function ClipLibrary({start, back, open, twitch, addToWeek}:Props) {
  const [originals, select] = useState(!!start.channel);
  const [search, find] = useState(start.channel ?? '');
  const [offset, move] = useState(0);
  const [selected, preview] = useState('');
  const [result, show] = useState<{rows:(Render|TwitchClip)[];total:number}|null>(null);
  const [error, fail] = useState('');
  const [retry, refresh] = useState(0);
  const [opening, load] = useState(false);

  useEffect(()=>{
    const controller = new AbortController();
    const {signal} = controller;
    show(null);
    fail('');
    preview('');
    const query = new URLSearchParams({q:search.trim(),offset:String(offset),limit:String(pageSize)});
    const timer = window.setTimeout(async ()=>{
      try {
        const data = await api<{clips?:TwitchClip[];exports?:Render[];total:number}>(
          root + (originals ? '/clip-twitch/clips?' : '/clip-exports?') + query,
          {signal, cache:'no-store'}
        );
        if (signal.aborted) return;
        const rows = originals ? data.clips : data.exports;
        if (!Array.isArray(rows)) throw Error('Reopen Yap! after updating to view your saved clips.');
        if (offset && !rows.length) move(0);
        else show({rows,total:data.total});
      } catch(e) {
        if (!signal.aborted) fail(e instanceof Error ? e.message : 'Could not load saved clips.');
      }
    },search ? 200 : 0);
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[search,offset,originals,retry]);

  async function review(id:string) {
    load(true);
    try { open(await api<VideoSource>(root+'/sources/'+id,{cache:'no-store'})); }
    catch(e) { fail(e instanceof Error ? e.message : 'The recording could not be opened.'); }
    finally { load(false); }
  }
  function filter(value:string) {find(value);move(0);}
  return <section className="cf-library" aria-label="Saved clips">
    <header className="cf-row cf-between cf-wrap">
      <div className="cf-row">
        <button onClick={back}><ArrowLeft size={15}/>Back</button>
        <h3>Saved clips</h3>
      </div>
      <button onClick={()=>twitch(originals ? start.channel : undefined)}><Link2 size={15}/>Import from Twitch</button>
    </header>
    <div className="cf-row cf-between cf-wrap">
      <div className="cf-row" role="group" aria-label="Clip library">
        <button aria-pressed={!originals} onClick={()=>{select(false);filter('');}}>Export history</button>
        <button aria-pressed={originals} onClick={()=>{select(true);filter('');}}>Twitch originals</button>
      </div>
      <label className="cf-library-search">
        <Search size={15}/>
        <input type="search" aria-label="Search saved clips" value={search} maxLength={200}
          placeholder={originals?'Title, channel or creator':'Title or recording'} onChange={e=>filter(e.target.value)}/>
      </label>
    </div>
    {originals && start.message && <div className="cf-library-message" role="status">
      <b>{start.message}</b>
      {start.warning && <p className="cf-warn">{start.warning} Use Import from Twitch to retry. Saved clips will be skipped.</p>}
    </div>}
    {error ? <div role="alert" className="cf-row cf-error">{error}
      <button onClick={()=>refresh(n=>n+1)}>Check again</button></div>
      : !result ? <p role="status">Checking saved clips…</p>
      : !result.total ? <div className="cf-library-empty" role="status">
        <Film size={28}/>
        {search ? <><b>No matches for “{search}”</b><button onClick={()=>filter('')}>Clear search</button></> :
          originals ? <><h3>No Twitch clips yet</h3><p>Paste a channel’s clips link to save its public clips here.</p></> :
          <><h3>No exports yet</h3><p>Accept a cut in Review, then render it in Exports. Every finished version stays here.</p></>}
      </div> : <>
      <div className="cf-scroll cf-library-list">
        {result.rows.map(item=>{
          const raw = 'source_id' in item && 'download_url' in item;
          const url = mediaUrl(raw ? item.download_url : item.mp4_url);
          const active = selected===item.id;
          const timestamp = new Date(item.created_at);
          return <article key={item.id}>
            <div className="cf-row cf-wrap">
              <button aria-label={'Preview '+item.title} aria-expanded={active} onClick={()=>preview(active?'':item.id)}>
                <Play size={14}/>{videoTime(item.duration)}
              </button>
              <div className="cf-library-info">
                <b>{item.title}</b>
                <small>{raw ? [item.channel,item.creator && 'Clipped by '+item.creator,item.views.toLocaleString()+' views'].filter(Boolean).join(' · ')
                  : item.source_name+' · '+item.format}{Number.isFinite(+timestamp) && ' · '+date.format(timestamp)}</small>
              </div>
              {raw && item.exported && <span className="cf-row"><Check size={14}/>Exported</span>}
              {raw && <button disabled={opening} onClick={()=>void review(item.source_id)}>Review</button>}
              {!raw && <button onClick={()=>addToWeek(item.id)}>Add to week</button>}
              {!raw && item.srt_url && <a href={mediaUrl(item.srt_url)} download>SRT</a>}
              <a href={url} download><Download size={14}/>{raw?'Original MP4':'MP4'}</a>
            </div>
            {active && <video aria-label={item.title} src={url} controls autoPlay playsInline/>}
          </article>;
        })}
      </div>
      <footer className="cf-row cf-between">
        <small role="status">{offset+1}–{offset+result.rows.length} of {result.total.toLocaleString()} · Saved on this computer</small>
        <div className="cf-row">
          <button disabled={!offset} onClick={()=>move(offset-pageSize)}><ChevronLeft size={14}/>Previous</button>
          <button disabled={offset+pageSize>=result.total} onClick={()=>move(offset+pageSize)}>Next<ChevronRight size={14}/></button>
        </div>
      </footer>
    </>}
  </section>;
}
