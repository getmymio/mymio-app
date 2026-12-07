'use client';
import {createContext,useCallback,useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import dynamic from 'next/dynamic';
import {Terminal} from 'lucide-react';
import {JobCompletionProvider} from './job-completion-provider';
import './observability-drawer.css';
import {api,heartOrigin,mediaUrl} from '@/lib/api';
import {LIVE_LOG_LIMIT,browserErrorReport,logEvent,logSettings,logSocketUrl,logSocketRetry,mergeLogs,operation,takeBrowserErrorBudget,type LogEvent,type LogSettings,type Operation} from '@/lib/observability';

type Connection='idle'|'connecting'|'live'|'reconnecting'|'stopped'|'offline';
type StreamMode='logs'|'operations';
type Context={settings:LogSettings|null;settingsLoading:boolean;settingsError:string;loadSettings:()=>Promise<void>;saveSettings:(value:LogSettings)=>Promise<void>;online:boolean;
  events:LogEvent[];operations:Operation[];connection:Connection;gap:string;clearGap:()=>void;acquire:(mode?:StreamMode)=>()=>void;reconnect:()=>void;drawerOpen:boolean;setDrawerOpen:(open:boolean)=>void};
const Logs=createContext<Context|null>(null);
// Page workspaces remount on navigation. Remember only the drawer preference in
// this browser tab's module memory; never persist it or alter saved settings.
let rememberedDrawerOpen=false;
export function useObservability(){const context=useContext(Logs);if(!context)throw new Error('Observability requires its workspace provider.');return context;}
export function useLogStream(active:boolean){const {acquire}=useObservability();useEffect(()=>active?acquire():undefined,[active,acquire]);}
export function useOperationStream(active:boolean){const {acquire}=useObservability();useEffect(()=>active?acquire('operations'):undefined,[active,acquire]);}
const LiveLogFooter=dynamic(()=>import('./observability-footer').then(module=>module.ObservabilityFooter),{ssr:false});
export function ObservabilityFooterSlot(){const {settings}=useObservability();return settings?.show_live_logs?<LiveLogFooter/>:null;}
export function ObservabilityToggle(){const {settings,drawerOpen,setDrawerOpen}=useObservability();return settings?.show_live_logs?<button className="icon-button observability-top-toggle" aria-label={drawerOpen?'Close live log viewer':'Open live log viewer'} title="Live log viewer" aria-expanded={drawerOpen} aria-controls="live-log-drawer" onClick={()=>setDrawerOpen(!drawerOpen)}><Terminal size={16}/></button>:null;}

export function ObservabilityProvider({online,children}:{online:boolean;children:ReactNode}){
  const [settings,setSettings]=useState<LogSettings|null>(null),[settingsLoading,setSettingsLoading]=useState(false),[settingsError,setSettingsError]=useState('');
  const [events,setEvents]=useState<LogEvent[]>([]),[operations,setOperations]=useState<Operation[]>([]),[connection,setConnection]=useState<Connection>('idle'),[gap,setGap]=useState('');
  const [demand,setDemand]=useState<StreamMode|null>(null),[retry,setRetry]=useState(0),[visible,setVisible]=useState(true);
  const [drawerOpen,updateDrawerOpen]=useState(false);
  const setDrawerOpen=useCallback((open:boolean)=>{rememberedDrawerOpen=open;updateDrawerOpen(open);},[]);
  const mounted=useRef(true),loaded=useRef(false),settingsRequest=useRef<AbortController|null>(null),saveRequest=useRef<AbortController|null>(null),lastId=useRef(0),leases=useRef(new Map<symbol,StreamMode>());
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;settingsRequest.current?.abort();saveRequest.current?.abort();leases.current.clear();};},[]);
  useEffect(()=>{const changed=()=>setVisible(!document.hidden);changed();document.addEventListener('visibilitychange',changed);return()=>document.removeEventListener('visibilitychange',changed);},[]);
  useEffect(()=>{
    const timestamps:number[]=[],requests=new Set<AbortController>();
    const report=(kind:'browser_error'|'unhandled_rejection',error:unknown)=>{
      if(!takeBrowserErrorBudget(timestamps,performance.now()))return;
      const controller=new AbortController();requests.add(controller);const timer=setTimeout(()=>controller.abort(),3000);
      // Send a count and a validated exception type only. Never forward the
      // browser message, stack, URL, rejected value or console output.
      void fetch(mediaUrl('/api/observability/client'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(browserErrorReport(kind,error)),signal:controller.signal})
        .catch(()=>{}).finally(()=>{clearTimeout(timer);requests.delete(controller);});
    };
    const error=(event:ErrorEvent)=>report('browser_error',event.error);
    const rejection=(event:PromiseRejectionEvent)=>report('unhandled_rejection',event.reason);
    window.addEventListener('error',error);window.addEventListener('unhandledrejection',rejection);
    return()=>{window.removeEventListener('error',error);window.removeEventListener('unhandledrejection',rejection);requests.forEach(controller=>controller.abort());};
  },[]);
  const loadSettings=useCallback(async()=>{
    settingsRequest.current?.abort();const controller=new AbortController();settingsRequest.current=controller;
    if(mounted.current){setSettingsLoading(true);setSettingsError('');}
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},8000);
    try{const raw=await api<unknown>('/api/observability/settings',{signal:controller.signal});const value=logSettings(raw);
      if(!value)throw new Error('Heart returned incomplete logging preferences. Refresh before saving.');
      if(mounted.current&&!controller.signal.aborted){setSettings(value);setDrawerOpen(value.show_live_logs&&rememberedDrawerOpen);loaded.current=true;}
    }catch(error){if(mounted.current&&(!controller.signal.aborted||expired)){loaded.current=true;setSettingsError(expired?'Logging preferences timed out. Refresh to retry.':error instanceof Error?error.message:'Logging preferences could not load.');}}
    finally{clearTimeout(timer);if(mounted.current&&settingsRequest.current===controller){setSettingsLoading(false);settingsRequest.current=null;}}
  },[setDrawerOpen]);
  useEffect(()=>{if(online&&!loaded.current&&!settingsRequest.current)void loadSettings();},[online,loadSettings]);
  const saveSettings=useCallback(async(value:LogSettings)=>{
    const controller=new AbortController();saveRequest.current=controller;let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},8000);
    try{const raw=await api<unknown>('/api/observability/settings',{method:'PUT',body:JSON.stringify(value),signal:controller.signal});const confirmed=logSettings(raw);
      if(!confirmed)throw new Error('Heart did not confirm the logging preferences. Refresh before trying again.');
      if(mounted.current){setSettings(confirmed);if(!confirmed.show_live_logs)setDrawerOpen(false);loaded.current=true;setSettingsError('');}
    }catch(error){if(expired)throw new Error('Heart did not confirm logging preferences in time. Refresh logging preferences before trying again.');throw error;}
    finally{clearTimeout(timer);if(saveRequest.current===controller)saveRequest.current=null;}
  },[setDrawerOpen]);
  const acquire=useCallback((mode:StreamMode='logs')=>{
    const id=Symbol('observability-stream');
    const sync=()=>{
      if(!mounted.current)return;
      const wantsLogs=[...leases.current.values()].includes('logs');
      setDemand(wantsLogs?'logs':leases.current.size?'operations':null);
    };
    leases.current.set(id,mode);sync();
    return()=>{leases.current.delete(id);sync();};
  },[]);
  const acquireOperationUpdates=useCallback(()=>acquire('operations'),[acquire]);
  const reconnect=useCallback(()=>setRetry(value=>value+1),[]);
  const clearGap=useCallback(()=>setGap(''),[]);
  const stream=demand??(settings?.show_live_logs?'operations':null);
  useEffect(()=>{
    if(!stream){setConnection('idle');return;}
    if(!online){setConnection('offline');return;}
    if(!visible){setConnection('idle');return;}
    let closed=false,attempt=0,socket:WebSocket|null=null,timer:ReturnType<typeof setTimeout>|undefined,stable:ReturnType<typeof setTimeout>|undefined;
    const connect=()=>{
      if(closed)return;setConnection(attempt?'reconnecting':'connecting');
      try{socket=new WebSocket(logSocketUrl(heartOrigin(),lastId.current,stream));}catch{setConnection('stopped');return;}
      const current=socket;
      current.onopen=()=>{if(closed)return;setConnection('live');stable=setTimeout(()=>{attempt=0;},10000);};
      current.onmessage=event=>{
        if(closed||current!==socket)return;
        let packet:{type?:string;data?:unknown};try{packet=JSON.parse(event.data);}catch{return;}
        if(!packet||typeof packet!=='object')return;
        if(packet.type==='log'&&stream==='logs'){const value=logEvent(packet.data);if(value){lastId.current=Math.max(lastId.current,value.id);setEvents(rows=>mergeLogs(rows,[value],LIVE_LOG_LIMIT));}}
        else if(packet.type==='operation'){const value=operation(packet.data);if(value)setOperations(rows=>[value,...rows.filter(row=>row.id!==value.id)].slice(0,64));}
        else if(packet.type==='operations'){const raw=packet.data;const list=raw&&typeof raw==='object'&&'operations' in raw?(raw as {operations:unknown}).operations:null;
          if(Array.isArray(list))setOperations(list.map(operation).filter((row):row is Operation=>row!==null).slice(0,64));}
        else if(packet.type==='gap'&&stream==='logs'){const raw=packet.data;if(!raw||typeof raw!=='object')return;const value=raw as {reason?:string;latest_id?:number};
          setGap('Some earlier live entries are unavailable. Refresh history to inspect the retained log.');
          if(value.reason==='cursor_ahead'&&Number.isSafeInteger(value.latest_id)){lastId.current=Math.max(0,Number(value.latest_id));setEvents([]);setOperations([]);setRetry(count=>count+1);}}
      };
      current.onclose=event=>{clearTimeout(stable);if(closed||current!==socket)return;const delay=logSocketRetry(event.code,attempt++);
        if(delay===null){setConnection('stopped');return;}setConnection('reconnecting');timer=setTimeout(connect,delay);};
      current.onerror=()=>{/* Close owns retry, so one failure cannot create two sockets. */};
    };
    connect();
    return()=>{closed=true;clearTimeout(timer);clearTimeout(stable);socket?.close(1000,'Log viewer released');};
  },[stream,online,retry,visible]);
  return <Logs.Provider value={{settings,settingsLoading,settingsError,loadSettings,saveSettings,online,events,operations,connection,gap,clearGap,acquire,reconnect,drawerOpen,setDrawerOpen}}><JobCompletionProvider operations={operations} acquire={acquireOperationUpdates}>{children}</JobCompletionProvider></Logs.Provider>;
}
