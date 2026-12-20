'use client';

import {useEffect,useMemo,useRef,useState} from 'react';
import {Check,Copy,ExternalLink,MessageSquare,RefreshCw} from 'lucide-react';
import {API} from '@/lib/api';
import {appUrl} from '@/lib/application';
import Link from './app-link';
import {ChatDialog} from './chat-dialog';
import {FeaturedQuestionControls} from './featured-question-controls';
import './chat-overlay-setup.css';

const platforms=['twitch','kick','youtube'] as const;
type Platform=typeof platforms[number];
type PlatformStatus={status:'ready'|'waiting'|'unavailable';message:string};
type Setup={key:string;providers:Record<Platform,PlatformStatus>};
type Options={platforms:Platform[];limit:number;font:number;style:'card'|'plain'};
const names:Record<Platform,string>={twitch:'Twitch',kick:'Kick',youtube:'YouTube'};
const platformStatusLabel:Record<PlatformStatus['status'],string>={ready:'Ready',waiting:'Waiting',unavailable:'Needs setup'};
const defaults:Options={platforms:[...platforms],limit:12,font:22,style:'card'};
const preferences='mymio:chat-overlay:appearance:v1';

function savedOptions():Options{
  try{
    const data=JSON.parse(localStorage.getItem(preferences)??'null');
    if(!data||!Array.isArray(data.platforms))return defaults;
    const selected=platforms.filter(item=>data.platforms.includes(item));
    return {platforms:selected,limit:Number.isInteger(data.limit)&&data.limit>=1&&data.limit<=30?data.limit:defaults.limit,
      font:Number.isInteger(data.font)&&data.font>=14&&data.font<=48?data.font:defaults.font,style:data.style==='plain'?'plain':'card'};
  }catch{return defaults;}
}

function sourceUrl(origin:string,options:Options,key?:string){
  const url=new URL(appUrl('live','/chat-overlay/'),origin);
  url.searchParams.set('platforms',options.platforms.join(','));
  url.searchParams.set('limit',String(options.limit));
  url.searchParams.set('font',String(options.font));
  url.searchParams.set('style',options.style);
  if(key)url.searchParams.set('key',key);
  else url.searchParams.set('preview','1');
  return url.toString();
}

export function ChatOverlaySetup(){
  const [open,setOpen]=useState(false);
  const [featured,setFeatured]=useState(false);
  return <>
    <section className="panel chat-overlay-entry" aria-labelledby="chat-overlay-entry-title">
      <div><h3 id="chat-overlay-entry-title"><MessageSquare size={18}/> Chat overlay</h3>
        <p>Show Twitch, Kick and YouTube messages together in a separate OBS source.</p></div>
      <div className="chat-source-actions">
        <button type="button" className="button small" onClick={()=>setFeatured(true)}>Featured question</button>
        <button type="button" className="button small" onClick={()=>setOpen(true)}>Set up chat overlay</button>
      </div>
    </section>
    {open&&<ChatDialog id="chat-overlay-setup" title="Set up chat overlay" closeLabel="Close chat overlay setup" onClose={()=>setOpen(false)}>
      <ChatOverlayForm/>
    </ChatDialog>}
    {featured&&<FeaturedQuestionControls onClose={()=>setFeatured(false)}/>}
  </>;
}

function ChatOverlayForm(){
  const [options,setOptions]=useState(savedOptions);
  const [setup,setSetup]=useState<Setup|null>(null);
  const [generation,reload]=useState(0);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState('');
  const [copied,setCopied]=useState('');
  const [copyNote,setCopyNote]=useState('');
  const urlInput=useRef<HTMLInputElement>(null);
  const origin=process.env.NODE_ENV==='development'?API:window.location.origin;
  const url=setup&&options.platforms.length?sourceUrl(origin,options,setup.key):'';
  const sample=useMemo(()=>options.platforms.length?sourceUrl(window.location.origin,options):'', [options]);

  useEffect(()=>{
    const controller=new AbortController();
    setLoading(true);setError('');
    async function load(){
      try{
        const response=await fetch(`${origin.replace(/\/$/,'')}/api/streamer/chat-overlay`,{
          headers:{'X-Mymio-Launchpad':'1'},cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10_000)]),
        });
        if(response.status===404)throw new Error('Restart Mymio Live to load the chat overlay service.');
        if(!response.ok)throw new Error('Could not read the chat overlay settings. Check that Mymio Live is running.');
        const data:Setup=await response.json();
        if(!data.key||!data.providers)throw new Error('Mymio returned incomplete chat overlay settings. Try refreshing the connections.');
        if(!controller.signal.aborted)setSetup(data);
      }catch(reason){
        if(!controller.signal.aborted)setError(reason instanceof TypeError||reason instanceof DOMException?
          'Could not reach Mymio Live. Check that it is running, then refresh the connections.':
          reason instanceof Error?reason.message:'Could not load chat overlay settings.');
      }finally{if(!controller.signal.aborted)setLoading(false);}
    }
    void load();
    return()=>controller.abort();
  },[generation,origin]);

  useEffect(()=>{try{localStorage.setItem(preferences,JSON.stringify(options));}catch{}},[options]);

  function choose(platform:Platform,checked:boolean){
    setOptions(current=>({...current,platforms:platforms.filter(item=>item===platform?checked:current.platforms.includes(item))}));
    setCopyNote('');
  }

  async function copy(){
    if(!url)return;
    try{
      await navigator.clipboard.writeText(url);setCopied(url);setCopyNote('');
    }catch{
      urlInput.current?.focus();urlInput.current?.select();setCopyNote('Copy the selected URL manually.');
    }
  }

  return <div className="chat-source-config">
    <section aria-labelledby="chat-source-channels">
      <div className="chat-source-heading"><h3 id="chat-source-channels">Channels to show</h3>
        <button type="button" className="button small" disabled={loading} onClick={()=>reload(value=>value+1)}><RefreshCw size={15}/> Refresh connections</button></div>
      {loading&&!setup&&<p role="status">Checking chat connections…</p>}
      {error&&<p className="notice error-text" role="alert">{error}</p>}
      <div className="chat-source-platforms">{platforms.map(platform=>{
        const info=setup?.providers[platform];
        return <div key={platform} className="chat-source-platform">
          <label><input type="checkbox" checked={options.platforms.includes(platform)} onChange={event=>choose(platform,event.target.checked)}/>{names[platform]}</label>
          {info&&<><span className="chat-source-state" data-state={info.status}>{platformStatusLabel[info.status]}</span><p>{info.message}</p></>}
        </div>;
      })}</div>
      <p className="chat-source-help">Manage Twitch and YouTube in <Link href="/streamer/?tab=chat">Chat persona</Link>. Kick chat comes through the StreamElements feed under <Link href="/streamer/?tab=connections">Connections</Link>.</p>
      {options.platforms.some(platform=>platform!=='twitch')&&<div className="chat-source-simulcast">
        <p>If this scene goes to Twitch during a simulcast, show Twitch chat only. <a href="https://www.twitch.tv/p/terms-of-service/#11-simulcasting" target="_blank" rel="noreferrer">Twitch simulcast rules</a></p>
        <button className="button small" type="button" onClick={()=>{
          setOptions(current=>({...current,platforms:['twitch']}));setCopyNote('');
          requestAnimationFrame(()=>urlInput.current?.focus());
        }}>Use Twitch only</button>
      </div>}
    </section>
    <section aria-labelledby="chat-source-preview">
      <div className="chat-source-heading"><h3 id="chat-source-preview">Sample preview</h3><span className="chat-source-help">640 × 480 in OBS</span></div>
      <div className="chat-source-preview-frame">
        {sample?<iframe title="Chat overlay sample preview" src={sample} tabIndex={-1} referrerPolicy="no-referrer"/>:<p>Choose a channel to preview.</p>}
      </div>
      <details className="chat-source-appearance"><summary>Appearance</summary>
        <div className="chat-source-fields">
          <label>Message style<select value={options.style} onChange={event=>{setOptions({...options,style:event.target.value as Options['style']});setCopyNote('');}}><option value="card">Cards</option><option value="plain">Text only</option></select></label>
          <label>Text size<select value={options.font} onChange={event=>{setOptions({...options,font:Number(event.target.value)});setCopyNote('');}}>{[14,18,22,26,32,40,48].map(size=><option key={size} value={size}>{size} px</option>)}</select></label>
          <label>Maximum messages<select value={options.limit} onChange={event=>{setOptions({...options,limit:Number(event.target.value)});setCopyNote('');}}>{[1,4,8,12,20,30].map(limit=><option key={limit}>{limit}</option>)}</select></label>
        </div>
      </details>
    </section>
    <section aria-labelledby="chat-source-publish" className="chat-source-publish">
      <h3 id="chat-source-publish">Add to OBS</h3>
      <label>Chat Browser Source URL<input aria-label="Chat Browser Source URL" readOnly ref={urlInput} value={url} placeholder="Available after selecting a channel" onFocus={event=>event.target.select()}/></label>
      <div className="chat-source-actions">
        <button type="button" className="button primary" disabled={!url} onClick={()=>void copy()}>{copied&&copied===url?<Check size={16}/>:<Copy size={16}/>} {copied&&copied===url?'URL copied':'Copy chat URL'}</button>
        {url&&<a className="button" href={url} target="_blank" rel="noreferrer"><ExternalLink size={15}/>Open live source</a>}
      </div>
      {(copyNote||copied&&copied===url)&&<p role="status">{copyNote||'Chat Browser Source URL copied.'}</p>}
      {!copyNote&&url&&copied&&copied!==url&&<p role="status">Copy the updated URL into OBS to apply your changes.</p>}
      <p>In OBS, add a <strong>Browser</strong> source, paste the URL, and start with a width of <strong>640</strong> and a height of <strong>480</strong>. Keep Mymio Live running during the stream.</p>
    </section>
  </div>;
}
