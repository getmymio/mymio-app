import {api} from './api';

/** Bound optional stream-control reads and saves; never retry mutations. */
export async function streamControlApi<T>(path:string,init:RequestInit={}){
  const controller=new AbortController();let expired=false;
  const cancel=()=>controller.abort();init.signal?.addEventListener('abort',cancel,{once:true});
  if(init.signal?.aborted)controller.abort();
  const timer=setTimeout(()=>{expired=true;controller.abort();},10000);
  try{return await api<T>(path,{...init,signal:controller.signal});}
  catch(error){if(expired)throw new Error(init.method&&init.method!=='GET'?'Heart did not confirm the change in time. Reload saved settings before trying again; your draft is kept.':'Heart did not respond in time. Close and reopen this dialog to retry.');throw error;}
  finally{clearTimeout(timer);init.signal?.removeEventListener('abort',cancel);}
}
