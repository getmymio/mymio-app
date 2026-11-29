'use client';

import {useCallback,useEffect,useRef,useState} from 'react';
import {padError,padId,type PadCommand,type PadState} from './launchpad-types';

type Pending={timer:ReturnType<typeof setTimeout>;complete:(v:unknown)=>void;fail:(err:Error)=>void};
export type PadNetwork={enabled:boolean;urls:string[];friendly_url?:string|null;friendly_notice?:string|null;port:number;pair_code?:string;pair_expires_at?:string;paired_devices:number;addresses:string[];address?:string|null;error?:string|null;pair_role?:'operator'|'moderator'};
export async function padRequest<T>(path:string,body?:object,method='POST'):Promise<T>{
  const response=await fetch('/api/launchpad/'+path,{method:body?method:'GET',credentials:'same-origin',cache:'no-store',headers:body?{'Content-Type':'application/json','X-Mymio-Launchpad':'1'}:undefined,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(12000)});
  const result=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(typeof result?.detail==='string'?result.detail:typeof result?.error==='string'?result.error:'Launchpad could not complete this request.');
  return result as T;
}
export function useLaunchpadConnection(){
  const [state,setState]=useState<PadState|null>(null),[connection,setConnection]=useState<'connecting'|'ready'|'offline'|'pair'>('connecting');
  const [remote,setRemote]=useState<boolean|null>(null),[retry,setRetry]=useState(0);
  const [role,setRole]=useState<'operator'|'moderator'>('operator');
  const socket=useRef<WebSocket|null>(null),pending=useRef(new Map<string,Pending>());
  const reconnect=useCallback(()=>setRetry(i=>i+1),[]);
  useEffect(()=>{
    let cancelled=false,pairedRequired=false,timer:ReturnType<typeof setTimeout>,tries=0;
    function rejectPending(){
      for(const item of pending.current.values()){clearTimeout(item.timer);item.fail(new Error('Connection interrupted. Check the board or queue before trying again.'));}
      pending.current.clear();
    }
    function open(){
      if(cancelled||pairedRequired)return;
      const scheme=location.protocol==='https:'?'wss:':'ws:';
      const ws=new WebSocket(scheme+'//'+location.host+'/ws/launchpad');socket.current=ws;
      ws.onmessage=event=>{
        if(cancelled||ws!==socket.current)return;
        let msg;try{msg=JSON.parse(event.data);}catch{return;}
        if(msg.type==='state'&&msg.state){setState(msg.state);setConnection('ready');tries=0;}
        if(msg.type==='pair_required'){pairedRequired=true;setRemote(true);setState(null);setConnection('pair');}
        if(msg.type==='reply'){
          const item=pending.current.get(msg.id);
          if(item){clearTimeout(item.timer);pending.current.delete(msg.id);if(msg.ok)item.complete(msg.result??{});else item.fail(new Error(typeof msg.error==='string'?msg.error:'Launchpad could not run this command.'));}
        }
      };
      ws.onclose=event=>{
        if(cancelled)return;
        rejectPending();socket.current=null;
        if(pairedRequired||event.code===4401){pairedRequired=true;setState(null);setRemote(true);setConnection('pair');return;}
        setConnection('offline');timer=setTimeout(open,Math.min(12000,1000*2**Math.min(tries++,4)));
      };
      ws.onerror=()=>ws.close();
    }
    setConnection('connecting');
    padRequest<{remote:boolean;paired:boolean;role?:'moderator'}>('access').then(access=>{
      if(cancelled)return;setRemote(access.remote);setRole(access.role??'operator');
      if(access.remote&&!access.paired){pairedRequired=true;setState(null);setConnection('pair');}else open();
    }).catch(()=>{if(!cancelled)open();});
    return()=>{cancelled=true;clearTimeout(timer);const ws=socket.current;socket.current=null;if(ws)ws.close();rejectPending();};
  },[retry]);
  const command=useCallback<PadCommand>((op,data)=>{
    const ws=socket.current;
    if(!ws||ws.readyState!==WebSocket.OPEN)return Promise.reject(new Error('Reconnect the board before running this action.'));
    const id=padId();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.current.delete(id);reject(new Error('Mymio has not confirmed the action. Check recent activity before trying again.'));},90000);
      pending.current.set(id,{timer,complete:v=>resolve(v as never),fail:reject});
      try{ws.send(JSON.stringify({type:'command',id,op,data}));}catch(err){clearTimeout(timer);pending.current.delete(id);reject(new Error(padError(err)));}
    });
  },[]);
  return {state,remote,role,connection,command,reconnect};
}
