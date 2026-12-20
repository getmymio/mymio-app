'use client';

import {useCallback,useEffect,useRef,useState} from 'react';
import {ArrowRight,Check,RefreshCw} from 'lucide-react';
import {api} from '@/lib/api';
import {readDonationWebhooks,readyDonationWebhooks} from '@/lib/donation-webhook-status';
import {useStreamer} from '@/lib/streamer-context';
import {useHeart} from './workspace';
import {speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import type {ProviderConnection} from './connections';
import type {StreamerTab} from './streamer';

export function StreamerSetupGuide({tab,onNavigate,beforeNavigate}:{tab:StreamerTab;onNavigate:(tab:StreamerTab)=>void;beforeNavigate?:()=>void}){
  const {health,checkpoints,profiles}=useHeart(),{voiceReadiness,voiceCheckError,refreshVoiceReadiness,reloadSettings,setup,dirty,saving,testDraft,loadError}=useStreamer();
  const [providers,setProviders]=useState<number|null>(null),[error,setError]=useState('');
  const request=useRef<AbortController|null>(null),mounted=useRef(false);
  const refresh=useCallback(async()=>{
    if(!health||request.current)return;const controller=new AbortController();request.current=controller;let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},8000);
    try{
      const [sockets,webhooks]=await Promise.all([
        api<ProviderConnection[]>('/api/integrations',{signal:controller.signal}),
        readDonationWebhooks(controller.signal).catch(()=>null)
      ]);
      if(mounted.current&&!controller.signal.aborted){
        setProviders(sockets.filter(item=>item.status==='connected'&&(!item.dispatch_status||item.dispatch_status==='ready')).length+readyDonationWebhooks(webhooks));
        setError('');
      }
    }
    catch{if(mounted.current&&(!controller.signal.aborted||expired)){setProviders(null);setError('Provider status is unconfirmed. Check Connections.');}}
    finally{clearTimeout(timer);if(request.current===controller)request.current=null;}
  },[health]);
  useEffect(()=>{mounted.current=true;const liveStatus=tab==='dashboard'||tab==='connections';if(health&&(providers===null||liveStatus))void refresh();else if(!health)setProviders(null);const timer=liveStatus?setInterval(()=>void refresh(),5000):undefined;return()=>{mounted.current=false;request.current?.abort();request.current=null;if(timer)clearInterval(timer);};},[health,refresh,tab]);
  const configured=Boolean(voiceReadiness?.profile_ids.length);
  const visualOnly=voiceReadiness!==null&&!configured;
  const unavailableVoice=profiles.find(profile=>voiceReadiness?.profile_ids.includes(profile.id)&&!speechRuntimeAvailable(health,checkpoints,profile.checkpoint_id));
  const voiceProblem=voiceReadiness?.issues[0]?.message || (unavailableVoice?`Check the speech runtime for ${unavailableVoice.name} in Models & training.`:'');
  const memoryCheck=voiceReadiness?.issues.some(issue=>issue.code==='insufficient_voice_memory') ||
    voiceReadiness?.warnings?.some(note=>note.code==='voice_memory_recheck');
  const voice=configured&&!voiceProblem;
  const steps=[
    {name:memoryCheck?'Check alert voice':voiceProblem?'Repair alert voice':'Choose alert voice',tab:'voices' as const,ready:voice||(visualOnly&&setup.visualOnly),help:voiceProblem||'Choose who reads donations aloud, or start with a visual alert.'},
    {name:'Check message rules',tab:'moderation' as const,ready:setup.filtersReviewed,help:'Check which words are allowed before a message can appear on stream.'},
    {name:'Add source in OBS',tab:'overlay' as const,ready:setup.obsAdded,help:'Copy your overlay URL into OBS so your scene can show alerts.'},
    {name:'Check a test alert',tab:'dashboard' as const,ready:setup.testChecked,help:'Send a dashboard test while OBS is off air. Check the picture and sound.'},
    {name:'Connect donations',tab:'connections' as const,ready:providers!==null&&providers>0,help:'Connect the donation service you use when you are ready to receive real tips.'},
  ];
  const next=steps.find(step=>!step.ready),complete=steps.filter(step=>step.ready).length;
  const checkingProvider=next?.tab==='connections'&&providers===null;
  const checkingVoice=next?.tab==='voices'&&!voiceReadiness;
  let heading=next?`Next: ${next.name}`:'Stream setup checked';
  let guidance=next?.help??'Your alert is set up. New donations follow your saved rules.';
  if(!health){
    heading='Start Mymio to finish stream setup';guidance='Saved choices are kept.';
  }else if(!setup.ready){
    heading=loadError?'Stream settings unavailable':'Loading stream setup…';guidance=loadError??'Reading your saved settings.';
  }else if(dirty){
    guidance='Close this checklist and save your changes before continuing.';
  }else if(checkingVoice){
    heading=voiceCheckError?'Voice status unavailable':'Checking your alert voice…';
    guidance=voiceCheckError?'Check your saved voices again to continue.':'Reading your saved voice settings.';
  }else if(checkingProvider){
    heading=error?'Donation connection status unavailable':'Checking donation connections…';
    guidance=error||'Looking for a connected donation account.';
  }
  function go(destination:StreamerTab){
    beforeNavigate?.();
    if(destination!==tab)onNavigate(destination);
    requestAnimationFrame(()=>{
      const selector=destination==='connections'?'.connection-provider-navigation [aria-current]':destination==='voices'?'select[aria-label="Default voice"]':destination==='moderation'?'#streamer-message-rules h2':destination==='overlay'?'#overlay-browser-source-url':'.sd-sandbox input';
      const target=document.querySelector<HTMLElement>(selector);
      if(!target)return;
      for(let parent=target.parentElement;parent;parent=parent.parentElement){
        if(parent instanceof HTMLDetailsElement)parent.open=true;
      }
      if(!target.matches('a,button,input,select,textarea,summary'))target.tabIndex=-1;
      target.focus({preventScroll:true});
      if(destination==='dashboard')target.closest('.sd-sandbox')?.scrollIntoView({block:'start'});
      else target.scrollIntoView({block:'center'});
    });
  }
  return <aside className="streamer-setup-guide" aria-label="Stream setup progress">
    <div className="streamer-setup-next"><div><strong>{heading}</strong><p>{guidance}</p></div>
      {health&&setup.ready&&next&&!checkingVoice&&!checkingProvider&&<button type="button" className="button" disabled={dirty||saving} onClick={()=>go(next.tab)}>{next.tab===tab?(next.tab==='dashboard'?'Set up test alert':next.tab==='overlay'?'Open OBS source':next.name):next.name}<ArrowRight size={14}/></button>}
      {health&&(loadError||checkingVoice&&voiceCheckError)&&<button type="button" className="button small" onClick={()=>void reloadSettings()}><RefreshCw size={14}/>{loadError?'Check saved settings again':'Check voice files again'}</button>}
      {checkingProvider&&error&&<button type="button" className="button small" onClick={()=>void refresh()}><RefreshCw size={14}/>Check provider status</button>}
    </div>
    {setup.ready&&tab==='voices'&&voiceReadiness?.issues.map(issue=><p key={issue.message}>{issue.message}</p>)}
    {setup.ready&&tab==='voices'&&voiceReadiness?.warnings?.map(note=><p key={note.message}>{note.message}</p>)}
    {setup.ready&&tab==='voices'&&memoryCheck&&<button type="button" className="button small" onClick={refreshVoiceReadiness}><RefreshCw size={14}/>Check memory again</button>}
    {setup.ready&&tab==='voices'&&voiceProblem&&!voiceReadiness?.issues.length&&<p>{voiceProblem}</p>}
    {tab==='dashboard'&&setup.obsAdded&&!setup.testChecked&&testDraft.feedback?.kind==='sent'&&<p>After your test appears in OBS, confirm it in the test form below.</p>}
    <details><summary>{complete} of 5 ready · Show setup steps</summary><ol>{steps.map(step=><li key={step.name}><span>{step.ready?<Check size={14}/>:<span aria-hidden="true">○</span>}{step.name}{step.ready?' — checked':''}</span><button type="button" className="text-button" onClick={()=>go(step.tab)}>Open {step.name.toLowerCase()}</button></li>)}</ol><p>This browser remembers your confirmations. Confirm a changed source URL in OBS. After saving design changes, check a fresh test alert.</p></details>
    {setup.notice&&<p role="status">{setup.notice}</p>}
  </aside>;
}
