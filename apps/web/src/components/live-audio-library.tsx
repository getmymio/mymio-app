'use client';

import {useEffect,useState} from 'react';
import {api,mediaUrl} from '@/lib/api';

type Clip={id:string;kept:boolean;sender:string;created_at:string;audio_url:string};
type Page={items:Clip[];has_more:boolean};

export function LiveAudioLibrary(){
  const [offset,setOffset]=useState(0),[revision,setRevision]=useState(0),[page,setPage]=useState<Page|null>(null);
  const [error,setError]=useState(''),[busy,setBusy]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();setPage(null);setError('');
    api<Page>(`/api/live/audio-library?offset=${offset}`,{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted)setPage(value);
    }).catch(failure=>{if(!controller.signal.aborted)setError(failure.message);});
    return()=>controller.abort();
  },[offset,revision]);
  async function toggle(clip:Clip){
    setBusy(true);setError('');
    try{
      const saved=await api<Clip>(`/api/live/audio-library/${encodeURIComponent(clip.id)}`,{method:'PUT',body:JSON.stringify({kept:!clip.kept})});
      setPage(current=>current&&({...current,items:current.items.map(item=>item.id===saved.id?saved:item)}));
    }catch(failure){setError(failure instanceof Error?failure.message:'Could not save this choice.');}
    finally{setBusy(false);}
  }
  return <section className="live-form-fields" aria-label="Generated Live audio"><h3>Generated Live audio</h3>
    <p>Keep a recording here to protect it from automatic cleanup. You can also download a WAV.</p>
    {error&&<p role="alert">{error} <button className="text-button" type="button" onClick={()=>setRevision(v=>v+1)}>Refresh recordings</button></p>}
    {!page&&!error&&<p role="status">Loading recordings…</p>}
    {page&&!page.items.length&&<p>Newly generated alert recordings appear here after delivery.</p>}
    {page?.items.map(clip=><article key={clip.id}><strong>{clip.sender||'Live alert'}</strong> · <time dateTime={clip.created_at}>{new Date(clip.created_at).toLocaleString()}</time>
      <audio controls preload="none" aria-label={`Alert from ${clip.sender||'stream'}`} src={mediaUrl(clip.audio_url)}/>
      <button type="button" className="button small" aria-pressed={clip.kept} disabled={busy} onClick={()=>void toggle(clip)}>{clip.kept?'Kept · release recording':'Keep recording'}</button>{' '}
      <a href={mediaUrl(clip.audio_url)} download>Download WAV</a></article>)}
    <div>{offset>0&&<button type="button" className="button" disabled={busy} onClick={()=>setOffset(n=>Math.max(0,n-20))}>Previous recordings</button>}
    {page?.has_more&&<button type="button" className="button" disabled={busy} onClick={()=>setOffset(n=>n+20)}>Older recordings</button>}</div>
  </section>;
}
