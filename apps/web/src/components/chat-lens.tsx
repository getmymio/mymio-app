'use client';

import {useEffect, useRef, useState, type FormEvent} from 'react';
import {ArrowDownToLine, CircleHelp, Clipboard, Copy, Eye, ListFilter, MessageSquare, MonitorUp, Pause, Play, Radio, Square, Trash2} from 'lucide-react';
import {api,mediaUrl} from '@/lib/api';
import Link from './app-link';
import {ChatDialog} from './chat-dialog';
import {ChatInboxButton} from './chat-inbox';
import {emptyLensSettings,lensHeaders,lensLanguages,lensPlatforms,lensRoot,pastedMessages,readLensSettings,saveLensSettings,useLensFeed,
  type LensChannel,type LensConfig,type LensLanguage,type LensMessage,type LensMode,type LensSettings} from './chat-lens-feed';
import './chat-lens.css';

const exampleChat:LensMessage[]=[
  {id:'demo-1',user:'River',text:'gg gg gg'},
  {id:'demo-2',user:'pixel',text:'Did they announce when the next match starts?'},
  {id:'demo-3',user:'Sam',text:'lol'},
  {id:'demo-4',user:'Marin',text:'Schedule update: the next match starts in 15 minutes after a short break.',role:'moderator'},
  {id:'demo-5',user:'Wren',text:'Wait, what just happened?'},
  {id:'demo-6',user:'Vale',text:'The first round will be replayed because the server disconnected.'},
  {id:'demo-7',user:'Host',text:'We’re moving the Q&A to the end of this stream. Save your questions until then.',role:'broadcaster'},
  {id:'demo-8',user:'sash',text:'hype hype hype'},
];

type Pairing={code?:string;expires_at?:string;status?:string};
const modes=[{id:'browser',label:'Browser tab',icon:MonitorUp},{id:'connected',label:'Connected chat',icon:Radio},{id:'paste',label:'Paste chat',icon:Clipboard}] as const;
const guessError=(error:unknown)=>error instanceof Error?error.message:'Could not complete this step.';
const channelKey=(channel:LensChannel)=>JSON.stringify([channel.platform,channel.channel]);
const timeFormat=new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'});

function rowDetails(row:LensMessage){
  const date=row.timestamp?new Date(row.timestamp):null;
  return date&&Number.isFinite(date.getTime())?timeFormat.format(date):null;
}

function Message({row,reason,priority}:{row:LensMessage;reason?:string;priority?:number}){
  const platform=row.platform&&lensPlatforms[row.platform];
  const time=rowDetails(row);
  return <div className="lens-message" data-priority={priority!==undefined&&priority>=85?'top':undefined}>
    <div className="lens-message-meta"><strong>{row.user}</strong>{row.role==='moderator'&&<span>Moderator</span>}{row.role==='broadcaster'&&<span>Streamer</span>}
      {platform&&<span>{platform}{row.channel?` · ${row.channel}`:''}</span>}{time&&<time dateTime={row.timestamp}>{time}</time>}</div>
    <p>{row.text}</p>
    {reason&&<span className="lens-reason"><Eye size={13} aria-hidden="true"/>{reason}</span>}
  </div>;
}

function BrowserSetup({pairing,busy,error,makeCode,reading,close}:{pairing:Pairing|null;busy:boolean;error:string;makeCode:()=>void;reading:boolean;close:()=>void}){
  const [copied,setCopied]=useState('');
  const [now,setNow]=useState(()=>Date.now());
  const codeInput=useRef<HTMLInputElement>(null);
  const endsAt=pairing?.expires_at?Date.parse(pairing.expires_at):NaN;
  const expired=Boolean(pairing?.code&&Number.isFinite(endsAt)&&endsAt<=now);
  useEffect(()=>{
    setNow(Date.now());
    if(!Number.isFinite(endsAt))return;
    const timer=setTimeout(()=>setNow(Date.now()),Math.max(0,endsAt-Date.now())+20);
    return ()=>clearTimeout(timer);
  },[endsAt]);
  async function copy(){
    if(!pairing?.code)return;
    try{await navigator.clipboard.writeText(pairing.code);setCopied('Pairing code copied.');}
    catch{codeInput.current?.focus();codeInput.current?.select();setCopied('Code selected. Use your browser’s Copy command.');}
  }
  return <ChatDialog id="chat-lens-browser" title="Connect a browser tab" eyebrow="Chat Lens" size="compact" onClose={close}
    description="The companion reads new messages from the stream chat you choose. It works with public Twitch, YouTube and Kick chat." closeLabel="Close browser setup">
    <div className="lens-setup-dialog">
      <ol className="lens-browser-steps">
        <li><div><strong>Install the companion once</strong><p>Download the ZIP and extract it. In Chrome open <code>chrome://extensions</code> or in Edge open <code>edge://extensions</code>. Turn on Developer mode, choose <strong>Load unpacked</strong> and select the folder containing <code>manifest.json</code>.</p>
          <a className="button small" href={mediaUrl(`${lensRoot}/extension`)} download><ArrowDownToLine size={15} aria-hidden="true"/> Download browser companion</a></div></li>
        <li><div><strong>Get a pairing code</strong><p>Use it within 15 minutes to connect a browser tab on this computer.</p>
          <button className="button small" type="button" onClick={()=>{setCopied('');makeCode();}} disabled={busy||reading}>{pairing?.code?'Get a new code':'Get pairing code'}</button>
          {expired&&!reading&&<small role="status">This code expired. Get a new code to connect.</small>}
          {pairing?.code&&!reading&&!expired&&<div className="copy-field"><input ref={codeInput} aria-label="Pairing code" value={pairing.code} readOnly onFocus={event=>event.currentTarget.select()}/>
            <button className="button small" type="button" onClick={()=>void copy()}><Copy size={15} aria-hidden="true"/> Copy code</button></div>}
          {copied&&<small role="status">{copied}</small>}</div></li>
        <li><div><strong>Start reading the stream chat</strong><p>Open a stream with live chat visible. Click <strong>Mymio Chat Lens</strong> in the browser toolbar, paste the code and choose <strong>Start reading</strong>.</p>
          <p>On YouTube, switch the chat filter to <strong>Live chat</strong>. If chat is hidden, open it or use its pop-out window.</p></div></li>
      </ol>
      {error&&<p className="lens-error" role="alert">{error}</p>}
      {reading&&<p className="lens-success" role="status">Chat is connected. New messages will appear in Chat Lens.</p>}
      <button className="button primary" type="button" onClick={close}>{reading?'Go to highlights':'Done'}</button>
    </div>
  </ChatDialog>;
}

export function ChatLens(){
  const [mode,setMode]=useState<LensMode>('browser');
  const [target,setTarget]=useState<LensChannel|null>(null);
  const [settings,setSettings]=useState<LensSettings>(emptyLensSettings);
  const [draft,setDraft]=useState<LensSettings>(emptyLensSettings);
  const [settingsNotice,setSettingsNotice]=useState('');
  const [config,setConfig]=useState<LensConfig|null>(null);
  const [configError,setConfigError]=useState('');
  const [configVersion,setConfigVersion]=useState(0);
  const [paused,setPaused]=useState(false);
  const [paste,setPaste]=useState('');
  const [browserHelp,setBrowserHelp]=useState(false);
  const [pairing,setPairing]=useState<Pairing|null>(null);
  const [pairingError,setPairingError]=useState('');
  const [pairingBusy,setPairingBusy]=useState(false);
  const feed=useLensFeed(mode,target,settings,paused);
  const models=config?.models??[];
  const recommended=models.find(model=>model.id===config?.recommended_model_id);
  const activeModel=models.find(model=>model.id===feed.ranking?.model_id);
  const reading=feed.source?.status==='reading';
  const platform=feed.source?.platform&&lensPlatforms[feed.source.platform];
  const channel=feed.source?.channel;
  const attached=Boolean(channel&&feed.source?.status!=='stopped');
  const connectedChannels=feed.source?.channels??[];
  const highlights=feed.results.toSorted((a,b)=>b.priority-a.priority);
  const pairRequest=useRef<AbortController|null>(null);

  useEffect(()=>{
    const stored=readLensSettings();
    setDraft(stored);
    setSettings(stored);
    return ()=>pairRequest.current?.abort();
  },[]);

  useEffect(()=>{
    const request=new AbortController();
    setConfigError('');
    void api<LensConfig>(`${lensRoot}/config?language=${draft.language}`,{signal:AbortSignal.any([request.signal,AbortSignal.timeout(6000)]),cache:'no-store'})
      .then(value=>{if(!request.signal.aborted)setConfig(value);})
      .catch(error=>{if(!request.signal.aborted)setConfigError(guessError(error));});
    return ()=>request.abort();
  },[draft.language,configVersion]);

  function openMode(value:LensMode){
    if(value===mode)return;
    feed.reset(true);
    feed.resetSource();
    setPaused(false);
    setPairingError('');
    setMode(value);
  }

  function runDemo(){
    openMode('paste');
    setPaused(false);
    const mention=settings.username.trim().replace(/^@/,'')||'you';
    const rows=[...exampleChat,{id:'demo-9',user:'Mira',text:`@${mention} the stream schedule is pinned above chat.`}];
    setPaste(rows.map(row=>`${row.user}: ${row.text}`).join('\n'));
    feed.replace(rows);
  }

  function apply(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    const next={...draft,username:draft.username.trim(),keywords:draft.keywords.trim()};
    saveLensSettings(next);
    setSettings(next);
    setSettingsNotice(paused?'Settings saved. Resume the feed to use them.':'Highlight settings saved.');
    feed.recheck();
  }

  async function changeSession(action:'start'|'stop'){
    if(pairRequest.current)return;
    const request=new AbortController();
    pairRequest.current=request;
    setPairingBusy(true);
    setPairingError('');
    try{
      const result=await api<Pairing>(`${lensRoot}/session`,{method:'POST',headers:lensHeaders,body:JSON.stringify({action}),signal:AbortSignal.any([request.signal,AbortSignal.timeout(8000)])});
      if(request.signal.aborted)return;
      if(action==='start'){
        setPairing(result);
        feed.reset(true);
        feed.resetSource();
        setPaused(false);
      }else{
        setPairing(null);
        feed.resetSource();
        setPaused(false);
      }
      feed.refresh();
    }catch(error){if(!request.signal.aborted)setPairingError(guessError(error));}
    finally{
      if(pairRequest.current===request)pairRequest.current=null;
      if(!request.signal.aborted)setPairingBusy(false);
    }
  }

  const statusText=mode==='paste'?'Local paste':paused?'Feed paused':feed.sourceError?'Source unavailable':reading?'Reading chat':mode==='browser'&&pairing?.code&&!attached?'Waiting for browser':'Waiting for chat';
  const rankingText=feed.ranking?.mode==='ai'?(activeModel?`Local AI · ${activeModel.name}`:'Local AI'):feed.ranking?.mode==='rules'||settings.model==='rules'?'Local rules':config?.runtime_available&&recommended?.installed?'Local AI ready':config?'Local rules ready':null;

  return <div id="chat-lens-workspace" className="chat-lens-workspace">
    <header className="lens-header"><div><h1>Chat Lens</h1><p>Catch replies, stream updates and useful context when chat moves fast.</p></div>
      <div className="lens-actions"><ChatInboxButton/><button className="button" type="button" onClick={runDemo}><Play size={15} aria-hidden="true"/> Try a sample</button></div></header>

    <section className="lens-panel lens-source" aria-label="Chat source">
      <div className="lens-source-top"><h2>Chat source</h2><div className="lens-source-tabs" role="group" aria-label="Choose a chat source">
        {modes.map(({id,label,icon:Icon})=><button key={id} type="button" aria-pressed={mode===id} onClick={()=>openMode(id)}><Icon size={15} aria-hidden="true"/>{label}</button>)}
      </div></div>
      {mode==='browser'&&<div className="lens-source-choice"><div><span className="lens-source-state" role="status" data-reading={reading&&!paused&&!feed.sourceError}>{statusText}{attached&&platform&&` · ${platform}`}{attached&&channel&&` · ${channel}`}</span>
        <p>{feed.source?.capability||'Read a public stream chat in your browser, including channels you’re only watching.'}</p></div>
        {reading?<button className="button" type="button" onClick={()=>void changeSession('stop')} disabled={pairingBusy}><Square size={14} aria-hidden="true"/> Stop reading</button>:
          <div className="lens-actions"><button className="button primary" type="button" onClick={()=>{setPairingError('');setBrowserHelp(true);}}><MonitorUp size={16} aria-hidden="true"/>{pairing?.code?'Show pairing code':'Connect a browser tab'}</button>
            {(attached||pairing?.code)&&<button className="button small" type="button" disabled={pairingBusy} onClick={()=>void changeSession('stop')}>{attached?'Stop reading':'Cancel pairing'}</button>}</div>}
      </div>}
      {mode==='connected'&&<div className="lens-source-choice"><div><span className="lens-source-state" role="status" data-reading={reading&&!paused&&!feed.sourceError}>{statusText}</span>
        <p>{feed.source?.capability||'Read from chats already connected to Mymio.'}</p></div>
        {connectedChannels.length>0?<div className="lens-field"><label htmlFor="lens-connected-channel">Connected channel</label><select id="lens-connected-channel" value={target?channelKey(target):''} onChange={event=>{
          const next=connectedChannels.find(item=>channelKey(item)===event.currentTarget.value)??null;
          feed.reset(true);setPaused(false);setTarget(next);
        }}><option value="">All connected channels</option>{connectedChannels.map(item=><option key={channelKey(item)} value={channelKey(item)}>{lensPlatforms[item.platform]} · {item.channel}</option>)}</select></div>:
          <Link className="button" href="/streamer/?tab=connections">Open stream connections</Link>}
      </div>}
      {mode==='paste'&&<form className="lens-paste" onSubmit={event=>{event.preventDefault();setPaused(false);feed.replace(pastedMessages(paste));}}>
        <label>Chat messages<textarea rows={4} placeholder="One message per line. You can use Name: message." value={paste} maxLength={40000} onChange={event=>setPaste(event.currentTarget.value)}/><small>Chat Lens reads the last 160 lines.</small></label>
        <button className="button primary" disabled={!paste.trim()} type="submit"><ListFilter size={15} aria-hidden="true"/> Highlight messages</button>
      </form>}
      {mode!=='paste'&&feed.sourceError&&<p className="lens-error" role="alert">{feed.sourceError} <button className="text-button" type="button" onClick={feed.refresh}>Retry source</button></p>}
      {pairingError&&!browserHelp&&<p className="lens-error" role="alert">{pairingError}</p>}
    </section>

    <details className="lens-panel lens-focus">
      <summary><ListFilter size={15} aria-hidden="true"/> Highlight settings {rankingText&&<span className="lens-model-label">{rankingText}</span>}</summary>
      <form onSubmit={apply}>
        <div className="lens-setting-fields">
          <label>Your chat name<input placeholder="For replies and mentions" value={draft.username} maxLength={64} onChange={event=>setDraft({...draft,username:event.currentTarget.value})}/></label>
          <label>Words or phrases to watch<input placeholder="For example: schedule, patch notes" maxLength={800} value={draft.keywords} onChange={event=>setDraft({...draft,keywords:event.currentTarget.value})}/><small>Separate terms with commas.</small></label>
          <div className="lens-field"><label htmlFor="lens-chat-language">Chat language</label><select id="lens-chat-language" value={draft.language} onChange={event=>setDraft({...draft,language:event.currentTarget.value as LensLanguage})}>
            {Object.entries(lensLanguages).map(([id,label])=><option key={id} value={id}>{label}</option>)}
          </select></div>
          <div className="lens-field"><label htmlFor="lens-ranking-model">Ranking model</label><select id="lens-ranking-model" value={draft.model} onChange={event=>setDraft({...draft,model:event.currentTarget.value})}>
            <option value="">{recommended?`Automatic · ${recommended.name}`:'Automatic'}</option><option value="rules">Local rules only</option>
            {draft.model&&draft.model!=='rules'&&!models.some(model=>model.id===draft.model)&&<option value={draft.model}>Previously selected model</option>}
            {models.map(model=><option key={model.id} value={model.id} disabled={!model.installed}>{model.name}{!model.installed?' · not installed':''}</option>)}
          </select></div>
        </div>
        {configError?<p className="lens-error" role="status">Model status unavailable. <button type="button" className="text-button" onClick={()=>setConfigVersion(value=>value+1)}>Retry model status</button></p>:
          config&&(!config.runtime_available||!recommended?.installed)&&draft.model!=='rules'&&<p>Chat Lens uses local rules until a compatible small AI model is ready. <Link href="/streamer/?tab=chat">Open chat model setup</Link></p>}
        <div className="lens-actions"><button className="button small" type="submit">Save highlight settings</button>{settingsNotice&&<small role="status">{settingsNotice}</small>}</div>
      </form>
    </details>

    <div className="lens-results-grid">
      <section className="lens-panel lens-highlights" aria-labelledby="lens-highlights-heading">
        <div className="lens-results-head"><h2 id="lens-highlights-heading"><Eye size={18} aria-hidden="true"/> Highlights</h2>
          <div className="lens-actions"><button className="button small" type="button" disabled={mode==='paste'&&!feed.messages.length} onClick={()=>setPaused(value=>!value)}>{paused?<Play size={14} aria-hidden="true"/>:<Pause size={14} aria-hidden="true"/>}{paused?'Resume feed':'Pause feed'}</button>
            <button className="button small" type="button" disabled={!feed.messages.length} onClick={()=>{feed.reset();feed.refresh();}}><Trash2 size={14} aria-hidden="true"/> Clear view</button></div></div>
        {(feed.running||feed.ranking?.message||feed.rankingError)&&<p className={feed.rankingError?'lens-error':'lens-progress'} role={feed.rankingError?'alert':'status'}>{feed.rankingError|| (feed.running?'Finding important messages…':feed.ranking?.message)}{feed.rankingError&&<button className="text-button" type="button" onClick={feed.recheck}>Retry highlighting</button>}</p>}
        {feed.skipped>0&&<small className="lens-burst-note">Chat moved quickly. {feed.skipped} messages were skipped to stay current.</small>}
        {highlights.length>0?<ol className="lens-message-list">{highlights.map(hit=><li key={hit.row.id}><Message row={hit.row} reason={hit.reason} priority={hit.priority}/></li>)}</ol>:
          <div className="lens-empty"><CircleHelp size={21} aria-hidden="true"/><p>{feed.messages.length?'Important messages will appear here when they’re found.':'Connect chat or try the sample to see what gets highlighted.'}</p></div>}
      </section>
      <section className="lens-panel lens-recent" aria-labelledby="lens-recent-heading"><div className="lens-results-head"><h2 id="lens-recent-heading"><MessageSquare size={17} aria-hidden="true"/> Recent chat</h2></div>
        {feed.messages.length>0?<ol className="lens-message-list">{feed.messages.slice(0,60).map(row=><li key={row.id}><Message row={row}/></li>)}</ol>:<p className="lens-empty-note">New messages appear here.</p>}
      </section>
    </div>

    {browserHelp&&<BrowserSetup pairing={pairing} busy={pairingBusy} error={pairingError} makeCode={()=>void changeSession('start')} reading={reading} close={()=>setBrowserHelp(false)}/>}
  </div>;
}
