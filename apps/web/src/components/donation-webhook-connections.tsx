'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {ArrowUpRight,Coffee,Copy,Link2,RefreshCw} from 'lucide-react';
import {streamControlApi} from '@/lib/stream-control-api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {donationWebhookHeaders,donationWebhookPath,readDonationWebhooks,readyDonationWebhooks,type WebhookConnection,type WebhookProvider,type WebhookStatus} from '@/lib/donation-webhook-status';
import {ChatDialog} from './chat-dialog';
import './donation-webhook-connections.css';

type ProviderDetails={
  name:string;
  secret:string;
  help:string;
  dashboard:string;
  setup:string;
  test:string;
  liveModeHelp?:string;
  testModeHelp?:string;
  requiresTest?:boolean;
};

const paidTipModeHelp={
  liveModeHelp:'New payments enter your alert queue and count toward matching goals.',
  testModeHelp:'Enable live tips when you’re ready. To check the connection first, leave test mode on and watch for a payment. Payments received in test mode stay out of alerts and goals.',
};

const providers:Record<WebhookProvider,ProviderDetails>={
  kofi:{
    name:'Ko-fi',secret:'Verification token',
    help:'https://help.ko-fi.com/hc/en-us/articles/360004162298-Does-Ko-fi-have-an-API-or-webhook',
    dashboard:'https://ko-fi.com/manage/webhooks',
    setup:'On the Ko-fi Webhooks page, paste the webhook URL into Webhook URL. Open Advanced to copy the Verification token.',
    test:'Send a test donation from Ko-fi. After it arrives, use Enable live tips to start sending new tips to your alert queue.',
    liveModeHelp:'Switch to test mode before sending another Ko-fi dashboard test. Tips received in test mode stay out of the alert queue.',
    testModeHelp:'Tips received in test mode stay out of the alert queue.',
    requiresTest:true,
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
  },
  streampay:{
    name:'StreamPay',secret:'Webhook signing key',
    help:'https://wiki.streampay.pl/pl/api/webhooks',
    dashboard:'https://panel.streampay.pl',
    setup:'In StreamPay, open Webhooks (Webhooki) and add this URL for message:new. Edit that webhook to copy the signing key (Klucz sygnatury).',
    test:'You can preview the look and sound of an alert in Speech Sandbox without making a payment.',
    ...paidTipModeHelp,
  },
  tipped:{
    name:'Tipped',secret:'Private webhook key',
    help:'https://tipped.pl/blog/webhook-integracja-wplat-w-czasie-rzeczywistym',
    dashboard:'https://panel.tipped.pl/api',
    setup:'Copy this private URL and enable the webhook in Mymio. Then open API in the Tipped dashboard and save it as the webhook address.',
    test:'You can preview the look and sound of an alert in Speech Sandbox without making a payment.',
    ...paidTipModeHelp,
  },
};

const tippedKey=/^[0-9a-f]{48}$/;

function publicRelay(address:string){
  try{
    const url=new URL(address.trim());
    return url.protocol==='https:'&&url.href===url.origin+'/'&&!url.username&&!url.password
      ? url.origin : '';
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
  const [showEndpoint,setShowEndpoint]=useState(false);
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
  const privateEndpoint=selected==='tipped';
  const relay=publicRelay(address);
  const savedKey=privateEndpoint&&editing?state?.public_url?.split('/').at(-1)??'':'';
  const credential=secret.trim()||savedKey;
  const credentialValid=privateEndpoint?tippedKey.test(credential):Boolean(credential);
  const draftEndpoint=relay&&selected&&(!privateEndpoint||credentialValid)
    ? `${relay}/webhooks/${selected}${privateEndpoint?`/${credential}`:''}` : '';
  const endpoint=configuring?draftEndpoint:state?.public_url??'';
  const endpointVisible=!privateEndpoint||!state?.enabled||showEndpoint;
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
    setSelected(null);setEditing(false);setSecret('');setAddress('');setFeedback('');setWriteError('');setShowEndpoint(false);
  },[active]);

  function close(){
    if(writing.current)return;
    setSelected(null);setEditing(false);setSecret('');setAddress('');setFeedback('');setWriteError('');setShowEndpoint(false);
  }

  function open(provider:WebhookProvider){
    const current=status?.providers.find(row=>row.id===provider);
    setSelected(provider);setEditing(false);setSecret('');setFeedback('');setWriteError('');setShowEndpoint(false);
    setAddress(current?.public_url?.split('/webhooks/')[0]??'');
    void refresh();
  }

  function generateKey(){
    const bytes=crypto.getRandomValues(new Uint8Array(24));
    setSecret(Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join(''));
    setFeedback('');setWriteError('');
  }

  function edit(){
    setEditing(true);setShowEndpoint(false);setFeedback('');setWriteError('');
  }

  async function update(action:'enable'|'disable'|'mode',testMode?:boolean){
    if(!selected||!available||writing.current)return;
    if(action==='enable'&&(!relay||!credentialValid))return;
    writing.current=true;
    version.current++;
    setBusy(true);setWriteError('');setFeedback('');
    try{
      const next=await streamControlApi<WebhookStatus>(`${donationWebhookPath}/${selected}${action==='mode'?'/mode':''}`,{
        method:action==='disable'?'DELETE':'PUT',
        headers:donationWebhookHeaders,
        ...(action==='disable'?{}:{body:JSON.stringify(action==='mode'
          ?{test_mode:testMode}:{secret:credential,public_base_url:relay})}),
      });
      setStatus(next);setSecret('');setEditing(false);setShowEndpoint(false);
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
            <span className={`tag ${available&&listening&&row?.enabled&&!row.test_mode&&row.status==='ready'?'success':''}`}>{available&&!row?'Restart required':row?.enabled&&receiverLost?'Receiver offline':label(row,online&&!readError)}</span>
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
      {available&&!state?<p role="status">Restart Mymio to load {meta.name}.</p>:<form className="donation-webhook-form" onSubmit={submit}>
        <fieldset disabled={busy}>
          <ol>
            <li>
              <label>Your public HTTPS relay<input type="url" autoComplete="off" placeholder="https://tips.example.com" value={address} onChange={event=>{setAddress(event.target.value);setFeedback('');}} disabled={!configuring||!available}/></label>
              <p className="muted">Point your HTTPS relay to Mymio’s dedicated webhook receiver at <code>http://127.0.0.1:{port}</code>. Keep the main Mymio app on your computer.</p>
              {address&&!relay&&configuring&&<p className="field-error">Enter the HTTPS address only, without a path, query, or credentials.</p>}
            </li>
            {privateEndpoint&&configuring&&<li>
              <label>{meta.secret}<input type="password" autoComplete="new-password" spellCheck={false} maxLength={48} value={secret} onChange={event=>{setSecret(event.target.value);setFeedback('');}} disabled={!available} placeholder={savedKey?'Keep the current key':'Generate or paste a private key'}/></label>
              <button type="button" className="button small" disabled={!available} onClick={generateKey}>Generate private key</button>
              {secret&&!credentialValid&&<p className="field-error">Use the 48-character key at the end of your saved Tipped webhook URL, or generate a new key.</p>}
              <p className="muted">{savedKey?'Leave this blank to keep your current key. If you change it, update the webhook address in Tipped too.':'Mymio keeps this key in memory. To reconnect after restarting, reuse the key at the end of the webhook URL saved in Tipped.'}</p>
            </li>}
            <li>
              {endpointVisible&&<label>{privateEndpoint?'Private webhook URL':'Webhook URL'}<input ref={endpointInput} readOnly value={endpoint} placeholder={relay&&privateEndpoint?'Generate or paste a key first':'Enter your relay address first'} onFocus={event=>event.target.select()}/></label>}
              <div className="section-row spaced">
                {privateEndpoint&&state?.enabled&&<button type="button" className="button small" aria-expanded={showEndpoint} disabled={!endpoint} onClick={()=>{setShowEndpoint(!showEndpoint);setFeedback('');}}>{showEndpoint?'Hide private URL':'Show private URL'}</button>}
                {endpointVisible&&<button type="button" className="button small" disabled={!endpoint} onClick={()=>void copyEndpoint()}><Copy size={14}/>Copy webhook URL</button>}
                <a className="text-button" href={meta.dashboard} target="_blank" rel="noreferrer">Open {meta.name} dashboard <ArrowUpRight size={14}/></a>
              </div>
              <p>{meta.setup}</p>
              {privateEndpoint&&<p className="muted">Keep this URL private. It gives Tipped access to send alerts to Mymio.</p>}
            </li>
            {configuring&&!privateEndpoint&&<li>
              <label>{meta.secret}<input type="password" autoComplete="off" spellCheck={false} maxLength={1024} value={secret} onChange={event=>setSecret(event.target.value)} disabled={!available} placeholder="Paste the credential here"/></label>
              <p className="muted">Mymio keeps this credential in memory. Reconnect after restarting Mymio.</p>
            </li>}
          </ol>
          {state?.enabled&&!editing?<div className="donation-webhook-receipts">
            <p><strong>{label(state,available)}</strong>{state.last_test_at&&<> · Last test {time(state.last_test_at)}</>}{state.last_event_at&&<> · Last tip {time(state.last_event_at)}</>}</p>
            <p>{!state.test_mode&&meta.liveModeHelp?meta.liveModeHelp:meta.test}</p>
            {state.test_mode&&meta.testModeHelp&&<p>{meta.testModeHelp}</p>}
            <div className="section-row">
              {meta.liveModeHelp&&(state.test_mode
                ?<button type="button" className="button primary" disabled={!available||!listening||(meta.requiresTest&&!state.last_test_at)} onClick={()=>void update('mode',false)}>Enable live tips</button>
                :<button type="button" className="button" disabled={!available||!listening} onClick={()=>void update('mode',true)}>Return to test mode</button>)}
              <button type="button" className="button" disabled={!available} onClick={edit}>Edit webhook</button>
              <button type="button" className="button" disabled={!available} onClick={()=>void update('disable')}>Disconnect {meta.name}</button>
            </div>
          </div>:<div className="section-row">
            <button type="submit" className="button primary" disabled={!available||!relay||!credentialValid}><Link2 size={15}/>{editing?'Save webhook changes':`Enable ${meta.name} webhook`}</button>
            {editing&&<button type="button" className="button" onClick={()=>open(selected)}>Cancel changes</button>}
          </div>}
        </fieldset>
        {writeError&&<p className="field-error" role="alert">{writeError}</p>}
        {readError&&<p role="alert">{readError} <button type="button" className="text-button" onClick={()=>void refresh()}><RefreshCw size={14}/>Refresh status</button></p>}
        {status?.listener==='error'&&<p role="alert">{status.message}</p>}
        {feedback&&<p role="status">{feedback}</p>}
        <a className="text-button" href={meta.help} target="_blank" rel="noreferrer">{meta.name} webhook instructions <ArrowUpRight size={14}/></a>
      </form>}
    </ChatDialog>}
  </section>;
}
