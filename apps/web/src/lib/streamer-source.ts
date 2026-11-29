import {useCallback, useEffect, useRef, useState} from 'react';
import {API, api} from './api';

type Pairing = {enabled:boolean; source_token:string|null};
const changeKey='mymio:live:source-change:'+API;

/** The checklist and the copied OBS URL must refer to the same confirmed source. */
export function useStreamerSource(online:boolean) {
  const [source,setSource] = useState<Pairing|null>(null);
  const [pending,setPending] = useState<boolean|'read'|null>(null);
  const [error,setError] = useState('');
  const current = useRef<AbortController|null>(null);
  const refreshAfterRequest=useRef(false);
  const request = useCallback(async function perform(enabled?:boolean){
    if(!online)return;
    current.current?.abort();
    const controller = new AbortController();
    current.current=controller;
    setError(''); setPending(enabled??'read');
    const timeout=setTimeout(()=>controller.abort(),8000);
    try{
      const result=await api<Pairing>('/api/live/playback/source',{
        method:enabled===undefined?'GET':'PUT', body:enabled===undefined?undefined:JSON.stringify({enabled}),
        signal:controller.signal, cache:'no-store',
      });
      if(typeof result.enabled!=='boolean'||(result.enabled&&!/^[a-f0-9]{48}$/.test(result.source_token??'')))throw new Error('Heart returned an incomplete OBS source.');
      if(current.current===controller){
        setSource(result);
        if(enabled!==undefined){
          try{localStorage.setItem(changeKey,crypto.randomUUID());}catch{/* Other tabs recheck on their next visit. */}
        }
      }
    }catch(cause){
      if(current.current===controller){
        setSource(null);
        setError(controller.signal.aborted?'Checking the OBS source timed out.':cause instanceof Error?cause.message:'The OBS source could not be checked.');
      }
    }finally{
      clearTimeout(timeout);
      if(current.current===controller){
        current.current=null;setPending(null);
        if(refreshAfterRequest.current){refreshAfterRequest.current=false;void perform();}
      }
    }
  },[online]);
  useEffect(()=>{
    if(online)void request();
    else {setSource(null);setPending(null);setError('');}
    const changed=(event:StorageEvent)=>{
      if(!online||event.key!==changeKey)return;
      if(current.current)refreshAfterRequest.current=true;
      else void request();
    };
    window.addEventListener('storage',changed);
    return ()=>{window.removeEventListener('storage',changed);current.current?.abort();current.current=null;refreshAfterRequest.current=false;};
  },[online,request]);
  return {source,ready:online&&source!==null&&pending===null,pending,error,request};
}
