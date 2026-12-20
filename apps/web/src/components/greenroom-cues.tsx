'use client';

import {useEffect,useRef,useState} from 'react';
import {Bell,Copy,MessageSquare,Radio,Volume2} from 'lucide-react';
import {api} from '@/lib/api';
import {appUrl} from '@/lib/application';
import {useHeartOrigin} from '@/lib/use-heart-origin';
import {useHeart} from './workspace';
import './greenroom-cues.css';

type Cue = 'donation'|'chat'|'sound';
const headers = {'X-Mymio-Greenroom':'1'};

export function GreenroomCues({recording}:{recording:boolean}) {
  const origin=useHeartOrigin();
  const {health}=useHeart();
  const online=Boolean(health);
  const [connected,setConnected]=useState(false);
  const [setup,setSetup]=useState(false);
  const [sending,setSending]=useState<Cue|null>(null);
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const [amount,setAmount]=useState('10');
  const [currency,setCurrency]=useState('USD');
  const field=useRef<HTMLInputElement>(null);
  const mounted=useRef(false);
  const url=`${origin}${appUrl('live','/overlay/')}?widget=greenroom`;
  const ready=online&&connected;
  const validAmount=amount.trim()!==''&&Number.isFinite(Number(amount))&&Number(amount)>=0&&Number(amount)<=1000000;

  useEffect(()=>{
    mounted.current=true;
    if(!online){setConnected(false);return ()=>{mounted.current=false;};}
    const controller=new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check(){
      try{
        const response=await api<{connected:boolean}>('/api/greenroom/source',{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(4000)]),cache:'no-store'});
        if(!controller.signal.aborted)setConnected(response.connected);
      }catch{if(!controller.signal.aborted)setConnected(false);}
      if(!controller.signal.aborted&&(setup||recording))timer=setTimeout(check,1600);
    }
    void check();
    return ()=>{mounted.current=false;controller.abort();clearTimeout(timer);};
  },[online,setup,recording]);

  async function copySource(){
    try{await navigator.clipboard.writeText(url);setMessage('Rehearsal source copied.');}
    catch{field.current?.focus();field.current?.select();setMessage('Rehearsal source selected. Press Ctrl+C to copy it.');}
  }

  async function send(kind:Cue){
    if(!ready||!recording||sending||(kind==='donation'&&!validAmount))return;
    setSending(kind);setError('');setMessage('');
    try{
      await api('/api/greenroom/cues',{method:'POST',headers,body:JSON.stringify({kind,...(kind==='donation'?{amount:Number(amount),currency}:{})})});
      if(mounted.current)setMessage(`${kind==='donation'?'Sample donation':kind==='chat'?'Sample chat message':'Audio test tone'} sent to the rehearsal source.`);
    }catch(problem){if(mounted.current)setError(problem instanceof Error?problem.message:'The rehearsal cue could not be sent.');}
    finally{if(mounted.current)setSending(null);}
  }

  return <div className="greenroom-cues">
    <div className="greenroom-cues-heading"><div><h3>Test cues in OBS</h3><p>{recording&&ready?'Speak into your mic, then send one cue at a time. Check the playback afterwards.':'Add the private source once to record a sample donation, chat message, or sound.'}</p></div>
      <span className="greenroom-cue-state" data-connected={ready}><Radio size={14} aria-hidden="true"/>{ready?'Source connected':'Source not connected'}</span>
    </div>
    <details onToggle={event=>setSetup(event.currentTarget.open)}>
      <summary>{ready?'Rehearsal source details':'Set up the rehearsal source'}</summary>
      <ol><li>In OBS, open the scene you want to rehearse and add a new <strong>Browser</strong> source.</li>
        <li>Call it <strong>Mymio Greenroom</strong>. Paste the URL below and set the source to 1920 × 1080 or your canvas size.</li>
        <li>Enable <strong>Control audio via OBS</strong> to check the source in the mixer. Leave your usual alert source in place.</li></ol>
      <div className="copy-field"><input ref={field} readOnly value={url} aria-label="Greenroom browser source URL" spellCheck={false} onFocus={event=>event.currentTarget.select()}/><button className="button small" type="button" onClick={()=>void copySource()}><Copy size={15} aria-hidden="true"/> Copy URL</button></div>
    </details>
    {recording&&ready&&<div className="greenroom-cue-actions">
      <div className="greenroom-donation-cue"><label>Test amount<input type="number" min="0" max="1000000" step=".01" value={amount} onChange={event=>setAmount(event.currentTarget.value)}/></label>
        <label>Currency<select value={currency} onChange={event=>setCurrency(event.currentTarget.value)}>{['USD','EUR','GBP','PLN','SEK'].map(code=><option key={code}>{code}</option>)}</select></label>
        <button className="button small" type="button" onClick={()=>void send('donation')} disabled={!!sending||!validAmount}><Bell size={15} aria-hidden="true"/> Sample donation</button></div>
      <button className="button small" type="button" onClick={()=>void send('chat')} disabled={!!sending}><MessageSquare size={15} aria-hidden="true"/> Sample chat</button>
      <button className="button small" type="button" onClick={()=>void send('sound')} disabled={!!sending}><Volume2 size={15} aria-hidden="true"/> Test tone</button>
      <p>The donation uses your saved amount-based design and intro sound. Test a cloned voice in Voices.</p>
    </div>}
    {recording&&ready&&!validAmount&&<p className="greenroom-cue-error">Enter an amount between 0 and 1,000,000.</p>}
    {message&&<p className="greenroom-cue-message" role="status">{message}</p>}
    {error&&<p className="greenroom-cue-error" role="alert">{error}</p>}
  </div>;
}
