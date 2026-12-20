'use client';
import {AdvancedViewNotice,useInterfaceMode} from './interface-mode';
import { useCallback,useEffect,useId,useRef,useState,type FormEvent,type ReactNode } from 'react';
import { Check,Clock3,LoaderCircle,Pause,Play,RefreshCw,RotateCcw,Save,ShieldCheck,SkipForward,Trash2,Volume2,VolumeX,X } from 'lucide-react';
import { API,api } from '@/lib/api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {useLeaveWarning} from '@/lib/use-leave-warning';
import {elapsedPreparation,type OperatorQueue,type OperatorAlert,type QueueSettings} from '@/lib/live-queue';
import { useHeart } from './workspace';
import {DonationReadingSummary} from './donation-reading-summary';
import {sourcePlaybackLabel} from '@/lib/obs-playback';
import {money,when} from '@/lib/streamer-format';
import {ChatDialog} from './chat-dialog';
import {isGeneralChatModel,type ChatModel} from '@/lib/live-chat';
import {LiveAudioLibrary} from './live-audio-library';
import Link from './app-link';
import './live-panels.css';
import './live-queue-side-panel.css';

type Draft={display_seconds:string;cooldown_seconds:string;max_pending:string;review_mode:QueueSettings['review_mode'];review_model_id?:string|null;prepare_next?:boolean;caption_timing?:QueueSettings['caption_timing'];audio_retention_days?:QueueSettings['audio_retention_days']};
const draftOf=(settings:QueueSettings):Draft=>({display_seconds:String(settings.display_seconds),cooldown_seconds:String(settings.cooldown_seconds),max_pending:String(settings.max_pending),review_mode:settings.review_mode,review_model_id:settings.review_model_id??null,prepare_next:settings.prepare_next??false,caption_timing:settings.caption_timing??'precise',audio_retention_days:settings.audio_retention_days??0});
const message=(error:unknown)=>error instanceof Error?error.message:'The alert queue could not be updated.';
const pending=(item:OperatorAlert)=>['reviewing','held','queued'].includes(item.status);
const alertStatus:Record<OperatorAlert['status'],string>={
  held:'Needs approval',reviewing:'Being checked',queued:'Queued',delivering:'In delivery',delivered:'Delivered',rejected:'Rejected',failed:'Failed'
};
function alertLabel(item:OperatorAlert,donationLabel='Donation'){
  if(item.kind==='avatar_interaction')return 'Avatar interaction';
  return item.is_test?'Test alert':item.kind==='reply'?'AI reply':donationLabel;
}
const queueViews={
  generation:{title:'Speech queue',hint:'Approved alerts move from waiting to generated audio.',empty:'No speech waiting to generate',emptyHelp:'Approved alerts that use a voice appear here.'},
  review:{title:'Alerts awaiting review',hint:'Held alerts stay private until you approve them.',empty:'Nothing waiting for a human decision',emptyHelp:'Messages that need checking or approval will appear here.'},
  pending:{title:'Pending alerts',hint:'Follow messages from review through to the delivery queue.',empty:'No pending alerts',emptyHelp:'Messages appear here while they are being checked or waiting for delivery.'},
  all:{title:'Recent queue activity',hint:'Check what happened to each alert, including rejected messages.',empty:'No recent queue activity',emptyHelp:'Sent tests and donation alerts will appear here.'},
  audio:{title:'Voice errors',hint:'Check alerts with speech or OBS playback problems.',empty:'No recent voice errors',emptyHelp:'Alerts with speech generation or OBS playback issues will appear here.'}
};
type Decision='approve'|'reject'|'hold';
function failedVoice(item:OperatorAlert){
  return item.audio_status==='failed'?item.audio_error||'Speech could not be generated. Check the voice in My Voices.':null;
}
const draftKey=`mymio:live:queue-draft:v1:${API}`;
function AudioTiming({value}:{value:NonNullable<OperatorAlert['audio_timing']>}){
  const phases=value.render_timings;
  const seconds=(number:number|undefined)=>number==null?null:`${number.toFixed(2)} s`;
  const labels:Record<string,string>={pytorch_cpu:'PyTorch CPU',pytorch_cuda:'PyTorch CUDA',pytorch_mps:'Apple GPU',pytorch:'PyTorch',openvino:'OpenVINO',vulkan:'Vulkan',fish_drama3_vulkan:'Fish Audio Drama 3 · Vulkan',fish_drama3_cpu:'Fish Audio Drama 3 · CPU',mixed:'Multiple engines'};
  const times=[
    ['Queued',value.queue_wait_seconds],['Speech plan',value.preparation_seconds],
    ['Wait for engine',value.engine_admission_seconds],['Model load',phases?.load_seconds],
    ['Prepare speech',phases?.preparation_seconds],['Synthesis',phases?.inference_seconds],
    ['Word timing',value.word_alignment_requested===false?undefined:phases?.alignment_seconds],
    ['Engine wait and generation',value.render_service_seconds],['Audio',value.audio_seconds]
  ] as const;
  return <details data-advanced><summary>Speech generation details</summary>
    {value.prepared_ahead&&<p>Prepared ahead · wait in delivery slot {seconds(value.slot_preparation_seconds)}</p>}
    {value.backend_used&&<p>{labels[value.backend_used]??value.backend_used}{value.backend_variant&&<> · {value.backend_variant}</>}
      {value.num_step!=null&&!value.backend_used.startsWith('fish_drama3')&&<> · {value.num_step} steps</>}{value.native_passages!=null&&<> · {value.native_passages} {value.native_passages===1?'passage':'passages'}</>}</p>}
    {value.backend_fallback_reason&&<p>Engine fallback · {value.backend_fallback_reason}</p>}
    {value.word_alignment_requested===false&&<p>Word matching skipped.</p>}
    <ul>{times.filter(([,amount])=>amount!=null).map(([label,amount])=><li key={label}>{label} {seconds(amount)}</li>)}</ul>
  </details>;
}
const sameDraft=(left:Draft,right:Draft)=>left.display_seconds===right.display_seconds&&left.cooldown_seconds===right.cooldown_seconds&&left.max_pending===right.max_pending&&left.review_mode===right.review_mode&&(left.review_model_id===undefined||left.review_model_id===right.review_model_id)&&(left.caption_timing??right.caption_timing)===right.caption_timing&&(left.prepare_next??right.prepare_next)===right.prepare_next&&(left.audio_retention_days??right.audio_retention_days)===right.audio_retention_days;
function storedDraft(value:unknown):value is {version:1;updated_at:number;draft:Draft}{
  if(!value||typeof value!=='object')return false;
  const entry=value as {version?:unknown;updated_at?:unknown;draft?:Partial<Draft>};
  return entry.version===1&&typeof entry.updated_at==='number'&&Number.isFinite(entry.updated_at)&&entry.updated_at<=Date.now()+60000&&Date.now()-entry.updated_at<7*86400000&&Boolean(entry.draft)&&['display_seconds','cooldown_seconds','max_pending'].every(key=>typeof entry.draft?.[key as keyof Draft]==='string'&&String(entry.draft?.[key as keyof Draft]).length<=20)&&['llm','manual','off'].includes(String(entry.draft?.review_mode));
}
function ReviewModelPicker({value,current,onChange}:{value:string|null;current:OperatorQueue['classifier'];onChange:(id:string|null)=>void}){
  const [models,setModels]=useState<ChatModel[]>([]),[failed,setFailed]=useState(false),[attempt,setAttempt]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setFailed(false);
    void api<ChatModel[]>('/api/chat/models',{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted)setModels(result.filter(model=>isGeneralChatModel(model)&&model.status==='ready'));
    }).catch(()=>{if(!controller.signal.aborted)setFailed(true);});
    return()=>controller.abort();
  },[attempt]);
  const effective=models.find(model=>model.id===current?.model_id);
  return <div><label>Review model<select value={value??''} onChange={event=>onChange(event.target.value||null)}>
    <option value="">Automatic for each language</option>
    {value&&!models.some(model=>model.id===value)&&<option value={value}>{value} (saved assignment)</option>}
    {models.map(model=><option value={model.id} key={model.id}>{model.name}</option>)}
  </select><small>Checks donations and companion replies independently of the persona model. An unavailable or incompatible model holds the alert for you.</small></label>
  {current?.language&&<small role="status">Saved reviewer for {current.language.toUpperCase()}: {current.available?effective?.name??current.model_id:'awaiting setup'}.</small>}
  {failed&&<p role="alert">Installed reviewers could not load. <button className="text-button" type="button" onClick={()=>setAttempt(n=>n+1)}>Retry</button></p>}</div>;
}
export function LiveQueueSidePanel({open,onClose,activity}:{open:boolean;onClose:()=>void;activity?:ReactNode}){
  const panel=useRef<HTMLElement>(null),heading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    if(!open)return;
    const opener=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const element=panel.current;
    heading.current?.focus({preventScroll:true});
    return()=>{
      if(opener?.isConnected&&(document.activeElement===document.body||element?.contains(document.activeElement)))opener.focus({preventScroll:true});
    };
  },[open]);
  if(!open)return null;
  return <aside ref={panel} id="live-queue-side-panel" className="live-queue-side-panel" aria-labelledby="live-queue-side-title" onKeyDown={event=>{
    if(event.key==='Escape'&&event.target instanceof Element&&!event.target.closest('dialog[open]')){
      event.preventDefault();event.stopPropagation();onClose();
    }
  }}>
    <header className="live-queue-side-heading">
      <h2 ref={heading} id="live-queue-side-title" tabIndex={-1}>Live queue</h2>
      <Link href="/streamer/?tab=moderation" className="text-button" onNavigate={onClose}>Moderation rules</Link>
      <button type="button" className="icon-button" aria-label="Close live queue" onClick={onClose}><X size={18}/></button>
    </header>
    {activity}
    <LiveQueue drawer/>
  </aside>;
}

export function LiveQueue({drawer=false,suspended=false}:{drawer?:boolean;suspended?:boolean}={}){
  const {advanced,setMode}=useInterfaceMode();
  const {health}=useHeart(),online=Boolean(health);
  const [snapshot,setSnapshot]=useState<OperatorQueue|null>(null),[draft,setDraft]=useState<Draft|null>(null),[loading,setLoading]=useState(false),[action,setAction]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[view,setView]=useState<keyof typeof queueViews>(drawer?'pending':'review');
  const scope=useId();
  const fieldId=(id:string)=>drawer?`${scope}-${id}`:id;
  const suspendedRef=useRef(suspended);suspendedRef.current=suspended;
  const mounted=useRef(false),request=useRef<AbortController|null>(null),version=useRef(0),acting=useRef(false),dirtyRef=useRef(false),latest=useRef(snapshot);latest.current=snapshot;
  const [settingsOpen,setSettingsOpen]=useState(false);
  const [showAudio,setShowAudio]=useState(false);
  const [loadError,setLoadError]=useState(''),[settingsError,setSettingsError]=useState('');
  const [decisionError,setDecisionError]=useState<{id:string;message:string}|null>(null);
  const [replayAlert,setReplayAlert]=useState<OperatorAlert|null>(null);
  const reviewList=useRef<HTMLDivElement>(null);
  const viewHeading=useRef<HTMLHeadingElement>(null),[linkedView,setLinkedView]=useState(0);
  const decisionFocus=useRef<{id:string;neighbours:string[]}|null>(null);
  const [draftReady,setDraftReady]=useState(false),[draftIssue,setDraftIssue]=useState(''),[restored,setRestored]=useState(false),[clearOpen,setClearOpen]=useState(false);
  useEffect(()=>{
    if(drawer)return;
    const follow=()=>{
      const hash=window.location.hash;
      if(hash==='#alert-queue-settings')setSettingsOpen(true);
      if(hash==='#voice-errors'||hash==='#recent-playback'){
        setView(hash==='#voice-errors'?'audio':'all');setLinkedView(current=>current+1);
      }
    };
    follow();window.addEventListener('hashchange',follow);return()=>window.removeEventListener('hashchange',follow);
  },[drawer]);
  useEffect(()=>{if(linkedView)viewHeading.current?.focus();},[linkedView]);
  const clearButton=useRef<HTMLButtonElement>(null),clearHeading=useRef<HTMLHeadingElement>(null);
  const durationInput=useRef<HTMLInputElement>(null),gapInput=useRef<HTMLInputElement>(null),capacityInput=useRef<HTMLInputElement>(null);
  const dirty=Boolean(draft&&snapshot&&!sameDraft(draft,draftOf(snapshot.settings))),hasSnapshot=Boolean(snapshot);
  const pendingCount=(snapshot?.items??[]).filter(pending).length;
  dirtyRef.current=Boolean(draft&&!snapshot)||dirty;
  useLeaveWarning(Boolean(draftIssue&&dirty),'This browser cannot keep your queue draft. Save queue settings before leaving this page.');
  const load=useCallback(async(quiet=false)=>{
    if(suspendedRef.current||request.current||acting.current)return;
    const controller=new AbortController(),token=++version.current;request.current=controller;
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},10000);if(!quiet)setLoading(true);
    try{const value=await api<OperatorQueue>('/api/live/queue?view=operator',{signal:controller.signal});if(!mounted.current||controller.signal.aborted||token!==version.current)return;setSnapshot(value);setLoadError('');if(!dirtyRef.current)setDraft(draftOf(value.settings));if(!quiet)setError('');}
    catch(failure){if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired))setLoadError(expired?'Heart did not return the queue. Your last loaded alerts are kept.':message(failure));}
    finally{clearTimeout(timer);if(token===version.current){request.current=null;if(mounted.current)setLoading(false);}}
  },[]);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;version.current++;request.current?.abort();request.current=null;};},[]);
  useEffect(()=>{
    if(suspended){setDraftReady(false);return;}
    try{
      const raw=sessionStorage.getItem(draftKey);
      const value:unknown=raw&&raw.length<=2000?JSON.parse(raw):null;
      if(storedDraft(value)){dirtyRef.current=true;setDraft(value.draft);setRestored(true);}
      else{
        if(raw)sessionStorage.removeItem(draftKey);
        dirtyRef.current=false;setRestored(false);
        setDraft(latest.current?draftOf(latest.current.settings):null);
      }
    }
    catch{setDraftIssue('This browser could not restore the queue draft. Keep this page open until you save your changes.');}
    setDraftReady(true);
  },[suspended]);
  useEffect(()=>{
    if(!draftReady||suspended)return;
    try{if(draft&&(dirty||!hasSnapshot))sessionStorage.setItem(draftKey,JSON.stringify({version:1,updated_at:Date.now(),draft}));else sessionStorage.removeItem(draftKey);setDraftIssue('');}
    catch{setDraftIssue('This browser cannot keep your queue draft. Save queue settings before leaving this page.');}
  },[draftReady,draft,dirty,hasSnapshot,suspended]);
  useEffect(()=>{if(clearOpen)clearHeading.current?.focus();},[clearOpen]);
  useEffect(()=>{if(!pendingCount)setClearOpen(false);},[pendingCount]);
  useEffect(()=>{
    if(!online||suspended)return;
    let first=true;
    const stop=pollWhileVisible(()=>{void load(!first);first=false;},2000);
    return()=>{
      stop();
      if(!acting.current&&request.current){
        version.current++;request.current.abort();request.current=null;
        if(mounted.current)setLoading(false);
      }
    };
  },[online,load,suspended]);
  async function mutate(path:string,label:string,body?:unknown,decisionId?:string){
    if(!online||suspendedRef.current||acting.current)return false;acting.current=true;request.current?.abort();request.current=null;
    const settings=path.endsWith('/settings');
    const replace=settings||path.endsWith('/generation')||path.endsWith('/mute');
    if(settings)setSettingsError('');
    const token=++version.current,controller=new AbortController();request.current=controller;setAction(path);setError('');setDecisionError(null);setNotice('');
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},15000);
    const actionUrl=settings?path:`${path}?view=operator`;
    try{const value=await api<OperatorQueue|OperatorAlert|QueueSettings>(actionUrl,{method:replace?'PUT':'POST',signal:controller.signal,...(body?{body:JSON.stringify(body)}:{})});if(!mounted.current||token!==version.current||controller.signal.aborted)return false;
      if('items'in value)setSnapshot(value);
      else if('review_mode'in value){setSnapshot(current=>current?{...current,settings:value}:current);setDraft(draftOf(value));dirtyRef.current=false;}
      else if('id'in value)setSnapshot(current=>current?{...current,items:current.items.map(item=>item.id===value.id?value:item)}:current);
      setNotice(label);if(path.endsWith('/clear'))setClearOpen(false);
      return true;
    }catch(failure){
      if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired)){
        const reason=expired?settings?'Mymio did not confirm the save. Your draft is still here.':'Mymio did not confirm this action. Refresh the queue before trying again.':message(failure);
        if(settings)setSettingsError(reason);
        else if(decisionId)setDecisionError({id:decisionId,message:reason});
        else setError(reason);
      }
      return false;
    }
    finally{clearTimeout(timer);if(token===version.current){request.current=null;acting.current=false;if(mounted.current){setAction('');setLoading(false);void load(true);}}}
  }
  const change=(patch:Partial<Draft>)=>{dirtyRef.current=true;setDraft(current=>current?{...current,...patch}:current);setRestored(false);setSettingsError('');};
  const invalidDuration=Boolean(draft&&(!draft.display_seconds.trim()||!Number.isFinite(Number(draft.display_seconds))||Number(draft.display_seconds)<2||Number(draft.display_seconds)>120));
  const invalidGap=Boolean(draft&&(!draft.cooldown_seconds.trim()||!Number.isFinite(Number(draft.cooldown_seconds))||Number(draft.cooldown_seconds)<0||Number(draft.cooldown_seconds)>60));
  const invalidCapacity=Boolean(draft&&(!draft.max_pending.trim()||!Number.isInteger(Number(draft.max_pending))||Number(draft.max_pending)<1||Number(draft.max_pending)>200));
  const invalidDraft=invalidDuration||invalidGap||invalidCapacity;
  function repairTiming(){
    setMode('advanced');
    requestAnimationFrame(()=>{const field=invalidDuration?durationInput.current:invalidGap?gapInput.current:capacityInput.current;field?.scrollIntoView({block:'center'});field?.focus({preventScroll:true});});
  }
  async function save(event:FormEvent){
    event.preventDefault();
    if(!draft||!latest.current||invalidDraft)return;
    const settings=latest.current.settings;
    await mutate('/api/live/queue/settings','Queue timing and review settings saved.',{
      ...(!latest.current.generation?{paused:settings.paused}:{}),
      display_seconds:Number(draft.display_seconds),cooldown_seconds:Number(draft.cooldown_seconds),
      max_pending:Number(draft.max_pending),review_mode:draft.review_mode,review_model_id:draft.review_model_id===undefined?settings.review_model_id:draft.review_model_id,
      prepare_next:draft.prepare_next??settings.prepare_next??false,caption_timing:draft.caption_timing??settings.caption_timing??'precise',
      audio_retention_days:draft.audio_retention_days??settings.audio_retention_days??0,
    });
  }
  const elapsed=elapsedPreparation(snapshot?.active);
  const generation=snapshot?.generation,generated=new Set(generation?.ready_ids),waiting=new Set(generation?.waiting_ids),deferred=new Set(generation?.deferred_ids);
  const rows=snapshot?.items??[];
  const byId=new Map(rows.map(item=>[item.id,item]));
  const generating=generation?.active_id?byId.get(generation.active_id)??(snapshot?.active?.id===generation.active_id?snapshot.active:null):null;
  const speechRows=Array.from(new Set([generation?.active_id,...generated,...waiting,...deferred])).map(id=>id?byId.get(id):undefined)
    .filter((item):item is OperatorAlert=>item!==undefined&&['queued','delivering'].includes(item.status));
  const items=view==='generation'?speechRows:rows.filter(item=>view==='review'?['held','reviewing'].includes(item.status):view==='pending'?pending(item):view==='audio'?(item.audio_status==='failed'||item.playback?.state==='failed'||item.playback?.state==='blocked'||item.playback?.intro_skipped===true):true);
  function decide(item:OperatorAlert,decision:Decision){
    if(!online||acting.current)return;
    const index=items.findIndex(row=>row.id===item.id);
    decisionFocus.current={id:item.id,neighbours:[...items.slice(index+1),...items.slice(0,index).reverse()].map(row=>row.id)};
    const result={approve:'Alert approved for the shared queue.',hold:'Alert held for review.',reject:'Alert rejected. It will not be shown or spoken.'};
    void mutate(`/api/live/queue/${encodeURIComponent(item.id)}/${decision}`,result[decision],undefined,item.id);
  }
  function itemActions(item:OperatorAlert){
    const unpublished=item.status==='delivering'&&['waiting_scene','preparing'].includes(item.delivery_phase??'');
    const allowed=pending(item)||unpublished;
    if(view==='all'&&item.kind!=='avatar_interaction'&&(item.status==='delivered'||item.delivery_phase==='skipped')){
      return <div className="live-queue-actions"><button type="button" className="button small" disabled={!online||!!action} onClick={()=>{setDecisionError(null);setReplayAlert(item);}}><RotateCcw size={14}/>Replay alert</button></div>;
    }
    if(!allowed)return null;
    const review=['held','reviewing'].includes(item.status);
    return <div className="live-queue-actions">
      {review&&<button className="button" disabled={!online||!!action||Boolean(item._analysis_pending)} aria-describedby={item._analysis_pending?fieldId(`checking-${item.id}`):undefined} onClick={()=>decide(item,'approve')}><Check size={14}/>Approve alert</button>}
      {generation&&(['queued','reviewing'].includes(item.status)||unpublished)&&<button className="button" disabled={!online||!!action} onClick={()=>decide(item,'hold')}><Pause size={14}/>Hold for review</button>}
      {(!unpublished||generation||item.delivery_phase==='waiting_scene')&&<button className="button" disabled={!online||!!action} onClick={()=>decide(item,'reject')}><X size={14}/>Reject alert</button>}
    </div>;
  }
  useEffect(()=>{
    const pendingFocus=decisionFocus.current;
    if(action||!pendingFocus||!snapshot||!reviewList.current)return;
    decisionFocus.current=null;
    const rows=Array.from(reviewList.current.querySelectorAll<HTMLElement>('[data-alert-id]'));
    const available=new Map(rows.map(row=>[row.dataset.alertId,row]));
    const same=available.get(pendingFocus.id);
    // Leave someone who moved away during the request in their new control.
    if(document.activeElement!==document.body&&!same?.contains(document.activeElement))return;
    const next=pendingFocus.neighbours.find(id=>available.has(id));
    const target=same?.querySelector<HTMLElement>('[data-decision-error]')??same??available.get(next)??rows[0]??reviewList.current.querySelector<HTMLElement>('h3');
    target?.focus();
  },[action,snapshot]);
  const outsideDecisionError=decisionError&&!items.some(item=>item.id===decisionError.id)?decisionError.message:'';
  const queueHeld=snapshot?.settings.generation_paused===true;
  const prepareWhilePaused=snapshot?.settings.generate_while_paused===true;
  function itemStatus(item:OperatorAlert){
    if(item.delivery_phase==='skipped')return 'Skipped';
    if(['queued','delivering'].includes(item.status)){
      if(generation?.active_id===item.id)return 'Generating audio';
      if(generated.has(item.id))return 'Audio ready';
      if(deferred.has(item.id))return 'Waiting for playback';
      if(waiting.has(item.id))return 'Waiting for speech';
    }
    return alertStatus[item.status];
  }
  return <div hidden={suspended} className={drawer?'live-flow-grid live-queue-in-drawer':'live-flow-grid live-queue-page'}>
    <section className="panel live-queue-panel" id={fieldId('alert-review')} aria-label="Alert review queue"><div className="panel-header"><h2 ref={viewHeading} tabIndex={-1} id={view==='audio'?fieldId('voice-errors'):view==='all'?fieldId('recent-playback'):undefined}><ShieldCheck size={18}/>{queueViews[view].title}</h2><div className="live-queue-header-actions"><button type="button" className="button small" onClick={()=>setSettingsOpen(true)}><Clock3 size={15}/>Queue settings{dirty?' (unsaved)':''}</button><button className="icon-button" aria-label="Refresh alert queue" disabled={!online||loading||!!action} onClick={()=>void load()}><RefreshCw size={16} className={loading?'spin':undefined}/></button></div></div><div className="panel-content">
      <p>{queueViews[view].hint}</p>
      {!online&&<p className="notice" role="status">Connect Mymio Heart to load and manage the alert queue.</p>}
      {(error||loadError||outsideDecisionError)&&<p className="notice error-text" role="alert">{error||loadError||outsideDecisionError}</p>}
      {snapshot?.message&&<p className="notice" role="status">{snapshot.message}</p>}{notice&&<p className="live-inline-success" role="status">{notice}</p>}
      {loading&&!snapshot&&<p role="status"><LoaderCircle className="spin" size={16}/>Loading the queue...</p>}
      {snapshot&&<>
      <div className="live-queue-counts"><span data-attention={snapshot.counts.held>0||undefined}><strong>{snapshot.counts.held}</strong>need approval</span><span><strong>{snapshot.counts.reviewing}</strong>being checked</span><span><strong>{snapshot.counts.queued}</strong>queued</span></div>
      {snapshot.counts.failed>0&&<button type="button" className="text-button" onClick={()=>setView('all')}>See failed deliveries ({snapshot.counts.failed}) in recent activity</button>}
      <div className="live-queue-operations">
        <div className="live-queue-actions">
          <button className="button" disabled={!online||!!action} onClick={()=>void mutate(`/api/live/queue/${snapshot.settings.paused?'resume':'pause'}`,snapshot.settings.paused?'Upcoming alerts resumed.':'Upcoming alerts paused. The current alert will finish.')}>{snapshot.settings.paused?<Play size={14}/>:<Pause size={14}/>} {snapshot.settings.paused?'Resume upcoming alerts':'Pause upcoming alerts'}</button>
          <button type="button" className="button" disabled={!online||!!action} onClick={()=>void mutate('/api/live/queue/mute',snapshot.muted?'Alert audio is on.':'Alert audio is muted. Alerts will still appear.',{muted:!snapshot.muted})}>{snapshot.muted?<VolumeX size={14}/>:<Volume2 size={14}/>} {snapshot.muted?'Unmute alert audio':'Mute alert audio'}</button>
          <button className="button" disabled={!online||!!action||!snapshot.items.some(pending)} ref={clearButton} onClick={()=>setClearOpen(true)}><Trash2 size={14}/>Clear pending alerts</button>
        </div>
        {snapshot.muted&&<p className="notice" role="status">Alert audio is muted. The queue still shows alerts on your overlay.</p>}
        <p className="muted" role="status">{snapshot.scene?.paused?snapshot.scene.message:snapshot.settings.paused?'Upcoming alerts are paused. The current alert can finish.':'The shared queue delivers one alert at a time.'}</p>
      </div>
      {generation&&<section className="live-generation-queue" aria-label="Speech generation controls">
        <div className="live-generation-heading">
          <div>
            <h3>Speech generation</h3>
            <p className="muted" role="status">
              {generation.active_id?`${queueHeld?'Finishing':'Generating'}${generating?.user?` · ${generating.user}`:''}`:
                queueHeld?'On hold':snapshot.scene?.paused?'Waiting for OBS':snapshot.settings.paused&&!prepareWhilePaused?'Waiting for playback to resume':
                  generation.buffer_full&&generation.waiting_count?'Waiting for playback to free space':generation.waiting_count?'Waiting to generate':'Idle'}
              {` · ${generation.waiting_count} waiting · ${generated.size} audio ready`}
            </p>
          </div>
          <button type="button" className="button small" disabled={!online||!!action} onClick={()=>void mutate('/api/live/queue/generation',queueHeld?'Generation resumed.':'New generation is on hold.',{generation_paused:!queueHeld})}>
            {queueHeld?<Play size={14}/>:<Pause size={14}/>} {queueHeld?'Resume generation':'Hold generation'}
          </button>
        </div>
        <label className="check-label live-generation-setting"><input type="checkbox" checked={prepareWhilePaused} disabled={!online||!!action} onChange={event=>{
          const enabled=event.currentTarget.checked;
          void mutate('/api/live/queue/generation',enabled?'Approved alerts can generate while playback is paused.':'Generation will wait when playback is paused.',{generate_while_paused:enabled});
        }}/>Generate while playback is paused</label>
        <p className="muted">{queueHeld?'New speech waits. Ready alerts can still play when playback is enabled.':
          generation.buffer_full&&generation.waiting_count?'Resume playback to make room for more prepared audio.':'Alerts cleared by your review policy can generate. Paused playback keeps audio in the queue.'}</p>
      </section>}
      {snapshot.scene?.paused&&<p><Link href="/streamer/?tab=connections">Check OBS connection</Link> or <Link href="/streamer/?tab=overlay">change scene rules</Link>.</p>}
      {clearOpen&&pendingCount>0&&<div className="live-clear-confirm" role="group" aria-label="Confirm clearing pending alerts"><h3 ref={clearHeading} tabIndex={-1}>Reject all {pendingCount} pending {pendingCount===1?'alert':'alerts'}?</h3><p>This includes held messages waiting for review. The active alert, contributions and goals are kept. Any new pending alerts arriving before you confirm are included.</p><div className="live-queue-actions"><button className="button" disabled={!online||!!action} onClick={()=>void mutate('/api/live/queue/clear','Pending alerts cleared. The active alert is kept.')}><Trash2 size={14}/>Reject all pending alerts</button><button type="button" className="button" disabled={!!action} onClick={()=>{setClearOpen(false);clearButton.current?.focus();}}>Cancel queue clear</button></div></div>}
      {snapshot.active&&<div className="live-active-alert"><span className="tag">{snapshot.active.delivery_phase==='waiting_scene'?'WAITING':snapshot.active.delivery_phase==='preparing'?'PREPARING':snapshot.active.delivery_phase==='cooldown'?'COOLDOWN':'ON AIR'}</span><strong>{snapshot.active.user}</strong><p>{snapshot.active.text}</p>
        {snapshot.active.delivery_phase==='displaying'&&snapshot.active.kind!=='avatar_interaction'&&<div className="live-queue-actions"><button type="button" className="button small" disabled={!online||!!action} onClick={()=>{
          const active=snapshot.active;
          if(active)void mutate(`/api/live/queue/${encodeURIComponent(active.id)}/skip`,'Current alert skipped.');
        }}><SkipForward size={14}/>Skip current alert</button></div>}
        {snapshot.active.delivery_phase==='waiting_scene'&&<p role="status">{snapshot.active.kind==='avatar_interaction'?'The effect is waiting for the queue or OBS scene to resume.':'Speech is prepared and waiting for the queue or OBS scene to resume.'}</p>}
        {snapshot.active.delivery_phase==='preparing'&&snapshot.active.kind!=='avatar_interaction'&&<p role="status">Preparing speech. The overlay appears when audio is ready and playback permits.</p>}
        <small>{alertLabel(snapshot.active,'Contribution alert')} · {snapshot.active.kind==='avatar_interaction'?'Visual effect':snapshot.active.audio_status==='ready'?'Generated audio ready':snapshot.active.audio_status==='visual_only'?'Visual alert':snapshot.active.audio_status==='failed'?'Visual alert only':snapshot.active.delivery_phase==='preparing'?'Preparing audio':'Audio preparation status unavailable'}</small>{elapsed&&<small>{elapsed}</small>}{failedVoice(snapshot.active)&&<p className="notice" role="status">{failedVoice(snapshot.active)}</p>}{generation&&!items.some(item=>item.id===snapshot.active?.id)&&itemActions(snapshot.active)}</div>}
      {snapshot.settings.review_mode==='off'&&<div className="live-chat-note" role="status"><strong>Stream review is off.</strong><p>New alerts enter the shared queue without AI or human review. Your saved word filters still apply. Facecast notes wait for approval if no moderation filter is active. The companion’s Standard mode checks its own replies before sending them to the queue. Held alerts still need a decision.</p></div>}
      {snapshot.settings.review_mode==='llm'&&!snapshot.classifier?.available&&<div className="notice" role="status"><strong>Automatic review is unavailable.</strong><p>{snapshot.classifier?.message||'Alerts that need AI review are held for a human decision.'}</p></div>}
      <label className="spaced live-queue-view-control">Queue view<select aria-label="Queue view" data-guide-navigation="queue-view" value={view} onChange={event=>setView(event.target.value as typeof view)}>
        <option value="review">Messages under review</option><option value="pending">All pending alerts</option><option value="all">Recent queue activity</option><option value="audio">Voice errors</option>
        {generation&&<option value="generation">Speech generation</option>}
      </select></label>
      <div className="live-review-list" ref={reviewList}>{items.map(item=><article className="live-review-alert" key={item.id} data-alert-id={item.id} tabIndex={-1} aria-label={`Alert from ${item.user}`}>
        <div><strong>{item.user}</strong><span className={`live-status status-${item.status}`}>{itemStatus(item)}</span></div>
        <small>{alertLabel(item)}{item.kind==='donation'&&item.amount!=null&&item.currency&&` · ${money(item.amount,item.currency)}`}{item.created_at&&<> · <time dateTime={item.created_at}>{when(item.created_at)}</time></>}</small>
        <p>{item.text}</p>{item.kind!=='avatar_interaction'&&<DonationReadingSummary item={item}/>}
        {item.playback&&item.delivery_phase!=='skipped'&&<small>{sourcePlaybackLabel(item.playback)}</small>}
        {failedVoice(item)&&<p className="notice">Visual alert only. {failedVoice(item)}</p>}
        {item.reviewed_by&&<small>Reviewed by {item.reviewed_by==='human'?'a human':'the local model'}</small>}
        {!item.reviewed_by&&['queued','delivering','delivered'].includes(item.status)&&<small>Not reviewed</small>}
        {item.review_reason&&<p className="live-review-reason">{item.review_reason}</p>}
        {item._analysis_pending&&<p id={fieldId(`checking-${item.id}`)} className="muted">Mymio is preparing the message. You can approve it once the check finishes.</p>}
        {itemActions(item)}
        {decisionError?.id===item.id&&<p className="notice error-text" data-decision-error tabIndex={-1} role="alert">{decisionError.message}</p>}
        {item.audio_timing&&<AudioTiming value={item.audio_timing}/>}
      </article>)}{!items.length&&<div className="live-quiet-state"><ShieldCheck size={28}/><h3 tabIndex={-1}>{queueViews[view].empty}</h3><p>{queueViews[view].emptyHelp}</p></div>}</div></>}
    </div></section>
    {replayAlert&&<ChatDialog id={fieldId('replay-alert')} size="compact" title="Replay alert" closeLabel="Close replay confirmation" onClose={()=>{if(!action)setReplayAlert(null);}}>
      <p>Replay the alert from <strong>{replayAlert.user}</strong>? This adds a test alert that follows your current moderation and voice settings. It can appear in OBS when the queue reaches it and leaves donation totals unchanged.</p>
      {decisionError?.id===replayAlert.id&&<p className="notice error-text" role="alert">{decisionError.message}</p>}
      <div className="live-queue-actions"><button type="button" className="button primary" disabled={!online||!!action} onClick={async()=>{
        if(await mutate(`/api/live/queue/${encodeURIComponent(replayAlert.id)}/replay`,'Replay added to the queue as a test alert.',undefined,replayAlert.id))setReplayAlert(null);
      }}><RotateCcw size={14}/>Queue replay</button><button type="button" className="button" disabled={!!action} onClick={()=>setReplayAlert(null)}>Cancel</button></div>
    </ChatDialog>}
    <ChatDialog id={fieldId('queue-configuration')} title="Queue settings" open={settingsOpen} closeLabel="Close queue settings" onClose={()=>setSettingsOpen(false)}><section className="panel" id={fieldId('alert-queue-settings')} aria-label="Queue timing and review"><div className="panel-header"><h2><Clock3 size={18}/>Timing and moderation</h2></div><div className="panel-content"><p>These settings apply to future alerts in every Browser Source. Audio finishes before an alert exits.</p>{draftIssue&&<p className="notice error-text" role="alert">{draftIssue}</p>}{restored&&dirty&&<p className="notice" role="status">Your unfinished queue settings were restored. Review them before saving; live alerts still use the saved settings.</p>}{draft&&snapshot?<><form noValidate={!advanced} onSubmit={event=>void save(event)}><fieldset disabled={!online||!!action||!draftReady} className="live-form-fields">
      <label data-advanced>Visible duration (seconds)<input ref={durationInput} aria-label="Visible duration (seconds)" aria-invalid={invalidDuration} aria-describedby={`${fieldId('queue-duration-help')}${invalidDuration?` ${fieldId('queue-settings-validation')}`:''}`} type="number" required min={2} max={120} step={.5} value={draft.display_seconds} onChange={event=>change({display_seconds:event.target.value})}/><small id={fieldId('queue-duration-help')}>Speech can extend this duration. Entry and exit animation follow the saved design.</small></label>
      <label data-advanced>Gap between alerts (seconds)<input ref={gapInput} aria-label="Gap between alerts (seconds)" aria-invalid={invalidGap} aria-describedby={invalidGap?fieldId('queue-settings-validation'):undefined} type="number" required min={0} max={60} step={.5} value={draft.cooldown_seconds} onChange={event=>change({cooldown_seconds:event.target.value})}/></label>
      <label>Review mode<select aria-label="Review mode" value={draft.review_mode} onChange={event=>change({review_mode:event.target.value as Draft['review_mode']})}><option value="llm">Local AI review, with human fallback</option><option value="manual">Hold every alert for a human</option><option value="off">Off - send alerts without review</option></select><small>Private AI topic preferences are separate. Changing this mode does not approve messages already held or previously blocked by review.</small></label>
      {settingsOpen&&draft.review_mode==='llm'&&<ReviewModelPicker value={draft.review_model_id===undefined?snapshot.settings.review_model_id??null:draft.review_model_id} current={snapshot.classifier} onChange={review_model_id=>change({review_model_id})}/>}
      <label data-advanced>Maximum pending alerts<input ref={capacityInput} aria-label="Maximum pending alerts" aria-invalid={invalidCapacity} aria-describedby={invalidCapacity?fieldId('queue-settings-validation'):undefined} type="number" required min={1} max={200} value={draft.max_pending} onChange={event=>change({max_pending:event.target.value})}/></label>
      <div className="live-queue-speech-timing" data-advanced role="group" aria-labelledby={fieldId('live-queue-speech-timing-title')}>
        <h3 id={fieldId('live-queue-speech-timing-title')}>Speech and caption timing</h3>
        <label>Live caption timing<select aria-label="Live caption timing" aria-describedby={fieldId('live-caption-timing-help')} value={draft.caption_timing??snapshot.settings.caption_timing??'precise'} onChange={event=>change({caption_timing:event.target.value as QueueSettings['caption_timing']})}><option value="precise">Precise · match words to the recording</option><option value="fast">Approximate · start sooner</option></select>
          <small id={fieldId('live-caption-timing-help')}>Approximate timing saves a word-matching pass for overlays that reveal text as you speak. It changes when words appear and keeps the speech audio the same. Full-message overlays already skip word matching.</small>
        </label>
        <label><span><input type="checkbox" aria-label="Prepare the next reviewed voice while an alert plays" aria-describedby={fieldId('live-prepare-next-help')} checked={draft.prepare_next??snapshot.settings.prepare_next??false} onChange={event=>change({prepare_next:event.target.checked})}/> Prepare the next reviewed voice while an alert plays</span>
          <small id={fieldId('live-prepare-next-help')}>Render one approved alert early to reduce the gap between alerts. This uses processing resources during playback and keeps the queue order.</small>
        </label>
      </div>
      <label data-advanced>Keep generated Live audio<select value={draft.audio_retention_days??snapshot.settings.audio_retention_days??0} onChange={event=>change({audio_retention_days:Number(event.target.value) as QueueSettings['audio_retention_days']})}><option value={0}>Until I change this setting</option><option value={1}>1 day</option><option value={7}>7 days</option><option value={30}>30 days</option></select><small>Saving a time limit removes expired Live recordings, including on the next startup. Mark recordings you want to keep before saving. Studio, reference audio and older untracked files are preserved.</small></label>
      {invalidDraft&&<div id={fieldId('queue-settings-validation')} className="notice error-text" role="status"><strong>Check these settings before saving</strong><ul>{invalidDuration&&<li>Enter a visible duration from 2 to 120 seconds.</li>}{invalidGap&&<li>Enter a gap from 0 to 60 seconds. Use 0 for no gap.</li>}{invalidCapacity&&<li>Enter a whole number from 1 to 200 for maximum pending alerts.</li>}</ul><p>Your saved queue settings still apply. Your unfinished choices are kept.</p>{!advanced&&<button type="button" className="button" onClick={repairTiming}>Fix timing in Advanced</button>}</div>}
      {settingsError&&<p className="notice error-text" role="alert">{settingsError}</p>}
      <div className="live-queue-settings-actions">
        <p className="muted" role="status">{dirty?'Unsaved queue settings':'Queue settings saved'}</p>
        <div>
          <button className="button primary" aria-describedby={invalidDraft?fieldId('queue-settings-validation'):undefined} disabled={!dirty||invalidDraft||!!action||!online||!draftReady}>{action.endsWith('/settings')?<LoaderCircle size={14} className="spin"/>:<Save size={14}/>}Save queue settings</button>
          {dirty&&<button type="button" className="button" onClick={()=>{dirtyRef.current=false;setDraft(draftOf(snapshot.settings));setRestored(false);setSettingsError('');setNotice('Queue draft discarded. Saved timing and review settings are shown.');}}>Discard queue draft</button>}
        </div>
      </div>
      </fieldset></form></>:loadError&&online?<div role="alert" className="notice error-text">{loadError} <button type="button" className="button small" disabled={loading} onClick={()=>void load()}>Retry queue settings</button></div>:<p className="muted" role="status">{online?'Loading your saved queue settings…':'Start Mymio to load your saved queue settings.'}</p>}</div></section>
    {advanced&&<details open={showAudio} onToggle={event=>setShowAudio(event.currentTarget.open)}><summary>Listen to or keep alert recordings</summary>{settingsOpen&&showAudio&&<LiveAudioLibrary/>}</details>}
    <AdvancedViewNotice title="Alert timing and queue capacity">Advanced includes timing and queue capacity. Your draft is kept when this dialog closes.</AdvancedViewNotice></ChatDialog>
  </div>;
}
