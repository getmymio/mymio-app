'use client';

import {useEffect,useRef,useState} from 'react';
import {Check,Inbox,Send} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import Link from './app-link';
import {ChatDialog} from './chat-dialog';
import './chat-inbox.css';

const base='/api/production/chat-inbox';
const recap='/api/production/show-recap';
const headers={'X-Mymio-Production-Tools':'1'};
const labels={twitch:'Twitch',kick:'Kick',youtube:'YouTube'};
type Platform=keyof typeof labels;
type Item={id:string;platform:string;channel:string;user:string;text:string;created_at:string;kind:'mention'|'question'|'message'|'alert';
  event?:string;amount?:number|null;currency?:string|null;handled:boolean;reply:boolean};
type Target={label:string;target:string;read:boolean;message:string|null};
type Receipt={id:string;platform:Platform;reply_to:string|null;status:'sending'|'sent'|'unconfirmed'|'failed';message:string};
type Snapshot={items:Item[];platforms:Record<Platform,Target>;receipts:Receipt[]};
const filters=[['open','Needs attention'],['all','All activity'],['alert','Alerts'],['done','Handled']] as const;
type Filter=(typeof filters)[number][0];

function token(){return Array.from(crypto.getRandomValues(new Uint8Array(16)),value=>value.toString(16).padStart(2,'0')).join('');}
function call<T>(path:string,method:string,body?:object,signal?:AbortSignal){
  return streamControlApi<T>(path,{method,headers,signal,body:body?JSON.stringify(body):undefined});
}
function problem(error:unknown){return error instanceof Error?error.message:'The inbox could not complete this action.';}
function platformName(key:string){return labels[key as Platform]??key;}

function InboxDialog({onClose}:{onClose:()=>void}){
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [filter,setFilter]=useState<Filter>('open'),[platformFilter,setPlatformFilter]=useState('');
  const [platform,setPlatform]=useState<Platform|''>(''),[reply,setReply]=useState<Item|null>(null),[draft,setDraft]=useState('');
  const [error,setError]=useState(''),[message,setMessage]=useState(''),[busy,setBusy]=useState('');
  const [followed,setFollowed]=useState<string[]>([]);
  const box=useRef<HTMLTextAreaElement>(null);
  const pending=useRef<{attempt:string;key:string}|null>(null);
  const windowId=useRef(''),version=useRef(0);
  function refresh(signal?:AbortSignal){
    if(!windowId.current)windowId.current=token();
    const requestVersion=version.current;
    return call<Snapshot>(base+'/listen','POST',{window:windowId.current},signal).then(value=>{
      if(!signal?.aborted&&requestVersion===version.current)setSnapshot(value);
    });
  }
  useEffect(()=>{
    const controller=new AbortController();let requesting=false;
    const stop=pollWhileVisible(()=>{
      if(requesting)return;
      requesting=true;
      void refresh(controller.signal).catch(reason=>{if(!controller.signal.aborted)setError(problem(reason));}).finally(()=>{requesting=false;});
    },4500);
    return()=>{controller.abort();stop();};
  },[]);
  const targets=snapshot?Object.entries(snapshot.platforms).filter(([,item])=>item.target):[];
  const route=platform||(targets[0]?.[0] as Platform|undefined)||'';
  const target=route?snapshot?.platforms[route]:null;
  const max=route==='youtube'?200:500;
  const items=(snapshot?.items??[]).filter(item=>(!platformFilter||item.platform===platformFilter)&&
    (filter==='all'||(filter==='alert'?item.kind==='alert':filter==='done'?item.handled:!item.handled&&['question','mention'].includes(item.kind))));
  async function action(key:string,operation:()=>Promise<void>){
    if(busy)return;
    version.current+=1;setBusy(key);setError('');setMessage('');
    try{await operation();await refresh();}
    catch(reason){setError(problem(reason));}
    finally{setBusy('');}
  }
  function startReply(item:Item){
    setReply(item);setPlatform(item.platform as Platform);
    if(item.platform==='youtube'&&!draft.trim())setDraft(`@${item.user} `);
    requestAnimationFrame(()=>box.current?.focus());
  }
  async function send(){
    if(!route||!target?.target||!draft.trim())return;
    await action('send',async()=>{
      const key=JSON.stringify([route,target.target,draft.trim(),reply?.id]);
      if(pending.current?.key!==key)pending.current={attempt:token(),key};
      const data=await call<Receipt>(base+'/messages','POST',{platform:route,target:target.target,message:draft.trim(),
        reply_to:reply?.id??null,attempt:pending.current.attempt});
      if(data.status==='sent'){setDraft('');setReply(null);setMessage(data.message);pending.current=null;}
      if(data.status==='failed'){setError(data.message);pending.current=null;}
      if(data.status==='unconfirmed')setError(data.message);
    });
  }
  async function followUp(item:Item){
    await action(item.id,async()=>{
      const info=await call<{active?:string|{id:string}|null}>(recap,'GET');
      const show=typeof info.active==='string'?info.active:info.active?.id;
      if(!show)throw new Error('Start a show timeline in Cue Cards before saving follow-ups from this inbox.');
      const detail=item.text||item.event?.replaceAll('_',' ')||item.kind;
      await call(`${recap}/${encodeURIComponent(show)}/checklist`,'POST',{
        title:`${item.user||platformName(item.platform)} · ${detail}`.slice(0,160),origin:item.id});
      setFollowed(values=>[...values,item.id]);setMessage('Saved to the show’s follow-up checklist.');
    });
  }
  return <ChatDialog id="operator-inbox" title="Private chat inbox" closeLabel="Close private chat inbox" onClose={onClose}
    description="Read messages and alerts from connected channels. Choose a destination before you send.">
    <div className="operator-inbox">
      <div className="inbox-controls"><div className="inbox-filters" role="group" aria-label="Inbox filters">
        {filters.map(([key,label])=><button className={'button small'+(filter===key?' primary':'')} type="button" key={key}
          aria-pressed={filter===key} onClick={()=>setFilter(key)}>{label}</button>)}
      </div><label>Platform <select value={platformFilter} onChange={event=>setPlatformFilter(event.currentTarget.value)}>
        <option value="">All platforms</option>{Object.entries(labels).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label></div>
      {error&&<p role="alert" className="inbox-feedback">{error}</p>}{message&&<p role="status">{message}</p>}
      {snapshot?<div className="inbox-columns">
        <section className="inbox-feed" aria-label="Stream inbox messages">
          {items.length===0?<p>{filter==='open'?'No open questions or mentions.':'No items match these filters.'}</p>:<ul>{items.map(item=><li key={item.id}>
            <div className="inbox-meta"><strong>{item.user||'Channel activity'}</strong><span>{platformName(item.platform)}</span>
              <span>{(item.event??item.kind).replaceAll('_',' ')}</span><time dateTime={item.created_at}>
                {new Date(item.created_at).toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'})}</time></div>
            <p>{item.text||'Channel alert'}{item.amount!=null&&item.currency?` · ${item.amount} ${item.currency}`:''}</p>
            <div className="inbox-actions">
              {item.reply&&<button className="text-button" type="button" onClick={()=>startReply(item)}>Reply</button>}
              <button className="text-button" type="button" disabled={Boolean(busy)} onClick={()=>void action(item.id,async()=>{
                await call(`${base}/items/${item.id}`,'PUT',{handled:!item.handled});
              })}>{item.handled?'Reopen':'Mark handled'}</button>
              <button className="text-button" type="button" disabled={Boolean(busy)||followed.includes(item.id)}
                onClick={()=>void followUp(item)}>{followed.includes(item.id)?'Follow-up saved':'Save follow-up'}</button>
            </div>
          </li>)}</ul>}
        </section>
        <section className="inbox-compose" aria-label="Send a chat message"><h3>Send a message</h3>
          {targets.length? <form onSubmit={event=>{event.preventDefault();void send();}}>
            <label>Destination<select value={route} onChange={event=>{setReply(null);setPlatform(event.currentTarget.value as Platform);}}>
              {targets.map(([key,value])=><option key={key} value={key}>{platformName(key)} · {value.label}</option>)}
            </select></label>
            {reply&&<div className="inbox-reply"><p>Replying to {reply.user}{route==='youtube'?' by mention':''}</p>
              <button type="button" className="text-button" onClick={()=>setReply(null)}>Clear reply</button></div>}
            <label>Message<textarea ref={box} value={draft} maxLength={max} rows={3} onChange={event=>setDraft(event.currentTarget.value)} required/></label>
            <div className="inbox-send"><small>{draft.length}/{max}</small><button className="button primary" disabled={Boolean(busy)||!draft.trim()||!target?.target}>
              <Send size={15}/>{busy==='send'?'Sending…':'Send to '+platformName(route)}</button></div>
          </form>:<p>Connect a channel with permission to send chat. For YouTube, select your active broadcast. <Link href="/streamer/?tab=connections" className="text-button">Open connections</Link></p>}
          {snapshot.receipts.length>0&&<details><summary>Recent sends</summary><ul>{snapshot.receipts.map(item=><li key={item.id}>
            {item.status==='sent'&&<Check size={13}/>}<strong>{platformName(item.platform)}</strong> {item.message}</li>)}</ul></details>}
        </section>
      </div>:!error&&<p role="status">Opening the connected chat feeds…</p>}
    </div>
  </ChatDialog>;
}

export function ChatInboxButton(){
  const [open,setOpen]=useState(false);
  return <><button className="button" type="button" onClick={()=>setOpen(true)}><Inbox size={16}/>Private chat inbox</button>
    {open&&<InboxDialog onClose={()=>setOpen(false)}/>}</>;
}
