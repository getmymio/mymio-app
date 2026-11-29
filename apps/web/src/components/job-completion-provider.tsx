'use client';
import {createContext,useContext,useEffect,useMemo,useCallback,useSyncExternalStore,type ReactNode} from 'react';
import type {Operation} from '@/lib/observability';

function completionStore(acquire:()=>()=>void){
  let completed=new Map<string,string>();
  const listeners=new Set<()=>void>();
  return {
    acquire,
    subscribe(listener:()=>void){listeners.add(listener);return()=>{listeners.delete(listener);};},
    snapshot(id:string){return completed.get(id)??'';},
    publish(operations:Operation[]){
      const next=new Map(operations.filter(item=>item.id.startsWith('job:')&&['complete','completed','failed','cancelled'].includes(item.status)).map(item=>[item.id,`${item.id}:${item.status}`]));
      if(next.size===completed.size&&[...next].every(([id,value])=>completed.get(id)===value))return;
      completed=next;for(const listener of listeners)listener();
    },
  };
}
const Completions=createContext<ReturnType<typeof completionStore>|null>(null);
const serverSnapshot=()=>'';

/** Job consumers subscribe to their own terminal signal, not every log line. */
export function JobCompletionProvider({operations,acquire,children}:{operations:Operation[];acquire:()=>()=>void;children:ReactNode}){
  const store=useMemo(()=>completionStore(acquire),[acquire]);
  useEffect(()=>store.publish(operations),[store,operations]);
  return <Completions.Provider value={store}>{children}</Completions.Provider>;
}

export function useJobCompletion(jobId:string|null|undefined,active:boolean):string{
  const store=useContext(Completions);
  if(!store)throw new Error('Task completion requires the workspace provider.');
  useEffect(()=>active&&jobId?store.acquire():undefined,[active,jobId,store]);
  const subscribe=useCallback((listener:()=>void)=>active&&jobId?store.subscribe(listener):()=>{},[active,jobId,store]);
  const snapshot=useCallback(()=>active&&jobId?store.snapshot(`job:${jobId}`):'',[active,jobId,store]);
  return useSyncExternalStore(subscribe,snapshot,serverSnapshot);
}
