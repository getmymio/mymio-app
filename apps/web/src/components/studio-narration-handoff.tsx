'use client';

import {useEffect, useRef, useState} from 'react';
import {mediaUrl} from '@/lib/api';

export type StudioNarrationVideo = {url:string; name:string; script?:string;localFile?:File};
const limit = 250 * 1024 * 1024;
const tooLarge = 'This edit exceeds the 250 MB Voiceover limit. Export a shorter cut, or compress the MP4 and attach the smaller file.';
const trustedRender = /^\/api\/studio\/video\/exports\/[a-f0-9]{32}\/(?:video|vertical)$/;

async function readFinishedEdit(edit:StudioNarrationVideo, signal:AbortSignal, progress:(bytes:number,total:number)=>void) {
  if(edit.localFile instanceof File&&edit.localFile.type.startsWith('video/mp4')&&edit.localFile.size>0){
    if(edit.localFile.size>limit)throw new Error(tooLarge);
    return edit.localFile;
  }
  if (!trustedRender.test(edit.url)) throw new Error('Open a finished MP4 from the video editor.');
  const response = await fetch(mediaUrl(edit.url), {signal,redirect:'error',cache:'no-store'});
  if (!response.ok) throw new Error(response.status===404 ? 'The finished MP4 is no longer on this computer. Export it again in the video editor.' : 'Heart could not open this MP4. Check the local engine and retry.');
  const mime=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (mime && !['video/mp4','application/octet-stream'].includes(mime)) {
    await response.body?.cancel();
    throw new Error('Heart returned a different file type. Export the MP4 again in the video editor.');
  }
  if (!response.body) throw new Error('The MP4 contains no readable video data.');
  const total = Number(response.headers.get('content-length')) || 0;
  if (total>limit) {await response.body.cancel(); throw new Error(tooLarge);}
  // Stream into a browser-backed Blob. Also enforce the limit for chunked responses.
  let bytes = 0, lastUpdate = -Infinity;
  const monitored = response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
    transform(chunk,stream) {
      bytes += chunk.byteLength;
      if(bytes>limit) throw new Error(tooLarge);
      const now = performance.now();
      if (now-lastUpdate>=120) {lastUpdate=now;progress(bytes,total);}
      stream.enqueue(chunk);
    },
  }),{signal});
  const blob=await new Response(monitored).blob();
  if (!blob.size || (total>0 && blob.size!==total)) throw new Error('The MP4 transfer ended early. Retry the attachment.');
  return new File([blob],edit.name,{type:'video/mp4'});
}

type Props = {edit:StudioNarrationVideo; existing:File|null; onAttach:(file:File,expected:File|null)=>void; onDismiss:()=>void; onPick:()=>void};
export function StudioNarrationHandoff({edit,existing,onAttach,onDismiss,onPick}:Props) {
  const [accepted,setAccepted]=useState<File|null|undefined>(()=>existing ? undefined : null);
  const [attempt,setAttempt]=useState(0),[error,setError]=useState(''),[counts,setCounts]=useState({bytes:0,total:0});
  const attach=useRef(onAttach);
  useEffect(()=>{attach.current=onAttach;},[onAttach]);
  const approved = existing===accepted;
  useEffect(()=>{
    if (!approved) return;
    const controller=new AbortController();
    setError('');setCounts({bytes:0,total:0});
    async function transfer() {
      try {
        const file=await readFinishedEdit(edit,controller.signal,(bytes,total)=>{
          if(!controller.signal.aborted)setCounts({bytes,total});
        });
        if(!controller.signal.aborted)attach.current(file,existing);
      } catch(e) {
        if(controller.signal.aborted)return;
        setError(e instanceof TypeError ? 'Heart could not transfer the MP4. Retry, or download it and attach the file.'
          : e instanceof Error ? e.message : 'The edit could not be attached.');
      }
    }
    // An immediately discarded mount must not start a second MP4 transfer.
    const start=window.setTimeout(transfer,0);
    return ()=>{window.clearTimeout(start);controller.abort();};
  },[approved,edit,attempt,existing]);
  return <section className="studio-handoff" aria-label="Attach the finished video edit">
    <strong>{!approved ? 'Replace the video attached to this voiceover?' : error ? 'The video still needs attaching' : 'Attaching your finished edit'}</strong>
    {!approved ? <><p>Use {edit.name} in place of {existing?.name}. Your script and voice settings stay in this project.</p><footer>
      <button className="button" onClick={onDismiss}>Keep current video</button>
      <button className="button primary" onClick={()=>setAccepted(existing)}>Replace with finished edit</button></footer></> :
    error ? <><p role="alert">{error}</p><footer>
      <button className="button" onClick={()=>setAttempt(n=>n+1)}>Retry attachment</button>
      {trustedRender.test(edit.url)&&<a className="button" download={edit.name} href={mediaUrl(edit.url)}>Download MP4</a>}
      <button className="button" onClick={onPick}>Attach a saved file</button><button className="text-button" onClick={onDismiss}>Dismiss</button>
    </footer></> : <><p role="status">{edit.name}{counts.bytes>0&&' · '+(counts.bytes/1024/1024).toFixed(1)+' MB read'}</p>
      <progress aria-label="MP4 transfer" max={counts.total||1} value={counts.total?counts.bytes:undefined}/>
      <footer><button className="button" onClick={onDismiss}>Cancel attachment</button></footer></>}
  </section>;
}
