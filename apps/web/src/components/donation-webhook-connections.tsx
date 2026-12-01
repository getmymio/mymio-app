'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {ArrowUpRight,Coffee,Copy,Link2,RefreshCw} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {donationWebhookHeaders,donationWebhookPath,readDonationWebhooks,readyDonationWebhooks,type WebhookConnection,type WebhookProvider,type WebhookStatus} from '@/lib/donation-webhook-status';
import {ChatDialog} from './chat-dialog';
import './donation-webhook-connections.css';

const providers={
  kofi:{
    name:'Ko-fi',secret:'Verification token',
    help:'https://help.ko-fi.com/hc/en-us/articles/360004162298-Does-Ko-fi-have-an-API-or-webhook',
    dashboard:'https://ko-fi.com/manage/webhooks',
    setup:'On the Ko-fi Webhooks page, paste the webhook URL into Webhook URL. Open Advanced to copy the Verification token.',
    test:'Send a test donation from Ko-fi. After it arrives, use Enable live tips to start sending new tips to your alert queue.',
  },
  buymeacoffee:{
    name:'Buy Me a Coffee',secret:'Signing secret',
    help:'https://help.buymeacoffee.com/en/articles/15743173-how-to-setup-and-use-buy-me-a-coffee-webhooks',
    dashboard:'https://www.buymeacoffee.com/dashboard',
    setup:'In your Buy Me a Coffee dashboard, open Integrations and create a webhook. Paste the endpoint URL, subscribe to donation.created, then copy the Signing Secret from the webhook details.',
    test:'Use Send test event in the webhook details and select donation.created. Mymio shows test receipts here.',
  },
  fourthwall:{
    name:'Fourthwall',secret:'Signing secret',
    help:'https://docs.fourthwall.com/webhooks/getting-started',
    dashboard:'https://admin.fourthwall.com',
    setup:'In your Fourthwall dashboard, open Webhooks and add an endpoint. Subscribe to DONATION and copy the webhook Signing secret.',
    test:'Send a test donation event from Fourthwall. Mymio shows test receipts here.',
  }
} satisfies Record<WebhookProvider,object>;

function publicEndpoint(address:string,provider:WebhookProvider){
  try{
    const url=new URL(address.trim());
    return url.protocol==='https:'&&url.href===url.origin+'/'&&!url.username&&!url.password
      ? url.origin+'/webhooks/'+provider : '';
  }catch{return '';}
}

function label(connection:WebhookConnection|undefined,available:boolean){
  if(!available)return 'Unavailable';
  if(!connection)return 'Checking…';
  if(!connection.enabled)return 'Off';
  if(connection.test_mode)return connection.last_test_at?'Test received':'Waiting for test';
  if(connection.last_event_at)return 'Receiving tips';
  return connection.last_test_at?'Ready for tips':'Waiting for delivery';
}

const time=(value:string)=>new Date(value).toLocaleString(undefined,{dateStyle:'short',timeStyle:'short'});

export function DonationWebhookConnections({online,active,onReadyCount}:{
  online:boolean;active:boolean;onReadyCount:(count:number)=>void
}){
  const [status,setStatus]=useState<WebhookStatus|null>(null);
  const [selected,setSelected]=useState<WebhookProvider|null>(null);
  const [editing,setEditing]=useState(false);
  const [address,setAddress]=useState('');
  const [secret,setSecret]=useState('');
  const [busy,setBusy]=useState(false);
  const [readError,setReadError]=useState('');
  const [writeError,setWriteError]=useState('');
  const [feedback,setFeedback]=useState('');
  const version=useRef(0);
  const writing=useRef(false);
  const reading=useRef(false);
  const endpointInput=useRef<HTMLInputElement>(null);
  const listening=status?.listener==='listening';
  const receiverLost=status?.listener==='error';
  const available=online&&!readError&&Boolean(status);
  const state=status?.providers.find(row=>row.id===selected);
  const meta=selected?providers[selected]:null;
  const configuring=!state?.enabled||editing;
  const endpoint=selected?(configuring?publicEndpoint(address,selected):state?.public_url??''):'';
  const relayValid=Boolean(selected&&publicEndpoint(address,selected));
  const port=status?.port??8772;

  const refresh=useCallback(async(signal?:AbortSignal)=>{
    if(!online||!active||writing.current||reading.current||signal?.aborted)return;
    const current=version.current;
    reading.current=true;
    try{
      const next=await readDonationWebhooks(signal);
      if(!signal?.aborted&&current===version.current){setStatus(next);setReadError('');}
    }catch(error){
      if(!signal?.aborted&&current===version.current){
        setReadError((error as {status?:number})?.status===404
          ?'Restart Mymio to load donation webhooks.'
          :'Mymio could not check webhook status. Try refreshing it.');
      }
    }finally{reading.current=false;}
  },[active,online]);

  useEffect(()=>{
    if(!online||!active)return;
    const controller=new AbortController();
    const stop=pollWhileVisible(()=>void refresh(controller.signal),selected||listening?4000:20000);
    return()=>{controller.abort();stop();};
  },[active,listening,online,refresh,selected]);

  useEffect(()=>{
    onReadyCount(online?readyDonationWebhooks(status):0);
  },[online,onReadyCount,status]);

  useEffect(()=>{
    if(active)return;
    setSelected(null);setEditing(false);setSecret('');setAddress('');setFeedback('');setWriteError('');
  },[active]);

  function close(){
    if(writing.current)return;
    setSelected(null);setEditing(false);setSecret('');setAddress('');setFeedback('');setWriteError('');
  }

  function open(provider:WebhookProvider){
    const current=status?.providers.find(row=>row.id===provider);
    setSelected(provider);setEditing(false);setSecret('');setFeedback('');setWriteError('');
    setAddress(current?.public_url?.split('/webhooks/')[0]??'');
    void refresh();
  }

  async function update(action:'enable'|'disable'|'mode',testMode?:boolean){
    if(!selected||!available||writing.current)return;
    if(action==='enable'&&(!relayValid||!secret.trim()))return;
    writing.current=true;
    version.current++;
    setBusy(true);setWriteError('');setFeedback('');
    try{
      const next=await streamControlApi<WebhookStatus>(`${donationWebhookPath}/${selected}${action==='mode'?'/mode':''}`,{
        method:action==='disable'?'DELETE':'PUT',
        headers:donationWebhookHeaders,
        ...(action==='disable'?{}:{body:JSON.stringify(action==='mode'
          ?{test_mode:testMode}:{secret:secret.trim(),public_base_url:new URL(address.trim()).origin})}),
      });
      setStatus(next);setSecret('');setEditing(false);
      if(action==='disable')setFeedback('Webhook disconnected.');
      if(action==='mode')setFeedback(testMode?'Test mode is on.':'Live tips are enabled.');
    }catch(error){
      setWriteError(error instanceof Error?error.message:'Mymio could not update this connection.');
    }finally{
      writing.current=false;setBusy(false);void refresh();
    }
  }

  async function copyEndpoint(){
    try{await navigator.clipboard.writeText(endpoint);setFeedback('Webhook URL copied.');}
    catch{endpointInput.current?.focus();endpointInput.current?.select();setFeedback('Webhook URL selected. Press Ctrl+C to copy it.');}
  }

  function submit(event:FormEvent){
    event.preventDefault();
    void update('enable');
  }

  return <section className="panel donation-webhooks" aria-labelledby="donation-webhooks-title">
    <div className="panel-header"><h2 id="donation-webhooks-title"><Coffee size={17}/>Donation webhooks</h2></div>
    <div className="panel-content">
      <p>Bring tips from creator-support pages into your live alert queue.</p>
      <div className="donation-webhook-providers">
        {(Object.keys(providers) as WebhookProvider[]).map(provider=>{
          const row=status?.providers.find(item=>item.id===provider);
          return <div className="donation-webhook-provider" key={provider}>
            <strong>{providers[provider].name}</strong>
            <span className={`tag ${available&&listening&&row?.enabled&&!row.test_mode&&row.status==='ready'?'success':''}`}>{row?.enabled&&receiverLost?'Receiver offline':label(row,online&&!readError)}</span>
            <button type="button" className="button small" onClick={()=>open(provider)}>
              {row?.enabled?'Manage':'Set up'} {providers[provider].name}
            </button>
          </div>;
        })}
      </div>
      {!online&&<p className="muted">Open Mymio Live to connect a provider.</p>}
      {readError&&<p role="alert">{readError} <button type="button" className="text-button" onClick={()=>void refresh()}><RefreshCw size={14}/>Refresh status</button></p>}
      {status?.listener==='error'&&<p role="alert">{status.message}</p>}
    </div>
    {selected&&meta&&active&&<ChatDialog
      id={`donation-webhook-${selected}`}
      title={`${state?.enabled?'Manage':'Connect'} ${meta.name}`}
      description="New tips follow your saved moderation, voice, and overlay rules."
      onClose={close}
    >
      <form className="donation-webhook-form" onSubmit={submit}>
        <fieldset disabled={busy}>
          <ol>
            <li>
              <label>Your public HTTPS relay<input type="url" autoComplete="off" placeholder="https://tips.example.com" value={address} onChange={event=>{setAddress(event.target.value);setFeedback('');}} disabled={!configuring||!available}/></label>
              <p className="muted">Point your HTTPS relay to Mymio’s dedicated webhook receiver at <code>http://127.0.0.1:{port}</code>. Keep the main Mymio app on your computer.</p>
              {address&&!relayValid&&configuring&&<p className="field-error">Enter the HTTPS address only, without a path, query, or credentials.</p>}
            </li>
            <li>
              <label>Webhook URL<input ref={endpointInput} readOnly value={endpoint} placeholder="Enter your relay address first" onFocus={event=>event.target.select()}/></label>
              <div className="section-row spaced">
                <button type="button" className="button small" disabled={!endpoint} onClick={()=>void copyEndpoint()}><Copy size={14}/>Copy webhook URL</button>
                <a className="text-button" href={meta.dashboard} target="_blank" rel="noreferrer">Open {meta.name} dashboard <ArrowUpRight size={14}/></a>
              </div>
              <p>{meta.setup}</p>
            </li>
            {configuring&&<li>
              <label>{meta.secret}<input type="password" autoComplete="off" spellCheck={false} maxLength={1024} value={secret} onChange={event=>setSecret(event.target.value)} disabled={!available} placeholder="Paste the credential here"/></label>
              <p className="muted">Mymio keeps this credential in memory. Reconnect after restarting Mymio.</p>
            </li>}
          </ol>
          {state?.enabled&&!editing?<div className="donation-webhook-receipts">
            <p><strong>{label(state,available)}</strong>{state.last_test_at&&<> · Last test {time(state.last_test_at)}</>}{state.last_event_at&&<> · Last tip {time(state.last_event_at)}</>}</p>
            {selected==='kofi'&&!state.test_mode
              ?<p>Switch to test mode before sending another Ko-fi dashboard test. Tips received in test mode stay out of the alert queue.</p>
              :<p>{meta.test}</p>}
            {selected==='kofi'&&state.test_mode&&<p>Tips received in test mode stay out of the alert queue.</p>}
            <div className="section-row">
              {selected==='kofi'&&(state.test_mode
                ?<button type="button" className="button primary" disabled={!available||!listening||!state.last_test_at} onClick={()=>void update('mode',false)}>Enable live tips</button>
                :<button type="button" className="button" disabled={!available||!listening} onClick={()=>void update('mode',true)}>Return to test mode</button>)}
              <button type="button" className="button" disabled={!available} onClick={()=>{setEditing(true);setFeedback('');setWriteError('');}}>Edit webhook</button>
              <button type="button" className="button" disabled={!available} onClick={()=>void update('disable')}>Disconnect {meta.name}</button>
            </div>
          </div>:<div className="section-row">
            <button type="submit" className="button primary" disabled={!available||!relayValid||!secret.trim()}><Link2 size={15}/>{editing?'Save webhook changes':`Enable ${meta.name} webhook`}</button>
            {editing&&<button type="button" className="button" onClick={()=>open(selected)}>Cancel changes</button>}
          </div>}
        </fieldset>
        {writeError&&<p className="field-error" role="alert">{writeError}</p>}
        {readError&&<p role="alert">{readError} <button type="button" className="text-button" onClick={()=>void refresh()}><RefreshCw size={14}/>Refresh status</button></p>}
        {status?.listener==='error'&&<p role="alert">{status.message}</p>}
        {feedback&&<p role="status">{feedback}</p>}
        <a className="text-button" href={meta.help} target="_blank" rel="noreferrer">{meta.name} webhook instructions <ArrowUpRight size={14}/></a>
      </form>
    </ChatDialog>}
  </section>;
}
