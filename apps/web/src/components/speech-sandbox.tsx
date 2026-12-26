'use client';
import {overlayEntryOptions,overlayExitOptions,overlayTextOptions} from '@/lib/overlay-options';
import {Suspense,useCallback,useEffect,useEffectEvent,useMemo,useRef,useState,type FormEvent,type ReactNode,type Ref} from 'react';
import {useSearchParams} from 'next/navigation';
import dynamic from 'next/dynamic';
import {ArrowDownToLine,AudioLines,Check,ChevronRight,FlaskConical,Headphones,LoaderCircle,MessageSquare,RefreshCw,SlidersHorizontal,Sparkles,Square,Trash2,Volume2} from 'lucide-react';
import Link from '@/components/app-link';
import {API,api,mediaUrl,saveFile} from '@/lib/api';
import type {Appearance,Job} from '@/lib/api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {FISH_ACTING_CUES,fishMoodSummary,withoutFishMood,type DeliveryPlan,type SpeechRenderGrouping} from '@/lib/speech-expression';
import {chatModelSupports,chatPersonaPriority,chatRequestedModel,isGeneralChatModel,personaDonationLabels,type ChatModel,type Persona} from '@/lib/live-chat';
import {OPTIONAL_READING_HELP,REACTION_READING_CHOICES,REACTION_SOUND_HELP,SEVEN_TV_READING_CHOICES,analysisLanguages,analysisProblem,reactionReadingMode} from '@/lib/donation-analysis';
import {actionFormIssue,actionPromptForLanguage,chatActionLanguage,parseActionTags,type ChatAction} from '@/lib/chat-actions';
import {copySandbox,expressiveSandbox,initialSandbox,normalizedSandbox,renderSandboxAudio,SandboxRenderUnconfirmed,sandboxEffectiveLanguage,sandboxLanguageChoice,sandboxExamples,sandboxProblem,sandboxSpeechLanguage,sandboxVoiceExample,validSandboxDraft,type SandboxAudio,type SandboxConfig,type SandboxDraft,type SandboxInput,type SandboxKind,type SandboxReceipt,type SandboxRenderAttempt,type SandboxRenderProgress,type SandboxStage,type SandboxPersonaPreset} from '@/lib/speech-sandbox';
import {durationLabel,speechWorkPosition} from '@/lib/observability';
import {application} from '@/lib/application';
import {FISH_DRAMA3_CHECKPOINT,isReadyVoiceCheckpoint,speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import {defaultAppearance} from '@/lib/streamer-defaults';
import {OverlayAvatarPicker,builtInAvatarPatch} from './overlay-avatar-picker';
import {restoreGeneration,VoiceGenerationControls} from './voice-generation-controls';
import {keepReviewSource} from '@/lib/review-audition';
import {SandboxOverlayPreview} from './sandbox-overlay-preview';
import {ProcessGuide} from './process-guide';
import {SandboxPersonaPicker} from './sandbox-persona-picker';
import {SandboxPersonaAvatar} from './sandbox-persona-avatar';
import {PersonaDonationModeFields} from './persona-donation-mode';
import {PersonaCharacterControls,normalizePersonaCharacterControls,type PersonaCharacterSettings} from './persona-character-controls';
import {ReplyFactSources,newsReplyLabel,personaReplyLabel} from './reply-fact-sources';
import {VoicePreviewPlayer,localPreviewAudio} from './voice-preview-player';
import {VoiceListeningComparison} from './voice-listening-comparison';
import {VoiceGenerationSettingsModal} from './voice-generation-settings-modal';
import {NativeSpeechTags} from './native-speech-tags';
import {FishMoodControls} from './fish-mood-controls';
import {PronunciationDictionaries} from './pronunciation-dictionaries';
import {ProcessingPresetPanel} from './processing-presets';
import {captureProcessing,loadProcessing,type ProcessingSettings} from '@/lib/processing-presets';
import {useHeart} from './workspace';
import {AdvancedViewNotice,useInterfaceMode} from './interface-mode';
import './speech-sandbox.css';
import {ChatDialog} from './chat-dialog';
import './sandbox-declutter.css';
import './speech-sandbox-console.css';

const draftKey=`mymio:speech-sandbox:v1:${API}`;
const failure=(error:unknown)=>error instanceof Error?error.message:'The test could not finish. Your message and test options are kept.';
const activeDownload=(job:Job|null|undefined)=>job?.status==='queued'||job?.status==='running';
const sameCharacter=(left:PersonaCharacterSettings,right:PersonaCharacterSettings)=>left.fidelity===right.fidelity&&left.attitude===right.attitude&&left.energy===right.energy;
const seconds=(value:number)=>`${value.toFixed(value<1?2:1)} s`;
const labels:Record<SandboxStage['status'],string>={passed:'Passed',changed:'Changed',skipped:'Off / skipped',blocked:'Blocked',held:'Held',unavailable:'Unavailable',error:'Could not finish'};
type TestArea='form'|'result'|'overlay'|'inspection';
type TestAction='prepare'|'preview'|'render';
type RenderConnection='starting'|'connected'|'reconnecting'|'unconfirmed';
type RenderProgressSample={progress:SandboxRenderProgress;receivedAt:number};
const quietRenderSeconds=120;
type TestIssue={title:string;message:string;retry?:TestAction;needsNewTest?:boolean;status?:number};
type OptionSection='voice'|'reading'|'filters'|'persona'|'review'|'donor';
const taskTabs=[{id:'tts',label:'Text to speech'},{id:'donation',label:'Donations'},{id:'question',label:'Persona replies'},{id:'overlay',label:'Overlay preview'},{id:'review',label:'Audio review'}] as const;
type SandboxTab=typeof taskTabs[number]['id'];
const optionSections=[{id:'voice',label:'Voice & delivery'},{id:'reading',label:'Text & pronunciation'},{id:'filters',label:'Message filters'},{id:'persona',label:'Persona & actions'},{id:'review',label:'Approval policy'},{id:'donor',label:'Donation details'}] as const;
const validTab=(value:string|null):value is SandboxTab=>taskTabs.some(tab=>tab.id===value);
const sandboxTab=(value:string|null):SandboxTab|null=>validTab(value)?value:value==='persona'||value==='personas'?'question':value==='speech'||value==='voices'?'tts':value==='donations'?'donation':value==='audio-review'?'review':null;
const ChantArrangementDialog=dynamic(()=>import('./chant-arrangement-dialog'));
const ReviewVoiceAudition=dynamic(()=>import('./review-voice-audition'));
const GuestRoom=dynamic(()=>import('./guest-room').then(module=>module.GuestRoom),{loading:()=> <p role="status">Opening Guest Room…</p>});
const greenroom=application!=='studio';
type SandboxSection='voices'|'personas';

function changeSandboxSection(section:SandboxSection){
  const url=new URL(window.location.href);
  url.searchParams.set('tab',section==='personas'?'question':section);
  for(const key of ['voice','processing_preset'])url.searchParams.delete(key);
  window.history.pushState(null,'',url.pathname+url.search+url.hash);
}

function SandboxTabs({current,choose,disabled=false}:{current:SandboxSection;choose:(section:SandboxSection)=>void;disabled?:boolean}){
  const sections:SandboxSection[]=['voices','personas'];
  const labels={voices:'Voices',personas:'Personas'};
  return <nav className="sandbox-task-tabs" role="tablist" aria-label="Sandbox sections">{sections.map((section,index)=>
    <button key={section} type="button" role="tab" id={`sandbox-section-${section}`} aria-selected={current===section}
      aria-controls="sandbox-task-panel" tabIndex={current===section?0:-1} disabled={disabled}
      onClick={()=>choose(section)} onKeyDown={event=>{
        if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
        event.preventDefault();
        const next=sections[event.key==='Home'?0:event.key==='End'?sections.length-1:(index+(event.key==='ArrowLeft'?-1:1)+sections.length)%sections.length];
        choose(next);
        requestAnimationFrame(()=>document.getElementById(`sandbox-section-${next}`)?.focus());
      }}>{labels[section]}</button>)}</nav>;
}

function SandboxReplyControls({settings,onChange,onlineFacts,scope,disabled=false}:{
  settings:SandboxInput['chat']['settings'];onChange:(patch:Partial<SandboxInput['chat']['settings']>)=>void;
  onlineFacts:boolean;scope:'main'|'options';disabled?:boolean;
}){
  return <div className="sandbox-form-grid sandbox-reply-controls">
    <label>Answer length<select aria-label={scope==='options'?'Sandbox answer length':'Answer length'} value={settings.reply_mode??'quality'} disabled={disabled}
      onChange={event=>onChange({reply_mode:event.currentTarget.value as 'fast'|'quality'})}>
      <option value="fast">Fast concise</option><option value="quality">Fuller answers</option>
    </select></label>
    {onlineFacts&&<label className="check-label"><input type="checkbox" checked={settings.current_facts===true} disabled={disabled}
      onChange={event=>onChange({current_facts:event.currentTarget.checked})}/>Check current facts online</label>}
  </div>;
}

function replyModelOption(model:ChatModel){
  return <option key={model.id} value={model.id} disabled={model.status!=='ready'}>{model.name}{model.status!=='ready'?' · not downloaded':''}</option>;
}

function ArrangePreview({source,duration}:{source:string;duration:number}){
  const [visited,setVisited]=useState(false),[open,setOpen]=useState(false);
  return <><button className="button small" type="button" aria-haspopup="dialog" onClick={event=>{
    event.currentTarget.closest('section')?.querySelector<HTMLAudioElement>('.voice-preview-player audio')?.pause();
    setVisited(true);setOpen(true);
  }}>Arrange a chant or crowd</button>
    {visited&&<ChantArrangementDialog source={source} duration={duration} open={open} close={()=>setOpen(false)}/>}</>;
}

function SandboxProcess({kind,phase,elapsed=0,connection='connected',sample=null,stopping=false,statusRef,actions}:{
  kind:SandboxKind;phase:'draft'|'prepare'|'render';elapsed?:number;connection?:RenderConnection;sample?:RenderProgressSample|null;stopping?:boolean;
  statusRef?:Ref<HTMLParagraphElement>;actions?:ReactNode;
}){
  const typing=kind==='tts', replying=kind==='question', active=phase!=='draft';
  const first=typing?'Check your message':replying?'Prepare a reply':'Check the donation';
  const steps=[
    {icon:replying?Sparkles:MessageSquare,label:first,detail:typing?'Mymio checks the words you entered before making audio.':replying?'See the text your test persona would send back.':'See which words and voice your saved rules would use.'},
    {icon:AudioLines,label:'Generate speech',detail:typing?'When the checks pass, Mymio makes the audio on this computer.':'To hear the result, choose Generate speech with a saved voice.'},
    {icon:Headphones,label:'Play privately',detail:'Press Play when you want to listen. The test stays in the sandbox.'},
  ];
  const rendering=phase==='render';
  const update=rendering?sample?.progress:undefined;
  const sinceSample=sample?Math.max(0,(Date.now()-sample.receivedAt)/1000):0;
  const totalElapsed=update&&Number.isFinite(update.elapsed_seconds)?Math.max(elapsed,update.elapsed_seconds+sinceSample):elapsed;
  const lastUpdate=update&&Number.isFinite(update.last_update_age_seconds)?Math.max(0,update.last_update_age_seconds)+sinceSample:null;
  const quiet=lastUpdate!==null&&lastUpdate>=quietRenderSeconds;
  const percent=update?.percent;
  const measured=!stopping&&connection==='connected'&&update?.progress_basis==='steps'&&typeof percent==='number'&&Number.isFinite(percent)&&percent>=0&&percent<=100;
  const eta=update?.eta_seconds;
  const {passage,chunk}=speechWorkPosition(update);
  const progressUnit=chunk?'chunk':'passage';
  let title=typing?'Checking your message':replying?'Preparing your test reply':'Checking your donation';
  if(rendering){
    if(stopping)title='Stopping speech generation';
    else if(connection==='starting')title='Waiting for the speech engine';
    else if(connection==='reconnecting')title='Reconnecting to the preview';
    else title=update?.stage||'Generating your voice preview';
  }
  return <div className="sandbox-process">
    {active&&<div className="sandbox-process-status"><div>
      <p role="status" ref={statusRef} tabIndex={statusRef?-1:undefined}><strong>{title}</strong></p>
      <p className="sandbox-field-help"><span role="timer">{durationLabel(totalElapsed)} elapsed</span></p>
    </div>{actions}</div>}
    {rendering&&<div className="sandbox-render-details">
      {!stopping&&(passage||chunk)&&<p>{[passage,chunk].filter(Boolean).join(' · ')}</p>}
      {measured&&<>
        <progress aria-label={`Speech ${progressUnit} progress`} value={percent} max={100}/>
        <p>{Math.round(percent)}% of this speech {progressUnit}{typeof update.completed_steps==='number'&&typeof update.total_steps==='number'&&` · ${update.completed_steps} of ${update.total_steps} steps`}</p>
        {!quiet&&typeof eta==='number'&&Number.isFinite(eta)&&eta>0&&<p>About {durationLabel(eta)} left in this {progressUnit}</p>}
        {percent===100&&<p>Generation steps are complete for this {progressUnit}. Speech processing continues.</p>}
      </>}
      {!stopping&&update&&connection==='reconnecting'&&<p>Last known stage · {update.stage}</p>}
      {!stopping&&lastUpdate!==null&&<p>Last engine update {durationLabel(lastUpdate)} ago</p>}
      {stopping?<p>Mymio is waiting for the engine to release this job safely.</p>:
        connection==='reconnecting'?<p>Speech may still be generating. Mymio is checking the same request.</p>:
        update?.status==='queued'?<p>This preview is waiting for the speech engine. Stop generation if you want to leave the queue.</p>:
        quiet?<p>The current stage may take longer on this computer. Stop generation if you need to move on. Your draft stays here.</p>:
        totalElapsed>=300?<p>{update?'Mymio is still receiving engine updates.':'Mymio is still waiting for the engine’s next update.'} Keep waiting for this audio or stop if you need to move on.</p>:
        !measured&&<p>Mymio will show an estimate when the engine reports measured progress.</p>}
    </div>}
    <ProcessGuide label={active?'Private test progress':'How this private test works'} steps={steps} current={rendering?1:0} state={active?'working':'ready'} collapsible={!active}/>
  </div>;
}

function StageReceipt({stage,models}:{stage:SandboxStage;models:SandboxConfig['models']}){
  const expanded=['changed','blocked','held','unavailable','error'].includes(stage.status);
  const changed=stage.input_text!==stage.output_text;
  return <li className={`sandbox-stage status-${stage.status}`}><details open={expanded}>
    <summary><span className="sandbox-stage-mark">{stage.status==='passed'?<Check size={15}/>:<ChevronRight size={15}/>}</span><strong>{stage.label}</strong><span className="sandbox-stage-status">{labels[stage.status]}</span><small>{seconds(stage.seconds)}</small></summary>
    {stage.reason&&<p>{stage.reason}</p>}
    {stage.model_id&&<p className="sandbox-model-used">Model: {models.find(model=>model.id===stage.model_id)?.name??stage.model_id}</p>}
    {stage.output_text!==null&&<div className="sandbox-stage-texts">{changed&&stage.input_text!==null&&<div><span>Before</span><p>{stage.input_text}</p></div>}<div><span>{changed?'After':'Text checked'}</span><p>{stage.output_text||'No spoken words remain.'}</p></div></div>}
  </details></li>;
}

function SandboxDeliveryDetails({plan}:{plan:DeliveryPlan}){
  const fish=plan.checkpoint_id===FISH_DRAMA3_CHECKPOINT;
  return <details data-advanced className="sandbox-delivery"><summary>{fish?'Phrase delivery':'Phrase delivery and matching recordings'}</summary>
    {plan.reason&&<p>{plan.reason}</p>}
    {fish&&plan.mood&&<p>Mood · {fishMoodSummary(plan)}</p>}
    <ol>{(plan.render_segments??plan.segments).map(segment=><li key={segment.index}>
      <strong>{segment.emotion} · {segment.speech_type}{segment.pace?` · ${segment.pace}`:''}</strong>
      <p>{segment.text}</p>
      {fish&&segment.acting_cue&&<small>Delivery · {FISH_ACTING_CUES[segment.acting_cue]}</small>}
      {segment.reference_match&&<small>Recording · {segment.reference_match}{segment.reference_fallback?' · available take used':''}</small>}
    </li>)}</ol>
  </details>;
}

export function SpeechSandbox(){
  return <Suspense fallback={<p role="status">Opening the speech sandbox…</p>}><SandboxRoute/></Suspense>;
}

function SandboxRoute(){
  const params=useSearchParams();
  if(params.get('trial')==='review')return <ReviewVoiceAudition/>;
  const linkedPreset=params.get('processing_preset')??'';
  if(greenroom&&params.get('tab')==='guests')return <div className="speech-sandbox-workspace sandbox-declutter">
    <div className="sandbox-heading"><div><h1>Video guests</h1><p>Connect cameras and prepare separate recordings for Studio.</p></div></div>
    <GuestRoom/>
  </div>;
  return <SandboxWorkspace linkedPreset={linkedPreset}/>;
}

function SandboxWorkspace({linkedPreset}:{linkedPreset:string}){
  const {advanced,setMode}=useInterfaceMode();
  const {health,refreshing,checkpoints}=useHeart(),online=Boolean(health);
  const [config,setConfig]=useState<SandboxConfig|null>(null),[draft,setDraft]=useState<SandboxInput|null>(null);
  const [appearance,setAppearance]=useState<Appearance>(copySandbox(defaultAppearance)),[mappedAppearance,setMappedAppearance]=useState(true),[displaySeconds,setDisplaySeconds]=useState(8);
  const [queueOptions,setQueueOptions]=useState<ProcessingSettings['queue']>({cooldown_seconds:null,max_pending:null}),queueInitialized=useRef(false);
  const [overlayNumbers,setOverlayNumbers]=useState({width:String(defaultAppearance.width),height:String(defaultAppearance.height),font_size:String(defaultAppearance.font_size),display_seconds:'8'});
  const [hydrated,setHydrated]=useState(false),[loading,setLoading]=useState(false),[loadError,setLoadError]=useState(''),[storageNote,setStorageNote]=useState(''),[notice,setNotice]=useState('');
  const [working,setWorking]=useState<'prepare'|'render'|''>(''),[elapsed,setElapsed]=useState(0),[issue,setIssue]=useState<TestIssue|null>(null);
  const [testNotice,setTestNotice]=useState('');
  const [renderConnection,setRenderConnection]=useState<RenderConnection>('connected');
  const [renderSample,setRenderSample]=useState<RenderProgressSample|null>(null);
  const [stopping,setStopping]=useState(false);
  const [modelDownload,setModelDownload]=useState<{name:string;job:Job|null;problem:string}|null>(null);
  const modelDownloadRequest=useRef<AbortController|null>(null);
  const errorBox=useRef<HTMLDivElement>(null);
  const renderStatus=useRef<HTMLParagraphElement>(null);
  const [result,setResult]=useState<SandboxReceipt|null>(null),[resultKey,setResultKey]=useState(''),[resultInput,setResultInput]=useState<SandboxInput|null>(null),[audio,setAudio]=useState<SandboxAudio|null>(null),[receiptExpired,setReceiptExpired]=useState(false);
  const [personaPickerOpen,setPersonaPickerOpen]=useState(false);
  const [savingCharacter,setSavingCharacter]=useState(false),[characterSaveError,setCharacterSaveError]=useState('');
  const characterSave=useRef<AbortController|null>(null);
  const [overlayVisited,setOverlayVisited]=useState(false),[overlayOpen,setOverlayOpen]=useState(false),[settingsVoice,setSettingsVoice]=useState('');
  const [testArea,setTestArea]=useState<TestArea>('form');
  const overlayOpener=useRef<HTMLButtonElement|null>(null);
  const [optionsOpen,setOptionsOpen]=useState(false),[optionsVisited,setOptionsVisited]=useState(false),[optionSection,setOptionSection]=useState<OptionSection>('voice');
  const replyModelPicker=useRef<HTMLSelectElement>(null);
  const [presetOpen,setPresetOpen]=useState(false),[presetVisited,setPresetVisited]=useState(false),[examplesOpen,setExamplesOpen]=useState(false),[overlayOptionsOpen,setOverlayOptionsOpen]=useState(false),[inspectionOpen,setInspectionOpen]=useState(false);
  const previousLinkedPreset=useRef('');
  const taskMemory=useRef<Partial<Record<SandboxKind,Pick<SandboxInput,'profile_id'|'routing'|'language'>&{chat_enabled:boolean}>>>({});
  const lastVoiceKind=useRef<'tts'|'donation'>('tts');
  const taskHeading=useRef<HTMLHeadingElement>(null),overlayHeading=useRef<HTMLHeadingElement>(null);
  const focusAfterTab=useRef(false);
  const [incomingVoice,setIncomingVoice]=useState('');
  const appliedVoiceLink=useRef(''),edited=useRef(false);
  const [editorAction,setEditorAction]=useState(''),[newFind,setNewFind]=useState(''),[newSpoken,setNewSpoken]=useState('');
  const [actionTagDrafts,setActionTagDrafts]=useState<Record<string,string>>({});
  const mounted=useRef(false),configurationRequest=useRef<AbortController|null>(null),request=useRef<AbortController|null>(null),revision=useRef(0),work=useRef(''),draftRef=useRef(draft),restored=useRef(false);
  const activeRender=useRef<SandboxRenderAttempt|null>(null);
  const renderStartedAt=useRef<number|null>(null);
  const appearanceInitialized=useRef(false),resultsHeading=useRef<HTMLHeadingElement>(null),previewHeading=useRef<HTMLHeadingElement>(null),auditionHeading=useRef<HTMLHeadingElement>(null);
  draftRef.current=draft;
  const replyTokenLimit=config?.reply_token_limit??256;
  const currentFactsAvailable=config?.current_facts_available===true;
  const selectedPersona=config?.personas.find(person=>person.id===draft?.chat.persona_id);
  const savedCharacter=normalizePersonaCharacterControls(selectedPersona?.character_controls);
  const testCharacter=draft?.chat.character_controls??savedCharacter;
  const hasCharacterChanges=!sameCharacter(testCharacter,savedCharacter);
  const inputKey=useMemo(()=>draft?JSON.stringify({input:{...draft,chat:{...draft.chat,
    character_controls:config?.character_controls_available&&draft.chat.enabled?
      draft.chat.character_controls??normalizePersonaCharacterControls(selectedPersona?.character_controls):undefined}},
    language:sandboxEffectiveLanguage(draft,config),speech_language:sandboxSpeechLanguage(draft,config)}):'',[draft,config,selectedPersona]);
  const latestKey=useRef(inputKey);latestKey.current=inputKey;
  const stale=Boolean(result&&resultKey!==inputKey);
  const expired=Boolean(result&&working!=='render'&&renderConnection!=='unconfirmed'&&(receiptExpired||!Number.isFinite(Date.parse(result.expires_at))||Date.parse(result.expires_at)<=Date.now()));
  const fresh=Boolean(result&&!stale&&!expired&&!issue?.needsNewTest);
  const currentAudio=fresh?audio:null;
  const previewKey=`${inputKey}:${result?.id??''}:${currentAudio?.id??''}:${JSON.stringify(appearance)}:${mappedAppearance}:${JSON.stringify(overlayNumbers)}:${expired}`;
  const processingSettings=useMemo(()=>draft?captureProcessing(draft,appearance,mappedAppearance,displaySeconds,queueOptions):undefined,[draft,appearance,mappedAppearance,displaySeconds,queueOptions]);
  const selectedAppearance=mappedAppearance&&fresh&&result?result.appearance:appearance;
  const action=draft?.actions.actions.find(item=>item.id===editorAction)??draft?.actions.actions[0];
  const languageChoice=draft?sandboxLanguageChoice(draft,config):null;
  const effectiveLanguage=languageChoice?.language??'en';
  const languageName=analysisLanguages.find(language=>language.id===effectiveLanguage)?.name??effectiveLanguage;
  const automaticLanguage=draft?sandboxEffectiveLanguage({...draft,language:'auto'},config):'en';
  const automaticLanguageName=analysisLanguages.find(language=>language.id===automaticLanguage)?.name??automaticLanguage;
  const nativeVoiceLanguage=draft?sandboxSpeechLanguage({...draft,language:'auto'},config):automaticLanguage;
  const separateSpeechLanguage=nativeVoiceLanguage!==automaticLanguage
    ?new Intl.DisplayNames(['en'],{type:'language'}).of(nativeVoiceLanguage):null;
  const languageVoice=config?.profiles.find(profile=>profile.id===languageChoice?.profile_id);
  const promptLanguage=chatActionLanguage(effectiveLanguage);
  const modelOptions=(config?.models??[]).filter(isGeneralChatModel);
  const savedPersonaSettings=config?.defaults.chat;
  const personaSettings=draft?.chat.settings;
  const pinnedReplyId=draft?.chat.model_id;
  const replyMode=personaSettings?.reply_mode??'quality';
  const customReply=personaSettings?.custom_reply_language!=null;
  const personaModels=modelOptions.filter(model=>customReply||chatModelSupports(model,effectiveLanguage,config?.languages??[]));
  const recommendedModels=customReply?[]:(config?.recommended_reply_models_by_mode?.[replyMode]?.[effectiveLanguage]??[])
    .map(id=>personaModels.find(model=>model.id===id)).filter((model):model is ChatModel=>Boolean(model));
  const recommendedModelIds=new Set(recommendedModels.map(model=>model.id));
  const recommendationHeading=replyMode==='fast'?'Recommended for short replies':'Recommended for long replies';
  const recommendedReply=!pinnedReplyId&&personaSettings?.model_selection==='recommended'&&!customReply;
  const savedRouting=recommendedReply&&savedPersonaSettings?.model_selection==='recommended'&&
    personaSettings?.fallback_model_id===savedPersonaSettings.fallback_model_id
    ?config?.model_resolution_by_reply_mode?.[replyMode]?.[effectiveLanguage]??
      (replyMode===(savedPersonaSettings.reply_mode??'quality')?config?.model_resolution_by_language?.[effectiveLanguage]:undefined)
    :undefined;
  const requestedReplyId=pinnedReplyId??savedRouting?.requested_model_id??(personaSettings
    ?chatRequestedModel({...personaSettings,language:effectiveLanguage},personaModels,config?.languages):null);
  const requestedPersonaModel=personaModels.find(model=>model.id===requestedReplyId);
  const selectedReplyId=savedRouting?savedRouting.selected_model_id:
    requestedPersonaModel?.status==='ready'?requestedReplyId:!customReply&&!pinnedReplyId?personaSettings?.fallback_model_id:null;
  const readyPersonaModel=personaModels.find(model=>model.id===selectedReplyId&&model.status==='ready');
  const missingRecommendation=recommendedReply&&requestedPersonaModel?.status==='available'?requestedPersonaModel:undefined;
  const downloadableRecommendationMissing=recommendedModels.some(model=>model.status==='available'&&model.downloadable!==false)||
    Boolean(missingRecommendation&&missingRecommendation.downloadable!==false);
  const replyRuntimeMissing=config?.runtime.runtime_available===false;
  const replyModelMissing=!readyPersonaModel&&(Boolean(savedRouting)||!recommendedReply||!personaModels.some(model=>model.status==='ready'));
  const pendingModelDownload=activeDownload(modelDownload?.job);
  const downloadDisabled=!online||loading||Boolean(working)||Boolean(modelDownload&&!modelDownload.job&&!modelDownload.problem)||pendingModelDownload;
  const replyModelPickerValue=pinnedReplyId??(personaSettings?.model_selection==='recommended'
    ?(savedPersonaSettings?.model_selection==='recommended'?'':'recommended')
    :personaSettings?.model_selection==='per_language'?'':personaSettings?.model_id??'');
  const personaReplyProblem=draft?.kind==='question'&&draft.chat.enabled&&config&&personaSettings
    ?replyRuntimeMissing?'Set up the local chat engine to generate a reply.':replyModelMissing
      ?`Choose a downloaded reply model${customReply?'':' for '+languageName} before generating.`:null
    :null;
  const personaPresets=config?.persona_presets??[];
  const selectedPreset=personaPresets.find(preset=>preset.id===draft?.chat.preset_id);
  const linkedVoice=config?.profiles.find(profile=>profile.id===incomingVoice);
  const replyPreset=personaPresets.find(preset=>preset.id===result?.reply?.persona_preset_id);
  const quickVoice=draft?.kind==='tts';
  const overlayLimits={width:[240,1920],height:[240,1080],font_size:[12,96],display_seconds:[2,120]} as const;
  const overlayProblem=(Object.entries(overlayNumbers) as Array<[keyof typeof overlayNumbers,string]>).find(([key,value])=>(key==='display_seconds'||!mappedAppearance)&&(!value.trim()||!Number.isFinite(Number(value))||Number(value)<overlayLimits[key][0]||Number(value)>overlayLimits[key][1]||(key!=='display_seconds'&&!Number.isInteger(Number(value)))))?.[0];
  function assignAppearance(value:Appearance){setAppearance(copySandbox(value));setOverlayNumbers(current=>({...current,width:String(value.width),height:String(value.height??420),font_size:String(value.font_size)}));appearanceInitialized.current=true;}
  function editOverlayNumber(key:keyof typeof overlayNumbers,text:string){
    setOverlayNumbers(current=>({...current,[key]:text}));const value=Number(text),[min,max]=overlayLimits[key];
    if(!text.trim()||!Number.isFinite(value)||value<min||value>max||(key!=='display_seconds'&&!Number.isInteger(value)))return;
    if(key==='display_seconds')setDisplaySeconds(value);else setAppearance(current=>({...current,[key]:value}));
  }

  useEffect(()=>{
    mounted.current=true;
    try{
      const raw=sessionStorage.getItem(draftKey);
      if(raw&&raw.length<=750000){const kept:unknown=JSON.parse(raw);if(validSandboxDraft(kept)){restored.current=true;setDraft(kept.input);draftRef.current=kept.input;if(kept.input.kind!=='question')lastVoiceKind.current=kept.input.kind;assignAppearance(kept.appearance);setMappedAppearance(kept.mapped_appearance);setDisplaySeconds(kept.display_seconds);if(kept.queue){setQueueOptions(kept.queue);queueInitialized.current=true;}setOverlayNumbers(current=>({...current,display_seconds:String(kept.display_seconds)}));setNotice('Test draft restored. Run again for fresh results.');}else setStorageNote('The saved test draft could not be read. Fresh test defaults will be used; your live settings are unchanged.');}
    }catch{setStorageNote('This browser could not restore the test draft. Your saved live settings are unchanged.');}
    setHydrated(true);
    return()=>{mounted.current=false;revision.current++;configurationRequest.current?.abort();request.current?.abort();characterSave.current?.abort();modelDownloadRequest.current?.abort();};
  },[]);
  useEffect(()=>{
    const read=()=>{
      const params=new URL(window.location.href).searchParams,tab=sandboxTab(params.get('tab'));
      const value=(!tab||tab==='tts')?params.get('voice'):null;
      setIncomingVoice(value&&/^[a-zA-Z0-9_-]{1,100}$/.test(value)?value:'');
    };
    read();window.addEventListener('popstate',read);return()=>window.removeEventListener('popstate',read);
  },[]);
  useEffect(()=>{
    if(!hydrated||!config||!draftRef.current||appliedVoiceLink.current===incomingVoice)return;
    appliedVoiceLink.current=incomingVoice;
    if(!incomingVoice)return;
    const current=draftRef.current;
    const next:SandboxInput={...current,kind:'tts',routing:false,profile_id:incomingVoice,chat:{...current.chat,enabled:false}};
    if(linkedVoice&&!restored.current&&!edited.current)next.text=sandboxVoiceExample(next,config);
    draftRef.current=next;setDraft(next);
  },[hydrated,config,incomingVoice,linkedVoice]);
  useEffect(()=>{
    if(!hydrated||!draft)return;
    try{
      let kept:SandboxDraft={version:1,updated_at:Date.now(),input:draft,appearance,mapped_appearance:mappedAppearance,display_seconds:displaySeconds,queue:queueOptions};
      if(JSON.stringify(kept).length>500000){kept={...kept,appearance:{...appearance,custom_assets:[]}};setStorageNote('Custom avatar images stay in this page only. Your message and other test options are kept in this browser tab.');}
      sessionStorage.setItem(draftKey,JSON.stringify(kept));
    }catch{setStorageNote('This browser cannot keep your test draft. Keep this page open while you finish; no live settings were changed.');}
  },[hydrated,draft,appearance,mappedAppearance,displaySeconds,queueOptions]);
  const load=useCallback(async()=>{
    configurationRequest.current?.abort();const controller=new AbortController();configurationRequest.current=controller;let timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;controller.abort();},12000);setLoading(true);setLoadError('');
    try{
      const value=await api<SandboxConfig>('/api/sandbox/config',{signal:controller.signal});
      if(!mounted.current||controller.signal.aborted)return;
      if(!value.defaults?.analysis||!value.defaults.filters||!value.defaults.chat||!value.defaults.actions||!value.defaults.expression||!value.defaults.review||!value.defaults.speech||typeof value.runtime?.runtime_available!=='boolean'||!Array.isArray(value.models)||!Array.isArray(value.profiles)||!Array.isArray(value.personas))throw new Error('Heart returned incomplete sandbox options. Refresh them before testing.');
      setConfig(value);
      const initial=initialSandbox(value);
      taskMemory.current.donation??={profile_id:initial.profile_id,routing:initial.routing,language:initial.language,chat_enabled:initial.chat.enabled};
      if(!draftRef.current){const next:SandboxInput={...initial,kind:'tts',language:'auto',routing:false,profile_id:value.defaults.profile_id??value.profiles[0]?.id??null,chat:{...initial.chat,enabled:false}};next.text=sandboxVoiceExample(next,value);setDraft(next);draftRef.current=next;}
      if(!appearanceInitialized.current){
        assignAppearance(value.appearance??defaultAppearance);
        setMappedAppearance(value.defaults.mapped_appearance??true);
        const display=value.defaults.display_seconds??8;
        setDisplaySeconds(display);setOverlayNumbers(current=>({...current,display_seconds:String(display)}));
      }
      if(!queueInitialized.current){setQueueOptions(copySandbox(value.defaults.queue??{cooldown_seconds:null,max_pending:null}));queueInitialized.current=true;}
    }catch(problem){if(mounted.current&&(!controller.signal.aborted||timedOut))setLoadError(timedOut?'Test options did not load in time. Retry when Heart is available; your draft is kept.':failure(problem));}
    finally{clearTimeout(timer);if(mounted.current)setLoading(false);}
  },[]);
  useEffect(()=>{if(online&&hydrated)void load();},[online,hydrated,load]);

  async function downloadRecommendedModel(model:ChatModel){
    if(downloadDisabled||model.status!=='available'||model.downloadable===false||modelDownloadRequest.current)return;
    const {id,name}=model;
    const controller=new AbortController();modelDownloadRequest.current=controller;
    const timer=setTimeout(()=>controller.abort(),12000);
    setModelDownload({name,job:null,problem:''});
    try{
      let job:Job|undefined;
      try{job=await api<Job>(`/api/chat/models/${encodeURIComponent(id)}/download`,{method:'POST',signal:controller.signal});}
      catch(problem){
        if(!(problem instanceof Error&&'status' in problem&&problem.status===409))throw problem;
        const jobs=await api<Job[]>('/api/jobs',{signal:controller.signal});
        job=jobs.find(task=>task.kind===`chat:model:${id}`&&activeDownload(task));
        if(!job)throw problem;
      }
      if(!mounted.current)return;
      if(controller.signal.aborted)throw new Error('Download confirmation timed out.');
      setModelDownload({name,job,problem:''});
      if(job.status==='complete')void load();
    }catch(problem){
      if(mounted.current)setModelDownload({name,job:null,problem:controller.signal.aborted?'Mymio could not confirm the download. Refresh model status or try again.':failure(problem)});
    }finally{clearTimeout(timer);modelDownloadRequest.current=null;}
  }

  const modelDownloadJobId=modelDownload?.job?.id;
  useEffect(()=>{
    if(!online||!pendingModelDownload||!modelDownloadJobId)return;
    let request:AbortController|null=null,stopped=false;
    const stop=pollWhileVisible(()=>{
      if(request)return;
      const controller=new AbortController();request=controller;
      const timer=setTimeout(()=>controller.abort(),10000);
      void api<Job>(`/api/jobs/${encodeURIComponent(modelDownloadJobId)}`,{signal:controller.signal}).then(job=>{
        if(stopped)return;
        setModelDownload(current=>current?{...current,job,problem:''}:current);
        if(job.status==='complete')void load();
      }).catch(problem=>{
        if(stopped)return;
        const missing=problem instanceof Error&&'status' in problem&&(problem.status===404||problem.status===410);
        setModelDownload(current=>current?{...current,job:missing?null:current.job,problem:missing
          ?'The download status is no longer available. Refresh model status before trying again.'
          :'Download status could not refresh. Mymio will try again.'}:current);
      }).finally(()=>{clearTimeout(timer);request=null;});
    },1500);
    return()=>{stopped=true;stop();request?.abort();};
  },[online,pendingModelDownload,modelDownloadJobId,load]);

  useEffect(()=>{
    if(!working)return;
    const start=working==='render'?(renderStartedAt.current??Date.now()):Date.now();
    const update=()=>setElapsed(Math.max(0,Math.floor((Date.now()-start)/1000)));
    update();const timer=setInterval(update,1000);return()=>clearInterval(timer);
  },[working]);
  useEffect(()=>{
    if(issue&&!working)errorBox.current?.focus();
  },[issue,working]);
  useEffect(()=>{
    if(working==='render')renderStatus.current?.focus();
  },[working]);
  useEffect(()=>{
    if(!result){setReceiptExpired(false);return;}
    const remaining=Date.parse(result.expires_at)-Date.now();
    if(!Number.isFinite(remaining)||remaining<=0){setReceiptExpired(true);return;}
    setReceiptExpired(false);const timer=setTimeout(()=>setReceiptExpired(true),Math.min(remaining,2147483647));return()=>clearTimeout(timer);
  },[result?.id,result?.expires_at]);
  useEffect(()=>{
    if(work.current||activeRender.current)stop(true);
  },[inputKey]);

  function writeTestLocation(tab:SandboxTab,method:'pushState'|'replaceState',profileId?:string|null){
    const url=new URL(window.location.href);
    url.searchParams.set('tab',tab);
    if(url.searchParams.has('voice')){
      const linked=tab==='tts'?(profileId===undefined?url.searchParams.get('voice'):profileId):null;
      if(linked)url.searchParams.set('voice',linked);else url.searchParams.delete('voice');
      appliedVoiceLink.current=linked??'';
      setIncomingVoice(linked??'');
    }
    window.history[method](null,'',url.pathname+url.search+url.hash);
  }
  function update(patch:Partial<SandboxInput>,syncRoute=true){
    edited.current=true;
    const current=draftRef.current,changedTask=Boolean(current&&patch.kind&&patch.kind!==current.kind);
    if(current&&changedTask)taskMemory.current[current.kind]={profile_id:current.profile_id,routing:current.routing,language:current.language,chat_enabled:current.chat.enabled};
    if(current&&syncRoute&&(changedTask||(incomingVoice&&patch.profile_id!==undefined&&patch.profile_id!==current.profile_id))){
      writeTestLocation(patch.kind??current.kind,'replaceState',patch.profile_id);
    }

    setTestNotice('');
    if(work.current||activeRender.current)stop(true);
    setDraft(current=>current?{...current,...patch}:current);setIssue(null);
  }
  function updateChat(patch:Partial<SandboxInput['chat']>){if(draft)update({chat:{...draft.chat,...patch}});}
  function choosePreset(preset:SandboxPersonaPreset){
    if(!draft)return;
    setCharacterSaveError('');
    updateChat({enabled:true,persona_id:null,preset_id:preset.id,character_controls:draft.chat.preset_id===preset.id?draft.chat.character_controls:undefined,settings:{...draft.chat.settings,persona_id:null}});
    setPersonaPickerOpen(false);setNotice(`${preset.name} is selected. AI replies are on for this private test; your model and speech voice are unchanged.`);
  }
  function choosePersona(value:string){
    if(!draft)return;
    if(value.startsWith('preset:')){const preset=personaPresets.find(item=>item.id===value.slice(7));if(preset)choosePreset(preset);return;}
    const persona_id=value||null;
    setCharacterSaveError('');
    updateChat({persona_id,preset_id:null,character_controls:!draft.chat.preset_id&&draft.chat.persona_id===persona_id?draft.chat.character_controls:undefined,settings:{...draft.chat.settings,persona_id}});
  }
  function changeTestCharacter(value:PersonaCharacterSettings){
    setCharacterSaveError('');
    updateChat({character_controls:sameCharacter(value,savedCharacter)?undefined:value});
  }
  async function saveCharacterForLive(){
    if(!selectedPersona||!hasCharacterChanges||characterSave.current)return;
    const controller=new AbortController();characterSave.current=controller;
    let timedOut=false;
    const timer=setTimeout(()=>{timedOut=true;controller.abort();},12000);
    const query=new URLSearchParams({expected_updated_at:selectedPersona.updated_at});
    setSavingCharacter(true);setCharacterSaveError('');
    try{
      const updated=await api<Persona>(`/api/chat/personas/${encodeURIComponent(selectedPersona.id)}?${query}`,{
        method:'PATCH',body:JSON.stringify({character_controls:testCharacter}),signal:controller.signal});
      if(!mounted.current)return;
      setConfig(current=>current?{...current,personas:current.personas.map(person=>person.id===updated.id?updated:person)}:current);
      setDraft(current=>current?.chat.persona_id===updated.id&&current.chat.character_controls&&sameCharacter(current.chat.character_controls,testCharacter)?
        {...current,chat:{...current.chat,character_controls:undefined}}:current);
      setNotice(`Character controls saved for ${updated.name} in Live.`);
    }catch(problem){
      if(!mounted.current)return;
      if(timedOut)setCharacterSaveError('Mymio could not confirm the save. Reload saved options before retrying.');
      else if(!controller.signal.aborted){
        if(problem instanceof Error&&'status' in problem&&problem.status===409){
          setCharacterSaveError('This persona changed elsewhere. Reload saved options to review it before saving again.');
        }else setCharacterSaveError(failure(problem));
      }
    }finally{
      clearTimeout(timer);characterSave.current=null;
      if(mounted.current)setSavingCharacter(false);
    }
  }
  function updateChatSettings(patch:Partial<SandboxInput['chat']['settings']>){if(draft)updateChat({settings:{...draft.chat.settings,...patch}});}
  function updateAction(patch:Partial<ChatAction>){if(!draft||!action)return;update({actions:{...draft.actions,actions:draft.actions.actions.map(item=>item.id===action.id?{...item,...patch}:item)}});}
  function changeKind(kind:SandboxKind,enablePersona=false){
    const current=draftRef.current;if(!current||current.kind===kind)return;
    if(current.kind!=='question')lastVoiceKind.current=current.kind;
    if(kind!=='question')lastVoiceKind.current=kind;
    if(kind!=='donation')setOverlayOpen(false);
    const kept=taskMemory.current[kind];
    update({kind,language:kept?.language??'auto',routing:kept?.routing??kind!=='tts',profile_id:kept?kept.profile_id:kind==='tts'?(current.profile_id??config?.defaults.profile_id??config?.profiles[0]?.id??null):current.profile_id,chat:{...current.chat,enabled:enablePersona||(kept?.chat_enabled??(kind==='question'))}},false);
  }
  function navigateTab(next:SandboxTab,history=true,focusSection=true,enablePersona=false){
    setOptionsOpen(false);setExamplesOpen(false);setInspectionOpen(false);setPersonaPickerOpen(false);setPresetOpen(false);setOverlayOptionsOpen(false);
    if(next==='review'){window.location.assign(window.location.pathname.replace(/\/sandbox\/?$/, '/voices/')+'?section=review');return;}
    if(next==='overlay'){openOverlay();return;}
    setOverlayOpen(false);focusAfterTab.current=focusSection&&draftRef.current?.kind!==next;changeKind(next,enablePersona);
    if(history)writeTestLocation(next,'pushState');
  }
  function openOverlay(trigger?:HTMLButtonElement){
    overlayOpener.current=trigger??null;
    if(overlayOpen){overlayHeading.current?.focus();return;}
    setOverlayVisited(true);setOverlayOpen(true);
  }
  function closeOverlay(){
    setOverlayOpen(false);
    if(draft&&new URL(window.location.href).searchParams.get('tab')==='overlay')writeTestLocation(draft.kind,'replaceState');
    const previous=overlayOpener.current;
    requestAnimationFrame(()=>{
      if(previous?.isConnected&&previous.offsetParent)previous.focus({preventScroll:true});
      else taskHeading.current?.focus({preventScroll:true});
    });
  }
  function openOptions(section:OptionSection=draft?.kind==='question'?'persona':'voice'){setOptionsVisited(true);setOptionSection(section);setOptionsOpen(true);}
  function openReplyModelPicker(){
    openOptions('persona');
    requestAnimationFrame(()=>replyModelPicker.current?.focus());
  }
  function chooseReplyModel(value:string){
    if(!draft)return;
    if(value&&value!=='recommended'){updateChat({model_id:value});return;}
    const settings=draft.chat.settings;
    if(customReply){updateChat({model_id:null,settings:{...settings,model_selection:'manual',model_id:''}});return;}
    const saved=savedPersonaSettings;
    updateChat({model_id:null,settings:{...settings,
      ...(value==='recommended'?{model_selection:'recommended'}:saved?{
        model_selection:saved.model_selection??'manual',model_id:saved.model_id,model_by_language:saved.model_by_language,
      }:{model_selection:'per_language'})}});
  }
  const readSandboxLocation=useEffectEvent(()=>{
    const tab=new URL(window.location.href).searchParams.get('tab');
    const next=greenroom&&tab==='voices'?lastVoiceKind.current:sandboxTab(tab);
    if(next)navigateTab(next,false);
  });
  const sandboxReady=Boolean(config&&hydrated);
  useEffect(()=>{
    if(!sandboxReady)return;
    const read=()=>readSandboxLocation();
    read();window.addEventListener('popstate',read);return()=>window.removeEventListener('popstate',read);
  },[sandboxReady]);
  useEffect(()=>{
    if(!sandboxReady||previousLinkedPreset.current===linkedPreset)return;
    previousLinkedPreset.current=linkedPreset;
    if(linkedPreset){setPresetVisited(true);setPresetOpen(true);}
    else setPresetOpen(false);
  },[linkedPreset,sandboxReady]);
  useEffect(()=>{if(!focusAfterTab.current)return;focusAfterTab.current=false;const frame=requestAnimationFrame(()=>taskHeading.current?.focus({preventScroll:true}));return()=>cancelAnimationFrame(frame);},[draft?.kind]);
  useEffect(()=>{if(!overlayOpen)return;const frame=requestAnimationFrame(()=>overlayHeading.current?.focus());return()=>cancelAnimationFrame(frame);},[overlayOpen]);
  function example(kind:'typos'|'question'|'tts'|'filters'){
    if(!draft)return;const language=effectiveLanguage;
    const text=(sandboxExamples[language]??sandboxExamples.en)[kind];
    if(kind==='question')update({kind:'question',text,routing:true,chat:{...draft.chat,enabled:true}});
    else if(kind==='tts')update({kind:'tts',text,routing:false,profile_id:draft.profile_id??config?.defaults.profile_id??null,chat:{...draft.chat,enabled:false}});
    else if(kind==='typos')update({kind:'donation',text,routing:true,analysis:{...draft.analysis,enabled:true,repair_diacritics:true,repair_spaces:true,express_reactions:true,emoji_mode:'reaction',emoticon_mode:'reaction'}});
    else update({kind:'donation',text,routing:true,filters:{...draft.filters,filtering_enabled:true,filter_mode:'scrub',banned_words:[...new Set([...(draft.filters.banned_words??[]),'spoiler'])],special_char_mode:'block_list',special_characters:'@#'}});
    setNotice('Example loaded.');
  }
  function expressiveReading(){
    if(!draft)return;
    const next=expressiveSandbox(draft,config??undefined);update(next);
    setNotice('Expressive Polish example loaded.');
  }
  function resetOptions(){
    if(!config||!draft)return;const next=initialSandbox(config);
    setActionTagDrafts({});
    const donation=draft.kind==='donation';
    update({...next,kind:draft.kind,text:draft.text,user:draft.user,amount:draft.amount,currency:draft.currency,tier:draft.tier,
      language:donation?next.language:'auto',routing:donation?next.routing:draft.kind!=='tts',
      profile_id:draft.kind==='tts'?(config.defaults.profile_id??config.profiles[0]?.id??null):donation?next.profile_id:null,
      chat:{...next.chat,enabled:draft.kind==='question'||donation&&next.chat.enabled}});
    const display=config.defaults.display_seconds??8;
    assignAppearance(config.appearance??defaultAppearance);setMappedAppearance(config.defaults.mapped_appearance??true);setDisplaySeconds(display);
    setQueueOptions(copySandbox(config.defaults.queue??{cooldown_seconds:null,max_pending:null}));setOverlayNumbers(current=>({...current,display_seconds:String(display)}));
    setNotice('Saved defaults copied into this test. Your message is kept.');
  }
  function stop(editedDraft=false){
    if(work.current==='stopping')return;
    const render=activeRender.current,token=++revision.current,key=latestKey.current;
    activeRender.current=null;
    request.current?.abort();request.current=null;
    setRenderConnection('connected');
    setIssue(null);
    if(!render){
      work.current='';setWorking('');
      setTestNotice(editedDraft?'This test stopped after an edit. Your new draft is kept.':'Stopped waiting for the text test. Your draft is kept.');
      return;
    }
    work.current='stopping';setStopping(true);setTestNotice('');
    const current=()=>mounted.current&&token===revision.current;
    const offerStatus=(title:string,message:string)=>{
      if(!current())return;
      if(editedDraft||latestKey.current!==key){setTestNotice(message);return;}
      activeRender.current=render;setRenderConnection('unconfirmed');setIssue({title,message,retry:'render'});
    };
    void api<{stopped:boolean}>('/api/sandbox/render/cancel',{
      method:'POST',body:JSON.stringify(render),signal:AbortSignal.timeout(30_000),
    }).then(receipt=>{
      if(!current())return;
      if(receipt.stopped===true)setTestNotice('Speech generation stopped. Your test draft is kept.');
      else if(receipt.stopped===false)offerStatus('Speech finished before Stop','You can check the generation status to retrieve its audio.');
      else throw new Error('Missing stop confirmation');
    }).catch(()=>{
      offerStatus('Stop could not be confirmed','Speech may still finish. Check the same generation before trying another.');
    }).finally(()=>{
      if(current()){work.current='';setWorking('');setStopping(false);}
    });
  }
  function downloadReport(){
    if(!result||!resultInput)return;
    const {run_token:_privateToken,...receipt}=result;
    saveFile('mymio-speech-test.json',JSON.stringify({version:1,exported_at:new Date().toISOString(),input:resultInput,result:receipt},null,2),'application/json');
  }
  async function perform(kind:TestAction,event?:FormEvent,area:TestArea='form'){
    event?.preventDefault();if(!draft||!config||work.current)return;
    const pending=activeRender.current;
    const resuming=pending&&pending.run_token===result?.run_token&&!stale;
    if(!online&&!resuming)return;
    setTestArea(area);
    const problem=sandboxProblem(draft,replyTokenLimit)??analysisProblem(draft.analysis)??(kind==='prepare'?personaReplyProblem:kind==='preview'?quickVoiceProblem:null);
    if(problem&&!resuming){setIssue({title:'Check your test options',message:problem});return;}
    if(kind==='render'&&!resuming&&(!result||!fresh||!result.renderable||deterministicBlock))return;
    const phase=resuming||kind==='render'?'render':'prepare';
    if(!resuming){renderStartedAt.current=null;setRenderSample(null);}
    const key=inputKey,token=++revision.current,controller=new AbortController();request.current=controller;work.current=phase;setWorking(phase);setIssue(null);setTestNotice('');setNotice('');
    setRenderConnection(resuming?'reconnecting':phase==='render'?'starting':'connected');
    let unconfirmed=false;
    let timedOut=false,timer:ReturnType<typeof setTimeout>|undefined;
    const arm=(milliseconds:number)=>{clearTimeout(timer);timer=setTimeout(()=>{timedOut=true;controller.abort();},milliseconds);};
    const detailedReply=kind==='prepare'&&draft.chat.enabled&&draft.chat.settings.reply_mode!=='fast';
    if(phase==='prepare')arm(detailedReply?240000:150000);
    const focusResult=()=>requestAnimationFrame(()=>(auditionHeading.current??resultsHeading.current)?.focus());
    try{
      let receipt=result;
      if(phase==='prepare'){
        const speech=usesFish?{...draft.speech,quality:'profile' as const,generation:draft.speech.generation?{...draft.speech.generation,duration:null}:null}:withoutFishMood(draft.speech);
        const submitted=normalizedSandbox({...draft,speech,chat:{...draft.chat,
          character_controls:config.character_controls_available?draft.chat.character_controls:undefined,
          settings:{...draft.chat.settings,current_facts:currentFactsAvailable?draft.chat.settings.current_facts===true:undefined}}});
        const value=await api<SandboxReceipt>('/api/sandbox/prepare',{method:'POST',body:JSON.stringify(submitted),signal:controller.signal});
        if(!mounted.current||controller.signal.aborted||token!==revision.current||latestKey.current!==key)return;
        if(!value.id||!value.run_token||!Array.isArray(value.stages))throw new Error('Heart returned an incomplete test receipt. Your draft is kept; run the test again.');
        setResult(value);setResultKey(key);setResultInput(copySandbox(submitted));setAudio(null);receipt=value;
        const filterBlocked=value.stages.some(stage=>stage.status==='blocked'&&stage.id.startsWith('filter'));
        if(kind==='prepare'||!value.renderable||filterBlocked||['hold','block'].includes(value.review.decision)){focusResult();return;}
        clearTimeout(timer);work.current='render';setWorking('render');setRenderConnection('starting');
      }
      if(receipt){
        const submission=resuming?pending:{run_token:receipt.run_token,attempt_id:crypto.randomUUID().replaceAll('-','')};
        activeRender.current=submission;
        renderStartedAt.current??=Date.now();
        const {audio:value,expires_at}=await renderSandboxAudio(submission,controller.signal,(waiting,progress)=>{
          if(!mounted.current||token!==revision.current)return;
          setRenderConnection(waiting?'reconnecting':'connected');
          if(progress&&typeof progress.stage==='string')setRenderSample({progress,receivedAt:Date.now()});
        },Boolean(resuming));
        if(!mounted.current||controller.signal.aborted||token!==revision.current||latestKey.current!==key)return;
        if(!value||!localPreviewAudio(value.audio_url)||value.private!==true||value.run_id!==receipt.id){
          throw Object.assign(new Error('Mymio received an incomplete audio result for this test. Run the test again to get a playable preview.'),{code:'sandbox_invalid_audio'});
        }
        const receivedExpiry=expires_at&&Number.isFinite(Date.parse(expires_at))?expires_at:null;
        const playbackExpiry=receivedExpiry??(Date.parse(receipt.expires_at)<=Date.now()?new Date(Date.now()+15*60_000).toISOString():null);
        if(playbackExpiry){
          setResult(current=>current?.id===receipt.id?{...current,expires_at:playbackExpiry}:current);
          setReceiptExpired(false);
        }
        setAudio(value);setTestNotice('Speech is ready. Use the preview player to listen.');
        requestAnimationFrame(()=>{
          const heading=area==='overlay'&&overlayHeading.current?.offsetParent?overlayHeading.current:auditionHeading.current??previewHeading.current;
          heading?.focus();
        });
      }
    }catch(problem){
      if(mounted.current&&token===revision.current&&(!controller.signal.aborted||timedOut)){
        const rendering=work.current==='render';
        const {status,code}=(problem??{}) as {status?:number;code?:string};
        const message=failure(problem);
        const voiceChanged=code==='sandbox_voice_changed'||(status===409&&/changed (?:after this test|while rendering)|no longer ready to render/i.test(message));
        const needsNewTest=rendering&&(status===410||voiceChanged||code==='sandbox_invalid_audio');
        const busy=rendering&&(code==='sandbox_render_busy'||status===409&&/already rendering/i.test(message));
        unconfirmed=problem instanceof SandboxRenderUnconfirmed;
        setRenderConnection(unconfirmed?'unconfirmed':'connected');
        let title=rendering?'Speech generation could not finish':draft.kind==='question'?'Reply preparation could not finish':'Text preparation could not finish';
        if(unconfirmed)title='Generation status unavailable';
        else if(rendering&&status===410)title='This speech test expired';
        else if(rendering&&voiceChanged)title='The selected voice needs a new test';
        else if(rendering&&code==='sandbox_invalid_audio')title='Audio result incomplete';
        else if(busy)title='Speech is still generating';
        else if(code==='sandbox_render_stopped')title='Speech generation stopped';
        else if(timedOut)title='Text preparation timed out';
        const retry=needsNewTest?(draft.kind==='tts'?'preview':'prepare'):rendering?'render':kind;
        const explanation=timedOut?`Mymio waited ${detailedReply?'4 minutes':'2 minutes 30 seconds'} for the ${draft.kind==='question'?'reply':'message'} to finish preparing. Run the test again when ready.`:message;
        setIssue({title,message:explanation,status,needsNewTest,retry});
      }
    }
    finally{clearTimeout(timer);if(token===revision.current){if(!unconfirmed)activeRender.current=null;request.current=null;work.current='';if(mounted.current)setWorking('');}}
  }

  const presetProblem=draft?.chat.enabled&&draft.chat.preset_id&&config&&!selectedPreset?'This fictional preset is no longer available. Choose another test persona or use the neutral persona.':null;
  const inputProblem=draft?sandboxProblem(draft,replyTokenLimit)??analysisProblem(draft.analysis)??presetProblem:null;
  const actionProblem=action&&draft&&draft.chat.enabled&&draft.actions.enabled?actionFormIssue(action,action.tags.join(' '),draft.actions.actions):null;
  const canRun=Boolean(online&&config&&draft&&!working&&!stopping&&!inputProblem&&!actionProblem);
  const canPrepare=canRun&&!personaReplyProblem;
  const renderUnconfirmed=renderConnection==='unconfirmed';
  const stopButton=(working||renderUnconfirmed||stopping)&&<button type="button" className="button" disabled={stopping} onClick={()=>stop()}><Square size={14}/>{stopping?'Stopping generation…':working==='render'||renderUnconfirmed?'Stop generation':'Stop waiting'}</button>;
  const selectedSpeechVoice=config?.profiles.find(profile=>profile.id===languageChoice?.profile_id);
  const usesFish=selectedSpeechVoice?.checkpoint_id===FISH_DRAMA3_CHECKPOINT;
  const missingFish=usesFish&&!(health?.fish_drama3_available??checkpoints.some(model=>model.id===FISH_DRAMA3_CHECKPOINT&&isReadyVoiceCheckpoint(model)));
  const missingSpeechRuntime=!speechRuntimeAvailable(health,checkpoints,selectedSpeechVoice?.checkpoint_id);
  const hasSelectedVoice=Boolean(selectedSpeechVoice)
    &&(!quickVoice||!incomingVoice||incomingVoice===draft?.profile_id);
  const quickVoiceProblem=inputProblem||actionProblem||(!online?'Connect to Heart to generate a preview.':missingFish?'Set up Fish Audio Drama 3 to hear this voice.':missingSpeechRuntime?'Set up this voice’s speech runtime to hear your preview.':!config?.profiles.length?'Add your first voice to hear this message.':!hasSelectedVoice?'Choose a saved voice to hear this message.':null);
  const speechReasons=result&&!stale?(expired?['This test receipt has expired. Run this test again.']:result.render_reasons):[];
  const currentReadiness=!stale&&!expired&&!currentAudio?result?.delivery_plan?.readiness:undefined;
  const speechReadiness=<>
    {speechReasons.length>0&&<ul className="sandbox-readiness" aria-label="Speech test requirements">{speechReasons.map(reason=><li key={reason}>{reason}</li>)}</ul>}
    {currentReadiness?.runtime_state==='release_other_model'&&currentReadiness.warnings?.[0]&&<p className="sandbox-warning" role="status">{currentReadiness.warnings[0]}</p>}
  </>;
  const advancedOverrides=useMemo(()=>{if(!draft||!config)return false;const saved=initialSandbox(config);return (['analysis','filters','review','actions','expression','speech'] as const).some(key=>JSON.stringify(draft[key])!==JSON.stringify(saved[key]))||JSON.stringify(draft.chat.settings)!==JSON.stringify(saved.chat.settings)||Boolean(draft.chat.model_id)||Boolean(draft.chat.extra_prompt)||Boolean(draft.chat.action_id)||hasCharacterChanges||mappedAppearance!==(config.defaults.mapped_appearance??true)||displaySeconds!==(config.defaults.display_seconds??8);},[draft,config,mappedAppearance,displaySeconds,hasCharacterChanges]);
  const deterministicBlock=Boolean(result?.stages.some(stage=>stage.status==='blocked'&&stage.id.startsWith('filter')));
  const arrangementSource=localPreviewAudio(currentAudio?.audio_url);
  const referenceId=config?.profiles.find(profile=>profile.id===result?.profile_id)?.reference_id;
  const overlayOwnsTest=overlayOpen&&testArea==='overlay';
  const feedbackArea=inspectionOpen?'inspection':overlayOwnsTest?'overlay':testArea==='form'?'form':'result';
  const rendering=working==='render';
  const settledControls=!rendering&&stopButton;
  const progress=draft&&working&&<SandboxProcess kind={draft.kind} phase={working} elapsed={elapsed} connection={renderConnection}
    sample={renderSample} stopping={stopping} statusRef={rendering?renderStatus:undefined} actions={rendering?stopButton:undefined}/>;
  const sourceComparison=arrangementSource&&referenceId&&fresh&&!working?
    <details><summary>Compare with the Everyday recording</summary>
      <VoiceListeningComparison sources={[
        {label:'Everyday reference',url:mediaUrl('/api/references/'+encodeURIComponent(referenceId)+'/audio')},
        {label:'Generated speech',url:arrangementSource}
      ]}/></details>:null;
  const arrangement=currentAudio&&arrangementSource&&!working&&!deterministicBlock
    ? <ArrangePreview key={`${result?.id}:${currentAudio.id}`} source={arrangementSource} duration={currentAudio.duration}/> : null;
  const displayText=result?.display_text??result?.reply?.display_text??result?.reply?.text??result?.repaired_text??'';
  const separatePersonaAlert=result?.kind==='donation'&&Boolean(result.reply)&&(result.donation_route==='commentator'||result.donation_route==='answerer');
  const privateReviewChoice=fresh&&result?.renderable&&!deterministicBlock&&!currentAudio&&['hold','block'].includes(result.review.decision);
  function inspectTest(){setInspectionOpen(true);}
  function reviewCurrentAudio(){
    if(!currentAudio||!result||!resultInput)return;
    setTestArea('form');
    try{
      const plan=currentAudio.delivery_plan,voice=config?.profiles.find(profile=>profile.id===result.profile_id);
      const generation=restoreGeneration(plan?.generation??resultInput.speech.generation??voice?.generation);
      const checkpoint=plan?.checkpoint_id??voice?.checkpoint_id;
      keepReviewSource({id:currentAudio.id,audio_url:currentAudio.audio_url,duration:currentAudio.duration,text:result.spoken_text,profile_id:result.profile_id,checkpoint_id:checkpoint,
        language:plan?.language??result.language,generation,speed:plan?.speed??resultInput.speech.speed??voice?.speed??1,settings_known:checkpoint===FISH_DRAMA3_CHECKPOINT?typeof plan?.speed==='number':Boolean(plan?.generation&&generation)},plan);
      window.location.assign(window.location.pathname.replace(/\/sandbox\/?$/, '/voices/')+'?section=review');
    }
    catch{setIssue({title:'Audio review could not open',message:'Download the WAV and open Review generated audio in My Voices.'});}
  }
  const overlayIsReply=Boolean(result?.reply&&!separatePersonaAlert&&result.donation_route!=='impersonator');
  const overlayDonation=fresh&&result&&draft&&!deterministicBlock?{id:result.id,user:overlayIsReply?'AI test reply':draft.user,amount:draft.amount,currency:draft.currency,text:displayText,kind:overlayIsReply?'reply' as const:'donation' as const,emotes:result.analysis?.emotes??[]}:null;

  const overlayRule=result?.routing?.matched_rule!=null?draft?.filters.rules[result.routing.matched_rule]:undefined;
  const routedIntro=overlayRule?.sound_mode==='none'?null:overlayRule?.sound_id??draft?.filters.alert_sound_id;
  const currentTaskResult=!result||result.kind===draft?.kind;
  const missingReply=result?.kind==='question'&&!result.reply;
  const replyFacts=result?.reply?.current_facts;
  const replyContext=personaReplyLabel(replyFacts)??(result?.reply?.reply_origin==='news'&&replyFacts?.status==='matched'
    ?`From ${newsReplyLabel(replyFacts)}`:null);
  const replyModelId=result?.reply?.model_id;
  const replyModel=result?.reply?.reply_origin==='news'?null:modelOptions.find(model=>model.id===replyModelId)?.name??replyModelId;
  const resultLanguage=result?.reply?.custom_reply_language||result?.language.toUpperCase();
  const replyFeedback=<>
    {replyModel&&<p className="sandbox-field-help">{replyModel}{result?.reply?.model_resolution?.fallback_used?' · Reply fallback':''}</p>}
    {replyContext&&<p className="sandbox-field-help">{replyContext}</p>}
    {result?.reply?.completion_warning&&<p className="notice" role="status">{result.reply.completion_warning}</p>}
  </>;
  const replyStage=missingReply?result.stages.find(stage=>stage.id==='reply'):null;
  const extras=<><button type="button" className="button small" onClick={()=>setExamplesOpen(true)}>Examples &amp; sounds</button><button type="button" className="button small" onClick={()=>{setPresetVisited(true);setPresetOpen(true);}}>Presets</button></>;
  const retry=issue?.retry;
  const feedback=working?null:issue?<div ref={errorBox} className="notice sandbox-request-error" role="alert" tabIndex={-1}>
    <strong>{issue.title}</strong><p>{issue.message}</p>
    {retry&&<button type="button" className="button small" disabled={renderUnconfirmed?stopping:retry==='render'?(!canRun||!fresh):!canPrepare} onClick={()=>void perform(retry,undefined,feedbackArea)}>{renderUnconfirmed?'Check generation status':issue.needsNewTest?'Run a new test':retry==='render'?'Try speech again':'Try test again'}</button>}
    {issue.status&&<details><summary>Technical details</summary><p>Response code {issue.status} · <Link href="/observability/">Open logs</Link></p></details>}
  </div>:testNotice?<p className="notice" role="status">{testNotice}</p>:null;
  return <div className={`speech-sandbox-workspace sandbox-declutter${quickVoice?' is-voice-audition':''}`}>
    <div className="sandbox-heading"><div><h1>Speech sandbox</h1><p>Preview speech and persona replies privately. Your live alert queue stays untouched.</p></div></div>
    <div className="sandbox-mode-bar">
      <SandboxTabs current={draft?.kind==='question'?'personas':'voices'} disabled={Boolean(working)} choose={section=>{
        if(!draft){changeSandboxSection(section);return;}
        navigateTab(section==='personas'?'question':lastVoiceKind.current,true,false);
      }}/>
      {draft?.kind!=='question'&&<div className="sandbox-test-selector"><label htmlFor="sandbox-test-kind">What would you like to test?</label><select id="sandbox-test-kind" data-guide-navigation="voice-test-kind" value={draft?.kind??'tts'} disabled={!draft||Boolean(working)} onChange={event=>navigateTab(event.target.value as SandboxTab,true,false)}><option value="tts">Text to speech</option><option value="donation">Donation</option></select>{draft?.kind==='donation'&&<button type="button" className="button" data-guide-navigation="overlay-preview" aria-expanded={overlayOpen} aria-controls={overlayVisited?'sandbox-overlay-panel':undefined} onClick={event=>openOverlay(event.currentTarget)}>Open overlay preview</button>}</div>}
    </div>
    {storageNote&&<p className="notice" role="status">{storageNote}</p>}{notice&&<p className="notice" role="status">{notice}</p>}
    {loadError&&<div className="workspace-feedback is-error" role="alert"><p>{loadError}</p><button className="button" disabled={!online||loading||!!working} onClick={()=>void load()}>Retry test options</button></div>}
    {!config&&!loadError&&<p className="sandbox-opening" role="status">{online?'Loading your voices and test options…':refreshing?'Checking the local connection…':'Open Yap! on this computer, then choose Retry connection above.'}</p>}
    {personaPickerOpen&&config&&<SandboxPersonaPicker presets={personaPresets} selectedId={draft?.chat.preset_id??null} language={effectiveLanguage} onChoose={choosePreset} onClose={()=>setPersonaPickerOpen(false)}/>}
    {draft&&<>
      <div id="sandbox-task-panel" role="tabpanel" aria-labelledby={`sandbox-section-${draft.kind==='question'?'personas':'voices'}`}>
        {incomingVoice&&config&&!linkedVoice&&<p className="notice" role="status">This voice is unavailable. Choose another saved voice, or <Link href="/voices/">open My Voices</Link>.</p>}
        <div className="sandbox-focused-flow">
        <section id="sandbox-message" tabIndex={-1} className="panel" aria-label="Sandbox test input"><div className="panel-header"><h2 ref={taskHeading} tabIndex={-1}><MessageSquare size={17}/><label htmlFor="sandbox-message-input">{draft.kind==='question'?'Your question':draft.kind==='donation'?'Donation message':'Your message'}</label></h2></div><form id="sandbox-test-form" className="panel-content" onSubmit={event=>void perform(quickVoice?'preview':'prepare',event)}>

            <div className="sandbox-compose">
              <textarea id="sandbox-message-input" aria-label="Sandbox message" rows={5} maxLength={1000}
                value={draft.text} onChange={event=>update({text:event.target.value})}
                placeholder={draft.kind==='question'?'Ask your persona a question…':draft.kind==='donation'?'Write a sample donation…':'Type the words you want to hear…'}
                aria-describedby="sandbox-input-help"
                onKeyDown={event=>{
                  if(event.key!=='Enter'||!(event.ctrlKey||event.metaKey)||event.altKey||event.shiftKey||event.nativeEvent.isComposing)return;
                  event.preventDefault();
                  if(!event.repeat&&(quickVoice?canRun&&!quickVoiceProblem:canPrepare))event.currentTarget.form?.requestSubmit();
                }}/>
              <p id="sandbox-input-help" className="sandbox-field-help">
                <span>{draft.text.length.toLocaleString()} / 1,000 characters{draft.kind==='question'?' · Put tags like [q] first.':''}</span>
                <span className="sandbox-run-key"><kbd>Ctrl</kbd> + <kbd>Enter</kbd> to run</span>
              </p>

              {draft.kind==='question'&&<>
                <div className="sandbox-persona-choice sandbox-persona-compact">
                  <label>Reply persona<select aria-label="Reply persona" value={draft.chat.preset_id?`preset:${draft.chat.preset_id}`:draft.chat.persona_id??''} onChange={event=>choosePersona(event.target.value)} disabled={!config||savingCharacter}>
                    <option value="">Neutral test persona</option>
                    {draft.chat.persona_id&&!selectedPersona&&<option value={draft.chat.persona_id}>Saved persona unavailable</option>}
                    {draft.chat.preset_id&&<option value={`preset:${draft.chat.preset_id}`}>{selectedPreset?.name??'Fictional preset unavailable'}</option>}
                    {Boolean(config?.personas.length)&&<optgroup label="Saved personas">{config?.personas.map(person=><option value={person.id} key={person.id}>{person.name}</option>)}</optgroup>}
                  </select></label>
                  <button type="button" className="button small" disabled={!personaPresets.length||savingCharacter} onClick={()=>setPersonaPickerOpen(true)}>Choose a test persona</button>
                </div>
                <div className="sandbox-task-tools"><button type="button" className="text-button" disabled={Boolean(working)} onClick={()=>{navigateTab('donation',true,false,true);openOptions('persona');}}>Test persona on a donation <ChevronRight size={14}/></button></div>
                <SandboxReplyControls settings={draft.chat.settings} onChange={updateChatSettings} onlineFacts={currentFactsAvailable} scope="main" disabled={Boolean(working)}/>
              </>}
              {draft.kind==='donation'&&<p className="sandbox-donor-summary">{draft.user} · {draft.amount} {draft.currency}<button type="button" className="text-button" onClick={()=>openOptions('donor')}>Edit donation details</button><button type="button" className="text-button" onClick={()=>openOptions('persona')}>Test persona behavior</button><span>{draft.chat.enabled?personaDonationLabels[draft.chat.settings.donation_mode??'action']:personaDonationLabels.read}</span></p>}
            </div>
            <div className="sandbox-output">
              <div className="sandbox-form-grid spaced"><label>Test language<select aria-label="Sandbox language" aria-describedby="sandbox-language-help" value={draft.language} onChange={event=>update({language:event.target.value as SandboxInput['language']})}>{analysisLanguages.map(language=><option key={language.id} value={language.id}>{language.id==='auto'?`Automatic — ${separateSpeechLanguage??automaticLanguageName}`:language.name}</option>)}</select></label><label>Voice profile<select aria-label="Sandbox voice profile" value={draft.profile_id??''} onChange={event=>update({profile_id:event.target.value||null})}><option value="">{draft.kind==='tts'?'Choose a voice profile':'Follow voice rules / default voice'}</option>{draft.profile_id&&!config?.profiles.some(profile=>profile.id===draft.profile_id)&&<option value={draft.profile_id}>Saved profile unavailable</option>}{config?.profiles.map(profile=><option value={profile.id} key={profile.id}>{profile.name}</option>)}</select></label></div>
              {usesFish&&<p className="sandbox-field-help">Speech model · Fish Audio Drama 3{greenroom&&<>{' '}<button type="button" className="text-button" onClick={()=>openOptions('voice')}>Test mood · {fishMoodSummary(draft.speech.mood?draft.speech:config?.defaults.expression)}</button></>}</p>}
              <p id="sandbox-language-help" className="sandbox-field-help">{draft.language==='auto'
                ?separateSpeechLanguage?`Speech uses ${separateSpeechLanguage} from your voice. Text analysis uses ${languageName}.`
                  :`Automatic language: ${languageName}${languageChoice?.source==='primary'?' from your Yap! setup':''}`
                :`Language: ${languageName}`}</p>{!quickVoice&&config&&!config.profiles.length&&<p className="sandbox-field-help">You can still test text and visuals. <Link href="/voices/?section=create">Create a voice</Link> to hear them.</p>}
              {quickVoice&&<>
                <div className="sandbox-run-actions"><button type="submit" aria-keyshortcuts="Control+Enter Meta+Enter" className="button primary" disabled={!canRun||Boolean(quickVoiceProblem)} aria-describedby={quickVoiceProblem?'sandbox-voice-input-problem':undefined}>{working?<LoaderCircle size={16} className="spin"/>:<Volume2 size={16}/>} {working==='prepare'?'Checking your message…':rendering?'Preparing speech…':'Generate preview'}</button>{feedbackArea==='form'&&settledControls}</div>
                {quickVoiceProblem&&<p id="sandbox-voice-input-problem" className="sandbox-field-help" role="status">{quickVoiceProblem}{online&&!inputProblem&&!actionProblem&&(missingFish?<>{' '}<Link href="/models/#fish-drama3">Open Fish Audio setup</Link></>:missingSpeechRuntime?<>{' '}<Link href="/settings/#workspace-status">Open speech setup</Link></>:!config?.profiles.length?<>{' '}<Link href="/voices/?section=create">Create a voice</Link></>:null)}</p>}
              </>}
              {!quickVoice&&<div className="sandbox-run-actions"><button type="submit" aria-keyshortcuts="Control+Enter Meta+Enter" className="button primary" disabled={!canPrepare} aria-describedby={personaReplyProblem?'sandbox-reply-readiness':undefined}>{working==='prepare'?<LoaderCircle size={16} className="spin"/>:<FlaskConical size={16}/>} {draft.kind==='question'?(working==='prepare'?'Preparing reply…':'Generate reply'):(working==='prepare'?'Checking donation…':'Test donation')}</button>{feedbackArea==='form'&&settledControls}</div>}
              {!quickVoice&&(inputProblem||actionProblem)&&<p className="sandbox-field-help error-text" role="status">{inputProblem||actionProblem}</p>}
              {!quickVoice&&!online&&config&&<p className="sandbox-field-help" role="status">The sandbox is offline. Your draft is safe. Use Refresh connection in the toolbar to start a new test.</p>}
              {personaReplyProblem&&<p className="sandbox-field-help" id="sandbox-reply-readiness" role="status">{personaReplyProblem}</p>}
            </div>
            {quickVoice&&feedbackArea==='form'&&working==='render'&&progress}
            {feedbackArea==='form'&&feedback}
            <div className="sandbox-task-tools" role="group" aria-label="Private test tools">
              <button type="button" className="button small" onClick={()=>openOptions()}><SlidersHorizontal size={14}/>Options</button>
              {draft.kind!=='question'&&<button type="button" className="button small" disabled={!hasSelectedVoice} title={!hasSelectedVoice?'Choose a saved voice first':undefined} onClick={()=>setSettingsVoice(selectedSpeechVoice?.id??'')}>Adjust voice settings</button>}
              {advanced?extras:<details className="sandbox-extra-tools"><summary>Examples &amp; presets</summary><div>{extras}</div></details>}
              {advancedOverrides&&<span className="tag subtle">Custom options</span>}
            </div>
            {draft.kind==='question'&&<>
              {config&&<div className="sandbox-reply-model-summary">
                <p className="sandbox-field-help">Reply model · <strong>{readyPersonaModel?.name??requestedPersonaModel?.name??(replyModelMissing?'No model ready':'Automatic selection')}</strong></p>
                {missingRecommendation&&<p className="sandbox-field-help" role="status">
                  {missingRecommendation.name} needs a download.{readyPersonaModel?` This test can use ${readyPersonaModel.name} in the meantime.`:''}
                  {missingRecommendation.downloadable!==false&&!recommendedModelIds.has(missingRecommendation.id)&&` Download size ${Math.round(missingRecommendation.size_bytes/1e6)} MB.`}
                </p>}
                {recommendedModels.length>0&&<div className="sandbox-recommendations" role="group" aria-label="Recommended reply models">
                  <p className="sandbox-field-help">{recommendationHeading}</p>
                  <ul>{recommendedModels.map(model=><li key={model.id}>
                    <div><strong>{model.name}</strong><p className="sandbox-field-help">{model.status==='ready'?'Downloaded':model.downloadable===false?'Unavailable':`${Math.round(model.size_bytes/1e6)} MB download`}</p></div>
                    {model.status==='ready'?<button type="button" className="button small" disabled={!!working} aria-pressed={pinnedReplyId===model.id} onClick={()=>chooseReplyModel(model.id)}>Use {model.name}</button>:
                      model.downloadable!==false&&<button type="button" className="button small" disabled={downloadDisabled} onClick={()=>void downloadRecommendedModel(model)}>
                        <ArrowDownToLine size={14}/>{missingRecommendation?.id===model.id?'Download recommended model':`Download ${model.name}`}
                      </button>}
                  </li>)}</ul>
                </div>}
                <div className="sandbox-task-tools">
                  {missingRecommendation&&missingRecommendation.downloadable!==false&&!recommendedModelIds.has(missingRecommendation.id)&&<button type="button" className="button small" disabled={downloadDisabled} onClick={()=>void downloadRecommendedModel(missingRecommendation)}><ArrowDownToLine size={14}/>Download recommended model</button>}
                  <button type="button" className="button small" disabled={!!working} onClick={openReplyModelPicker}>Choose a different model</button>
                  {(replyRuntimeMissing||(replyModelMissing&&!personaModels.some(model=>model.status==='ready')&&!downloadableRecommendationMissing))&&<Link className="text-button" href="/streamer/?tab=chat">Open model setup</Link>}
                  {(personaReplyProblem||downloadableRecommendationMissing)&&<button type="button" className="text-button" disabled={!online||loading||!!working} onClick={()=>void load()}>{loading?'Refreshing models…':'Refresh model status'}</button>}
                </div>
                {modelDownload?.problem&&<p className="sandbox-field-help error-text" role="alert">{modelDownload.problem}</p>}
                {modelDownload?.job&&(pendingModelDownload||modelDownload.job.status==='failed'||modelDownload.job.status==='cancelled')&&<div className="sandbox-reply-download">
                  <p className="sandbox-field-help" role="status">{modelDownload.name} · {modelDownload.job.message}</p>
                  {pendingModelDownload&&<progress aria-label="Recommended model download progress" max={100} value={modelDownload.job.progress??undefined}/>}
                </div>}
                {modelDownload?.job?.status==='complete'&&<p className="sandbox-field-help" role="status">{modelDownload.name} downloaded.</p>}
                {modelDownload&&!modelDownload.job&&!modelDownload.problem&&<p className="sandbox-field-help" role="status">Starting download for {modelDownload.name}…</p>}
              </div>}
              {config?.character_controls_available&&<details className="sandbox-character-options">
                <summary>Character controls</summary>
                <div className="sandbox-character-body">
                  <p className="sandbox-field-help">{selectedPersona?'Try a different character style here. Save for Live to update this persona.':selectedPreset?'Questionnaire influence controls how closely the reply follows this sample’s character description. Changes apply to this private test.':'The neutral persona has no questionnaire answers. Choose a saved persona or sample to test character influence.'}</p>
                  <PersonaCharacterControls value={testCharacter} onChange={changeTestCharacter} disabled={savingCharacter} heading={false}/>
                  {selectedPersona&&<div className="sandbox-character-actions">
                    <button type="button" className="button small" onClick={()=>void saveCharacterForLive()} disabled={!online||!hasCharacterChanges||savingCharacter}>{savingCharacter?'Saving…':'Save for Live'}</button>
                    {hasCharacterChanges&&<button type="button" className="text-button" disabled={savingCharacter} onClick={()=>changeTestCharacter(savedCharacter)}>Use saved character settings</button>}
                  </div>}
                  {characterSaveError&&<div className="sandbox-character-actions"><p role="alert" className="sandbox-field-help error-text">{characterSaveError}</p><button type="button" className="text-button" disabled={loading} onClick={()=>{setCharacterSaveError('');void load();}}>Reload saved options</button></div>}
                </div>
              </details>}
            </>}
            {!working&&(!result||!currentTaskResult||stale)&&<SandboxProcess kind={draft.kind} phase="draft"/>}
          </form></section>
        {quickVoice&&((result&&currentTaskResult)||working)&&<><section id="sandbox-voice-preview" className="panel sandbox-voice-preview" aria-label="Private voice preview"><div className="panel-header"><h2 ref={auditionHeading} tabIndex={-1}><AudioLines size={17}/>Your voice preview</h2></div><div className="panel-content">

            {!overlayOwnsTest&&!inspectionOpen&&(working!=='render'||feedbackArea==='result')&&progress}
            {feedbackArea==='result'&&<>{settledControls}{feedback}</>}

            {stale&&currentTaskResult&&<p className="notice" role="status">Your message changed. Generate preview again to hear it.</p>}

            {expired&&!stale&&<p className="notice" role="status">This private test expired. Generate preview again before playing it.</p>}

            {fresh&&result&&<>

              {deterministicBlock&&<p className="notice error-text" role="alert">Blocked by message filters. Change the message or inspect the analysis before trying again.</p>}

              {(result.review.decision==='hold'||result.review.decision==='block')&&!deterministicBlock&&<div className="notice" role="status"><strong>{result.review.decision==='hold'?'Would wait for human approval':'Would be blocked live'}</strong><p>{result.review.reason??'Your review policy needs attention.'} This private test does not approve or send a live alert.</p>{privateReviewChoice&&<button type="button" className="button small" disabled={!canRun} onClick={()=>void perform('render',undefined,'result')}>Generate private preview anyway</button>}</div>}

              {result.analysis?.warnings.length? <details><summary>Reading warnings · {result.analysis.warnings.length}</summary>{result.analysis.warnings.map((warning,index)=><p className="sandbox-warning" key={index}>{warning}</p>)}</details>:null}

              {result.stages.some(stage=>['unavailable','error'].includes(stage.status))&&<button type="button" className="text-button" onClick={inspectTest}>Review unavailable checks</button>}

              {speechReadiness}

              {(result.spoken_text!==draft.text||!currentAudio)&&<details className="sandbox-voice-words"><summary>Words prepared for speech</summary><p>{result.spoken_text||'No spoken words remain.'}</p></details>}

            </>}

            <VoicePreviewPlayer audio={currentAudio} previewKey={previewKey} disabled={!fresh||Boolean(working)||deterministicBlock}/>{currentAudio?.delivery_plan?.checkpoint_id===FISH_DRAMA3_CHECKPOINT&&currentAudio.delivery_plan.mood&&<p className="sandbox-field-help">Preview mood · {fishMoodSummary(currentAudio.delivery_plan)}</p>}{currentAudio&&<button type="button" className="button small" onClick={reviewCurrentAudio}>Review this audio</button>}{sourceComparison}{arrangement}

            {result&&currentTaskResult&&<button type="button" className="text-button voice-inspect-test" onClick={inspectTest}>View analysis</button>}

            {currentAudio&&draft.profile_id&&<nav className="voice-preview-next" aria-label="Use this tested voice"><Link href={'/streamer/?tab=voices&voice='+encodeURIComponent(draft.profile_id)}>Set up for Streamer</Link><Link href={'/studio/?voice='+encodeURIComponent(draft.profile_id)}>Use in Studio</Link></nav>}

          </div></section></>}
        {!quickVoice&&((result&&currentTaskResult)||working)&&<>
          <section id="sandbox-results" tabIndex={-1} className="panel" aria-label="Sandbox test results"><div className="panel-header"><h2 ref={resultsHeading} tabIndex={-1}><Sparkles size={17}/>Result</h2>{stale&&<span className="tag subtle">OUT OF DATE</span>}</div><div className="panel-content">

            {!overlayOwnsTest&&!inspectionOpen&&progress}
            {feedbackArea==='result'&&<>{settledControls}{feedback}</>}

            {result&&currentTaskResult&&<>

              {stale&&<p className="notice" role="status">This is the previous result. Test again to use your edited message and options.</p>}

              {expired&&!stale&&<p className="notice" role="status">This test expired. Run it again for fresh results.</p>}

              <div className="sandbox-result-summary"><strong>{deterministicBlock?'Blocked by message filters':result.review.decision==='block'?'Would be blocked live':result.review.decision==='hold'?'Would wait for human approval':missingReply?'No reply generated':currentAudio?`Private audio ready · ${currentAudio.duration.toFixed(1)} s`:result.renderable?'Text test complete':'Analysis complete'}</strong><span>{seconds(result.timings.total_seconds)} · {resultLanguage}</span></div>
              {missingReply&&!deterministicBlock&&<div className="sandbox-missing-reply"><p>{replyStage?.reason??'The reply step did not return a message.'}</p><button type="button" className="text-button" onClick={()=>openOptions('persona')}>Check reply options</button></div>}

              {result.review.reason&&<p className="sandbox-field-help">{result.review.reason}</p>}<p className="sandbox-field-help">Voice: {config?.profiles.find(profile=>profile.id===result.profile_id)?.name??'No voice selected'}{result.reply?.persona_name?` · Persona: ${result.reply.persona_name}${result.reply.persona_temporary?' (not saved)':''}`:''}</p>
              {result.kind==='donation'&&result.donation_route&&!deterministicBlock&&<p className="sandbox-field-help">
                Donation handling · {personaDonationLabels[result.donation_route]}
                {!result.reply&&['impersonator','commentator','answerer'].includes(result.donation_route)&&' · Standard reading used'}
              </p>}
              {separatePersonaAlert&&result.reply&&<p className="sandbox-field-help">Persona alert · {result.reply.display_text??result.reply.text}</p>}

              {(result.review.decision==='hold'||result.review.decision==='block')&&!deterministicBlock&&<p className="sandbox-field-help">This review policy would hold or block the message live. You can still audition it privately; no live alert is approved or sent.</p>}

              {draft.kind==='question'&&replyPreset&&<div className="sandbox-reply-persona"><SandboxPersonaAvatar id={replyPreset.avatar.id} label={`${replyPreset.name} fictional avatar`}/><div><strong>{replyPreset.name}</strong><p>Fictional preset</p></div></div>}

              {missingReply&&result.spoken_text&&<strong className="sandbox-result-label">Your message prepared for speech</strong>}<p className="sandbox-result-spoken">{result.spoken_text||'No speech output.'}</p>
              {replyFeedback}
              <ReplyFactSources key={result.id} facts={replyFacts} channelKnowledge={result.reply?.channel_knowledge} savedChannelAnswer={result.reply?.channel_answer_fallback} showUnrequested={draft.kind==='question'}/>
              <details className="sandbox-result-details"><summary>Analysis & delivery details</summary>              <div className="sandbox-text-overview"><div data-advanced><span>Received</span><p>{result.original_text}</p></div>{result.reply&&<div data-advanced><span>Reply before filters</span><p>{result.reply.text}</p></div>}<div><span>On-screen message</span><p>{displayText||'No on-screen words remain.'}</p></div><div><span>Words sent to speech</span><p>{result.spoken_text||'No speech output.'}</p></div></div>

              {result.analysis?.warnings.map((warning,index)=><p className="sandbox-warning" key={index}>{warning}</p>)}

              <ul data-simple className="sandbox-simple-checks" aria-label="Test checks">{result.stages.filter(stage=>['changed','blocked','held','unavailable','error'].includes(stage.status)).map(stage=><li key={stage.id}><strong>{stage.label}: {labels[stage.status]}</strong>{stage.reason&&<p>{stage.reason}</p>}</li>)}</ul><ol data-advanced className="sandbox-stages" aria-label="Test pipeline stages">{result.stages.map(stage=><StageReceipt key={stage.id} stage={stage} models={modelOptions}/>)}</ol>

              {result.delivery_plan&&<SandboxDeliveryDetails plan={result.delivery_plan}/>}

<button type="button" className="text-button spaced" onClick={downloadReport}>Download test report</button></details>
              {!currentAudio&&<div className="sandbox-speech-action"><button type="button" className="button primary" disabled={!canRun||!fresh||deterministicBlock||!result.renderable} onClick={()=>void perform('render',undefined,'result')}>{working==='render'?<LoaderCircle size={16} className="spin"/>:<Volume2 size={16}/>}Generate speech</button></div>}

{speechReadiness}





            </>}

          </div></section>
          {currentAudio&&currentTaskResult&&<section className="panel sandbox-listen-panel" aria-label="Private speech playback"><div className="panel-header"><h2 ref={previewHeading} tabIndex={-1}>Listen</h2><button type="button" className="button small" data-guide-navigation="overlay-preview" aria-expanded={overlayOpen} aria-controls={overlayVisited?'sandbox-overlay-panel':undefined} onClick={event=>openOverlay(event.currentTarget)}>Preview overlay</button></div><div className="panel-content"><VoicePreviewPlayer audio={currentAudio} previewKey={previewKey} disabled={!fresh||Boolean(working)||deterministicBlock}/><button type="button" className="button small" onClick={reviewCurrentAudio}>Review this audio</button>{sourceComparison}{arrangement}<button type="button" className="text-button" disabled={!canRun||!fresh||deterministicBlock} onClick={()=>void perform('render')}>Generate speech again</button></div></section>}
        </>}
        </div>
      </div>
      {overlayVisited&&<aside id="sandbox-overlay-panel" className="sandbox-floating-overlay" aria-label="Overlay preview" hidden={!overlayOpen} onKeyDown={event=>{if(event.key==='Escape'&&event.target instanceof Element&&!event.target.closest('dialog')){event.preventDefault();closeOverlay();}}}>
        {!fresh&&<p className="notice">Run a speech, donation or reply test first to preview its overlay.</p>}
        <section id="sandbox-preview" tabIndex={-1} className="panel" aria-label="Sandbox overlay test"><div className="panel-header"><h2 ref={overlayHeading} tabIndex={-1}><AudioLines size={17}/>Overlay preview</h2><button type="button" className="button small" data-guide-navigation="close-overlay-preview" onClick={closeOverlay}>Close preview</button></div><div className="panel-content">

            {overlayOwnsTest&&<>{progress}{settledControls}{feedback}</>}
            {separatePersonaAlert&&fresh&&<p className="sandbox-field-help">This shows the donor’s alert. In Live, the persona gets a separate alert.</p>}
            <SandboxOverlayPreview previewKey={previewKey} donation={overlayDonation} appearance={selectedAppearance} audio={currentAudio} displaySeconds={displaySeconds} disabled={!overlayOpen||!fresh||!!working||Boolean(overlayProblem)||deterministicBlock}
              routedIntro={routedIntro} explicitIntro={overlayRule?.sound_mode==='none'||Boolean(overlayRule?.sound_id)}
              onGenerateSpeech={online&&fresh&&result?.renderable&&!deterministicBlock?()=>void perform('render',undefined,'overlay'):undefined} generating={working==='render'}/>

            {overlayProblem&&<p className="notice error-text" role="alert">Set {overlayProblem.replaceAll('_',' ')} from {overlayLimits[overlayProblem][0]} to {overlayLimits[overlayProblem][1]} before playing the overlay. Your last valid design is kept.</p>}



            <button type="button" className="button small" onClick={()=>setOverlayOptionsOpen(true)}><SlidersHorizontal size={14}/>Overlay appearance</button>

          </div></section>
      </aside>}
      
      {optionsVisited&&<ChatDialog id="sandbox-options-dialog" title="Private test options" eyebrow="SANDBOX" description="Changes stay in this test draft." open={optionsOpen} onClose={()=>setOptionsOpen(false)}>
        <div className="sandbox-dialog-layout"><div className="sandbox-option-tabs" role="tablist" aria-label="Test option sections">{optionSections.filter(item=>item.id!=='donor'||draft.kind==='donation').filter(item=>item.id!=='persona'||draft.kind==='question'||draft.chat.enabled||optionSection==='persona').map(item=><button type="button" role="tab" aria-selected={optionSection===item.id} id={`sandbox-option-${item.id}`} aria-controls={`sandbox-option-panel-${item.id}`} tabIndex={optionSection===item.id?0:-1} key={item.id} onClick={()=>setOptionSection(item.id)} onKeyDown={event=>{const visible=optionSections.filter(item=>item.id!=='donor'||draft.kind==='donation').filter(item=>item.id!=='persona'||draft.kind==='question'||draft.chat.enabled||optionSection==='persona');const index=visible.findIndex(value=>value.id===item.id),offset=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0;const next=event.key==='Home'?visible[0]:event.key==='End'?visible.at(-1):offset?visible[(index+offset+visible.length)%visible.length]:null;if(next){event.preventDefault();setOptionSection(next.id);requestAnimationFrame(()=>document.getElementById(`sandbox-option-${next.id}`)?.focus());}}}>{item.label}</button>)}</div>
        <section className="sandbox-option-panel sandbox-modal-fields" role="tabpanel" id="sandbox-option-panel-voice" aria-labelledby="sandbox-option-voice" hidden={optionSection!=='voice'}><div className="sandbox-form-grid"><label>Speaking-style workflow<select aria-label="Sandbox speaking style" value={draft.speech.mode} onChange={event=>update({speech:{...draft.speech,mode:event.target.value as 'natural'|'automatic'}})}><option value="natural">Natural · primary recording</option><option value="automatic">Automatic · analyse shorter phrases</option></select></label>{!usesFish&&<label>Speech quality<select aria-label="Sandbox speech quality" value={draft.speech.quality} onChange={event=>update({speech:{...draft.speech,quality:event.target.value as 'profile'|'fast'|'balanced'}})}><option value="profile">Keep saved profile quality</option><option value="fast">Fast preview · 16 steps</option><option value="balanced">Balanced preview · 32 steps</option></select></label>}</div><label className="check-label"><input type="checkbox" checked={draft.speech.speed!==null} onChange={event=>update({speech:{...draft.speech,speed:event.target.checked?1:null}})}/>Override the saved speaking speed</label>{draft.speech.speed!==null&&<label>Test speaking speed<input aria-label="Sandbox speaking speed" type="number" min={.5} max={2} step={.05} value={draft.speech.speed} onChange={event=>update({speech:{...draft.speech,speed:Number(event.target.value)}})}/></label>}

              {usesFish&&greenroom&&<FishMoodControls value={draft.speech} allowInherit inherited={config?.defaults.expression} onChange={mood=>update({speech:{...draft.speech,...mood}})}/>}

              {draft.speech.mode==='automatic'&&<><label className="check-label"><input type="checkbox" checked={draft.expression.enabled} onChange={event=>update({expression:{...draft.expression,enabled:event.target.checked}})}/>Use the local speaking-style analyser</label><fieldset disabled={!draft.expression.enabled}><label>Style-analysis model<select aria-label="Sandbox style-analysis model" value={draft.expression.model_selection==='auto'?'':draft.expression.model_id} onChange={event=>update({expression:{...draft.expression,model_selection:event.target.value?'manual':'auto',...(event.target.value?{model_id:event.target.value}:{})}})}><option value="">Automatic compatible model</option>{modelOptions.map(model=><option key={model.id} value={model.id} disabled={model.status!=='ready'}>{model.name}{model.status!=='ready'?' · not downloaded':''}</option>)}</select></label><div className="sandbox-form-grid spaced"><label>Maximum phrase groups<input aria-label="Sandbox maximum phrase groups" type="number" min={1} max={24} value={draft.expression.max_segments} onChange={event=>update({expression:{...draft.expression,max_segments:Number(event.target.value)}})}/></label><label>Style-analysis limit (seconds)<input aria-label="Sandbox style-analysis limit" type="number" min={2} max={20} value={draft.expression.timeout_seconds} onChange={event=>update({expression:{...draft.expression,timeout_seconds:Number(event.target.value)}})}/></label></div></fieldset><p className="sandbox-field-help">{usesFish?'Fish uses the analysis for emotion, intonation and emphasis. Punctuation still guides delivery when the analyser is unavailable.':'Punctuation still guides questions, emphasis and pauses when model analysis is unavailable. Emotion comes from matching recorded takes when available.'}</p></>}

              {draft.speech.mode==='automatic'&&<label data-advanced>Automatic phrasing<select aria-label="Sandbox automatic phrasing" value={draft.expression.render_grouping??'fluent'} onChange={event=>update({expression:{...draft.expression,render_grouping:event.target.value as SpeechRenderGrouping}})}><option value="precise">Separate phrasing · retain every analysis pause</option><option value="fluent">Fluent phrasing · group matching voice and speed</option></select><small className="sandbox-field-help">Fluent phrasing groups clauses using the same recording and speed while keeping their punctuation. Separate phrasing retains every analysis pause. Manual section boundaries stay as you set them.</small></label>}

              {usesFish?<p className="sandbox-field-help">Fish Audio Drama 3 uses its own expressive rendering. Choose a short message for a faster first preview.</p>:<><p className="sandbox-field-help">{draft.speech.quality==='fast'?'Fast preview uses 16 steps for this test, including when custom native settings specify more.':draft.speech.quality==='balanced'?'Balanced preview uses 32 steps for this test, including when custom native settings specify more.':draft.speech.generation?'Your custom native settings apply only to this test.':'The saved voice generation preferences are used. They are not changed by testing.'}</p><VoiceGenerationControls allOptions value={draft.speech.generation} onChange={generation=>update({speech:{...draft.speech,generation,quality:generation?'profile':draft.speech.quality}})}/></>}

            </section>
<section className="sandbox-option-panel sandbox-modal-fields" role="tabpanel" id="sandbox-option-panel-reading" aria-labelledby="sandbox-option-reading" hidden={optionSection!=='reading'}>
              <label className="check-label"><input type="checkbox" aria-label="Sandbox express reactions as sounds" checked={draft.analysis.express_reactions??true} onChange={event=>update({analysis:{...draft.analysis,express_reactions:event.target.checked}})}/>Express reactions as sounds</label>
              <p className="sandbox-field-help">{REACTION_SOUND_HELP}</p>
              <fieldset data-advanced className="sandbox-form-grid" disabled={draft.analysis.express_reactions===false}>
                {([['emoji_mode','Emoji'],['emoticon_mode','Text faces']] as const).map(([key,label])=><label key={key}>{label} in speech<select aria-label={`Sandbox ${label} in speech`} value={reactionReadingMode(draft.analysis[key])} onChange={event=>update({analysis:{...draft.analysis,[key]:reactionReadingMode(event.target.value)}})}>{REACTION_READING_CHOICES.map(([mode,name])=><option key={mode} value={mode}>{name}</option>)}</select></label>)}
              </fieldset>
              <label className="check-label"><input type="checkbox" checked={draft.analysis.enabled} onChange={event=>update({analysis:{...draft.analysis,enabled:event.target.checked}})}/>Prepare text before speech</label>
              {!draft.analysis.enabled&&<p className="sandbox-field-help">{OPTIONAL_READING_HELP}</p>}
              <label>7TV emotes in speech<select aria-label="Sandbox 7TV emotes in speech" value={draft.analysis.seven_tv_mode} onChange={event=>update({analysis:{...draft.analysis,seven_tv_mode:event.target.value as typeof draft.analysis.seven_tv_mode}})}>{SEVEN_TV_READING_CHOICES.map(([mode,label])=><option key={mode} value={mode}>{label}</option>)}</select></label>
              <fieldset disabled={!draft.analysis.enabled}><label className="check-label"><input type="checkbox" checked={draft.analysis.repair_diacritics} onChange={event=>update({analysis:{...draft.analysis,repair_diacritics:event.target.checked}})}/>Restore missing language characters</label><label className="check-label"><input type="checkbox" checked={draft.analysis.repair_spaces} onChange={event=>update({analysis:{...draft.analysis,repair_spaces:event.target.checked}})}/>Repair missing spaces</label><div className="sandbox-form-grid"><label>Repair model<select aria-label="Sandbox repair model" value={draft.analysis.model_id} onChange={event=>update({analysis:{...draft.analysis,model_id:event.target.value}})}><option value="auto">Automatic for the test language</option>{draft.analysis.model_id!=='auto'&&!modelOptions.some(model=>model.id===draft.analysis.model_id)&&<option value={draft.analysis.model_id}>Saved repair model unavailable</option>}{modelOptions.map(model=><option key={model.id} value={model.id} disabled={model.status!=='ready'}>{model.name}{model.status!=='ready'?' · not downloaded':''}</option>)}</select></label><label>Repair time limit (seconds)<input aria-label="Sandbox repair time limit" type="number" min={2} max={20} value={draft.analysis.timeout_seconds} onChange={event=>update({analysis:{...draft.analysis,timeout_seconds:Number(event.target.value)}})}/></label></div><p className="sandbox-field-help">Repair uses deterministic structured output. Its temperature and output budget are fixed by the repair workflow.</p><div className="sandbox-form-grid">{([['punctuation_mode','Punctuation'],['symbol_mode','Special symbols']] as const).map(([key,label])=><label key={key}>{label}<select aria-label={`Sandbox ${label}`} value={draft.analysis[key]} onChange={event=>update({analysis:{...draft.analysis,[key]:event.target.value}})}>{key==='punctuation_mode'?<><option value="pause">Use for pauses and delivery</option><option value="speak">Read their names</option><option value="skip">Skip punctuation</option></>:<><option value="preserve">Keep unchanged</option><option value="speak">Read their meaning</option><option value="skip">Skip</option></>}</select></label>)}</div>

              <PronunciationDictionaries scope="Sandbox" value={draft.analysis} language={effectiveLanguage} onChange={patch=>update({analysis:{...draft.analysis,...patch}})} disabled={!draft.analysis.enabled}/>

              <details><summary>Custom pronunciations</summary>{draft.analysis.replacements.map((rule,index)=><div className="sandbox-rule" key={index}><label>Find<input aria-label={`Pronunciation text ${index+1}`} value={rule.find} onChange={event=>update({analysis:{...draft.analysis,replacements:draft.analysis.replacements.map((row,at)=>at===index?{...row,find:event.target.value}:row)}})}/></label><label>Say<input aria-label={`Pronunciation replacement ${index+1}`} value={rule.replace} onChange={event=>update({analysis:{...draft.analysis,replacements:draft.analysis.replacements.map((row,at)=>at===index?{...row,replace:event.target.value}:row)}})}/></label><button type="button" className="icon-button" aria-label={`Remove pronunciation ${index+1}`} onClick={()=>update({analysis:{...draft.analysis,replacements:draft.analysis.replacements.filter((_,at)=>at!==index)}})}><Trash2 size={15}/></button></div>)}<div className="sandbox-form-grid"><label>Text or emote code<input aria-label="New sandbox pronunciation text" maxLength={100} value={newFind} onChange={event=>setNewFind(event.target.value)}/></label><label>Spoken replacement<input aria-label="New sandbox spoken replacement" maxLength={200} value={newSpoken} onChange={event=>setNewSpoken(event.target.value)}/></label></div><button type="button" className="button small" disabled={!newFind.trim()||draft.analysis.replacements.length>=100} onClick={()=>{update({analysis:{...draft.analysis,replacements:[...draft.analysis.replacements,{find:newFind,replace:newSpoken}]}});setNewFind('');setNewSpoken('');}}>Add test pronunciation</button><div className="sandbox-7tv-names">{Object.entries(draft.analysis.seven_tv_pronunciations).map(([code,spoken])=><label key={code}>{code}<input aria-label={`Sandbox 7TV spoken name for ${code}`} maxLength={120} value={spoken} onChange={event=>update({analysis:{...draft.analysis,seven_tv_pronunciations:{...draft.analysis.seven_tv_pronunciations,[code]:event.target.value}}})}/></label>)}</div><button type="button" className="button small spaced" disabled={!newFind.trim()||/\s/u.test(newFind)||!newSpoken.trim()||newSpoken.length>120} onClick={()=>{update({analysis:{...draft.analysis,seven_tv_pronunciations:{...draft.analysis.seven_tv_pronunciations,[newFind]:newSpoken}}});setNewFind('');setNewSpoken('');}}>Add 7TV spoken name</button><p className="sandbox-field-help">Choose Read emote descriptions to use a custom 7TV spoken name. The image stays visible.</p></details>

            </fieldset></section>
<section className="sandbox-option-panel sandbox-modal-fields" role="tabpanel" id="sandbox-option-panel-filters" aria-labelledby="sandbox-option-filters" hidden={optionSection!=='filters'}><label className="check-label"><input type="checkbox" checked={draft.filters.filtering_enabled!==false} onChange={event=>update({filters:{...draft.filters,filtering_enabled:event.target.checked}})}/>Apply message filters</label><fieldset disabled={draft.filters.filtering_enabled===false}><label>Banned words or phrases<textarea aria-label="Sandbox banned words" rows={3} value={(draft.filters.banned_words??[]).join('\n')} placeholder="One word or phrase per line" onChange={event=>update({filters:{...draft.filters,banned_words:event.target.value.split('\n')}})}/></label><label className="spaced">When a word matches<select aria-label="Sandbox filter behavior" value={draft.filters.filter_mode} onChange={event=>update({filters:{...draft.filters,filter_mode:event.target.value as 'scrub'|'reject'}})}><option value="scrub">Remove the matching wording</option><option value="reject">Block the message</option></select></label><div className="sandbox-form-grid spaced"><label>Special-character rule<select aria-label="Sandbox special-character rule" value={draft.filters.special_char_mode??'allow_all'} onChange={event=>update({filters:{...draft.filters,special_char_mode:event.target.value as 'allow_all'|'block_list'|'allow_list'}})}><option value="allow_all">Allow all characters</option><option value="block_list">Block listed symbols</option><option value="allow_list">Allow only listed symbols</option></select></label><label>Symbols for this rule<input aria-label="Sandbox filtered symbols" maxLength={256} value={draft.filters.special_characters??''} placeholder="@#$" onChange={event=>update({filters:{...draft.filters,special_characters:event.target.value}})}/></label></div><details><summary>Advanced regular expressions</summary><label>Patterns<textarea aria-label="Sandbox regex patterns" rows={3} value={draft.filters.patterns.join('\n')} placeholder="One expression per line" onChange={event=>update({filters:{...draft.filters,patterns:event.target.value.split('\n')}})}/></label><p className="sandbox-field-help">Patterns use the same bounded regex filtering as live donations. Accented language letters remain readable.</p></details></fieldset></section>
<section className="sandbox-option-panel sandbox-modal-fields" role="tabpanel" id="sandbox-option-panel-persona" aria-labelledby="sandbox-option-persona" hidden={optionSection!=='persona'}>
  <label className="check-label"><input type="checkbox" checked={draft.chat.enabled} disabled={draft.kind==='tts'} onChange={event=>updateChat({enabled:event.target.checked})}/>{draft.kind==='donation'?'Use a persona in this donation test':'Generate an AI reply in this test'}</label>
  <fieldset disabled={!draft.chat.enabled}>
    {draft.kind==='donation'&&<div className="sandbox-persona-donation">
      <PersonaDonationModeFields value={draft.chat.settings} onChange={updateChatSettings}/>
      <p className="sandbox-field-help">These choices apply to this private donation test.</p>
      {savedPersonaSettings&&(
        draft.chat.settings.donation_mode!==savedPersonaSettings.donation_mode||
        (draft.chat.settings.donation_fallback??'read')!==(savedPersonaSettings.donation_fallback??'read')
      )&&<button type="button" className="text-button" onClick={()=>updateChatSettings({donation_mode:savedPersonaSettings.donation_mode,donation_fallback:savedPersonaSettings.donation_fallback})}>Use saved donation mode</button>}
    </div>}
    <div className="sandbox-form-grid">
      <label>Persona<select aria-label="Sandbox persona" value={draft.chat.preset_id?`preset:${draft.chat.preset_id}`:draft.chat.persona_id??''} onChange={event=>choosePersona(event.target.value)}>
        <option value="">Neutral test persona (not saved)</option>
        {draft.chat.persona_id&&!config?.personas.some(person=>person.id===draft.chat.persona_id)&&<option value={draft.chat.persona_id}>Saved persona unavailable</option>}
        {draft.chat.preset_id&&!selectedPreset&&<option value={`preset:${draft.chat.preset_id}`}>Fictional preset unavailable</option>}
        {config?.personas.length? <optgroup label="My saved personas">{config.personas.map(person=><option key={person.id} value={person.id}>{person.name}</option>)}</optgroup>:null}
        {personaPresets.length?<optgroup label="Fictional sandbox presets">{personaPresets.map(preset=><option key={preset.id} value={`preset:${preset.id}`}>{preset.name}</option>)}</optgroup>:null}
      </select></label>
      {savedPersonaSettings?.custom_reply_language!==undefined&&<label className="check-label">
        <input type="checkbox" checked={customReply} onChange={event=>updateChat({model_id:null,settings:{...draft.chat.settings,
          ...(event.target.checked?{custom_reply_language:'',model_selection:'manual',model_id:'',fallback_model_id:null}
            :{custom_reply_language:null,model_selection:savedPersonaSettings.custom_reply_language?'recommended':savedPersonaSettings.model_selection??'per_language',
              model_id:savedPersonaSettings.model_id,fallback_model_id:savedPersonaSettings.fallback_model_id??null})}})}/>
        Use another reply language
      </label>}
      {customReply&&<label>Other reply language
        <input aria-label="Sandbox other reply language" maxLength={64} value={draft.chat.settings.custom_reply_language??''}
          onChange={event=>updateChatSettings({custom_reply_language:event.target.value})}/>
        <small>Choose a downloaded model for this reply language. The test's speech language stays the same.</small>
      </label>}
      <label>Reply model<select ref={replyModelPicker} aria-label="Sandbox reply model" value={replyModelPickerValue} onChange={event=>chooseReplyModel(event.target.value)}>
        <option value="">{customReply?'Choose a downloaded model':config?.defaults.chat.model_selection==='recommended'?'Use saved recommendation':'Use saved reply model selection'}</option>
        {!customReply&&personaModels.some(model=>chatPersonaPriority(model,effectiveLanguage)>0)&&config?.defaults.chat.model_selection!=='recommended'&&<option value="recommended">Recommended for personas</option>}
        {replyModelPickerValue&&replyModelPickerValue!=='recommended'&&!personaModels.some(model=>model.id===replyModelPickerValue)&&<option value={replyModelPickerValue}>Selected reply model unavailable for {languageName}</option>}
        {recommendedModels.length>0&&<optgroup label={recommendationHeading}>{recommendedModels.map(replyModelOption)}</optgroup>}
        {personaModels.filter(model=>!recommendedModelIds.has(model.id)).map(replyModelOption)}
      </select><small>A model you pick here stays selected when you change answer length.</small></label>
    </div>
    {readyPersonaModel&&recommendedReply&&<p className="sandbox-field-help">{readyPersonaModel.name} is ready for this test.</p>}
    <SandboxReplyControls settings={draft.chat.settings} onChange={updateChatSettings} onlineFacts={currentFactsAvailable} scope="options"/>
    <div className="sandbox-form-grid">
      <label>Reply temperature<input aria-label="Sandbox reply temperature" type="number" min={0} max={1.2} step={.1} value={draft.chat.settings.temperature} onChange={event=>updateChatSettings({temperature:Number(event.target.value)})}/></label>
      <label>Reply token limit<input aria-label="Sandbox reply token limit" type="number" min={32} max={replyTokenLimit} step={1} value={draft.chat.settings.max_tokens} onChange={event=>updateChatSettings({max_tokens:Number(event.target.value)})}/></label>
      <label>Private content preferences<select aria-label="Sandbox content preferences" value={draft.chat.settings.content_mode??'standard'} onChange={event=>updateChatSettings({content_mode:event.target.value as 'standard'|'open'})}>
        <option value="standard">Standard</option><option value="open">Open topics</option>
      </select></label>
    </div>
    <p className="sandbox-field-help">Fuller answers can use several paragraphs for detailed questions. Short answers use one short sentence.</p>
    <label className="spaced">Extra instructions for this test<textarea aria-label="Sandbox reply instructions" rows={3} maxLength={2000} value={draft.chat.extra_prompt} placeholder="For example: answer in one friendly sentence." onChange={event=>updateChat({extra_prompt:event.target.value})}/></label>
    <p className="sandbox-field-help">Choose a neutral, saved or fictional test persona. Its character controls reply style independently of the speech voice and model.</p>

              <label className="check-label"><input type="checkbox" checked={draft.actions.enabled} onChange={event=>update({actions:{...draft.actions,enabled:event.target.checked}})}/>Recognise leading action tags</label><label>Action for this test<select aria-label="Sandbox reply action" value={draft.chat.action_id??''} onChange={event=>updateChat({action_id:event.target.value||null})}><option value="">Automatic from the leading tag</option>{draft.actions.actions.map(item=><option key={item.id} value={item.id} disabled={!item.enabled}>{item.name}{!item.enabled?' · off':''}</option>)}</select></label>

              <details><summary>Customise action tags and prompts</summary><label>Action to edit<select aria-label="Sandbox action to edit" value={action?.id??''} onChange={event=>setEditorAction(event.target.value)}>{draft.actions.actions.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>{action&&<><label className="check-label"><input type="checkbox" checked={action.enabled} onChange={event=>updateAction({enabled:event.target.checked})}/>Enable {action.name} in this test</label><label>Leading tags<input aria-label="Sandbox action tags" maxLength={180} value={actionTagDrafts[action.id]??action.tags.join(' ')} onChange={event=>{setActionTagDrafts(current=>({...current,[action.id]:event.target.value}));updateAction({tags:parseActionTags(event.target.value)});}}/></label><label className="spaced">Action prompt ({promptLanguage})<textarea aria-label="Sandbox action prompt" rows={4} maxLength={1200} value={actionPromptForLanguage(action,promptLanguage).text} onChange={event=>updateAction({prompts:{...action.prompts,[promptLanguage]:event.target.value}})}/></label><label className="spaced">Additional action instructions<textarea aria-label="Sandbox extra action instructions" rows={2} maxLength={600} value={action.extra_prompt??''} onChange={event=>updateAction({extra_prompt:event.target.value})}/></label></>}<button type="button" className="button small spaced" disabled={draft.actions.actions.length>=32} onClick={()=>{const id=`sandbox-${Date.now().toString(36)}`;update({actions:{...draft.actions,actions:[...draft.actions.actions,{id,name:'Custom test action',tags:['[custom]'],prompt:'Answer the viewer briefly and personally, following the requested action.',enabled:true}]}});setEditorAction(id);}}>Add custom test action</button><p className="sandbox-field-help">Tags are literal patterns at the start of a message. Recognition uses regex, not a language model.</p></details>

            </fieldset></section>
<section className="sandbox-option-panel sandbox-modal-fields" role="tabpanel" id="sandbox-option-panel-review" aria-labelledby="sandbox-option-review" hidden={optionSection!=='review'}><label>Test review policy<select aria-label="Sandbox review policy" value={draft.review.mode} onChange={event=>update({review:{...draft.review,mode:event.target.value as SandboxInput['review']['mode']}})}><option value="off">Off · unreviewed</option><option value="manual">Hold for a human</option><option value="llm">Local AI review with human fallback</option></select></label>{draft.review.mode==='llm'&&<label className="spaced">Review model<select aria-label="Sandbox review model" value={draft.review.model_id??''} onChange={event=>update({review:{...draft.review,model_id:event.target.value||null}})}><option value="">Automatic reviewer for this language</option>{modelOptions.map(model=><option key={model.id} value={model.id} disabled={model.status!=='ready'}>{model.name}{model.status!=='ready'?' · not downloaded':''}</option>)}</select></label>}<p className="sandbox-field-help">This reports whether a live alert would need approval. Private speech remains a separate test; nothing is approved or sent to the live queue.</p></section>
<section className="sandbox-option-panel sandbox-modal-fields" role="tabpanel" id="sandbox-option-panel-donor" aria-labelledby="sandbox-option-donor" hidden={optionSection!=='donor'}><div className="sandbox-form-grid"><label>Test viewer<input aria-label="Sandbox viewer" maxLength={80} value={draft.user} onChange={event=>update({user:event.target.value})}/></label><label>Amount<input aria-label="Sandbox amount" type="number" min={0} max={1000000} step={.01} value={draft.amount} onChange={event=>update({amount:Number(event.target.value)})}/></label><label>Currency<input aria-label="Sandbox currency" maxLength={3} value={draft.currency} onChange={event=>update({currency:event.target.value.toUpperCase()})}/></label><label data-advanced>Viewer tier<input aria-label="Sandbox viewer tier" maxLength={50} placeholder="Optional" value={draft.tier} onChange={event=>update({tier:event.target.value})}/></label></div><label data-advanced className="check-label"><input type="checkbox" checked={draft.routing} disabled={draft.kind==='tts'} onChange={event=>update({routing:event.target.checked})}/>Apply copied voice and overlay rules</label><p className="sandbox-field-help">{draft.kind==='tts'?'Plain text to speech uses an explicit voice profile; donation routing is skipped.':'Change the amount, tier or command to test your saved rules. An explicit voice profile takes priority.'}</p></section>
        </div><footer className="sandbox-dialog-actions"><button type="button" className="button primary" onClick={()=>setOptionsOpen(false)}>Done</button><button type="button" className="text-button" disabled={!config||!!working} onClick={resetOptions}>Use saved defaults</button><button type="button" className="text-button" disabled={loading||!!working||!online} onClick={()=>void load()}>Refresh model availability</button></footer>
      </ChatDialog>}
      {presetVisited&&<ChatDialog id="sandbox-presets-dialog" title="Processing presets" eyebrow="SANDBOX" open={presetOpen} onClose={()=>setPresetOpen(false)}><ProcessingPresetPanel key={linkedPreset} mode="sandbox" online={online} settings={processingSettings} models={modelOptions} busy={Boolean(working)||loading} onLoad={settings=>{update(loadProcessing(draft,settings));assignAppearance(settings.appearance);setMappedAppearance(settings.mapped_appearance);setDisplaySeconds(settings.display_seconds);setQueueOptions(copySandbox(settings.queue??{cooldown_seconds:null,max_pending:null}));queueInitialized.current=true;setOverlayNumbers(current=>({...current,display_seconds:String(settings.display_seconds)}));setPresetOpen(false);}}/><footer className="sandbox-dialog-actions"><button type="button" className="button" onClick={()=>setPresetOpen(false)}>Done</button></footer></ChatDialog>}
      <ChatDialog id="sandbox-examples-dialog" title="Examples & vocal sounds" eyebrow="SANDBOX" open={examplesOpen} onClose={()=>setExamplesOpen(false)}><div className="sandbox-example-choices">{sandboxVoiceExample(draft,config)&&<button type="button" className="button" onClick={()=>{update({text:sandboxVoiceExample(draft,config)});setExamplesOpen(false);}}>Use a sample sentence</button>}<button type="button" className="button" onClick={()=>{expressiveReading();setExamplesOpen(false);}}>Expressive Polish donation</button><button type="button" className="button" onClick={()=>{example('typos');setExamplesOpen(false);}}>Typos & emotes</button><button type="button" className="button" onClick={()=>{example('filters');setExamplesOpen(false);}}>Words & symbols</button><button type="button" className="button" onClick={()=>{example('question');setExamplesOpen(false);}}>A tagged question</button><button type="button" className="button" onClick={()=>{example('tts');setExamplesOpen(false);}}>Expressive speech</button></div><NativeSpeechTags text={draft.text} onChange={text=>update({text})} maximum={1000}/><footer className="sandbox-dialog-actions"><button type="button" className="button" onClick={()=>setExamplesOpen(false)}>Done</button></footer></ChatDialog>
      <ChatDialog id="sandbox-overlay-options-dialog" title="Overlay appearance" eyebrow="PRIVATE PREVIEW" open={overlayOptionsOpen} onClose={()=>setOverlayOptionsOpen(false)}><div className="sandbox-modal-fields"><label className="check-label"><input type="checkbox" checked={mappedAppearance} onChange={event=>setMappedAppearance(event.target.checked)}/>Use the appearance selected by voice rules</label><p className="sandbox-field-help">Changing the design stops any current playback. It does not rerun language models or change your OBS source.</p><fieldset disabled={mappedAppearance}><div className="sandbox-form-grid"><OverlayAvatarPicker label="Sandbox overlay avatar" appearance={appearance} onSelect={avatar=>setAppearance({...appearance,...builtInAvatarPatch(appearance,avatar)})}/><label>Visualizer<select aria-label="Sandbox overlay visualizer" value={appearance.visualizer} onChange={event=>setAppearance({...appearance,visualizer:event.target.value})}><option value="avatar">Reactive avatar</option><option value="bars">Voice bars</option><option value="circle">Pulsing circle</option><option value="waveform">Frequency spectrum</option></select></label><label>Typography<select aria-label="Sandbox overlay typography" value={appearance.typography} onChange={event=>setAppearance({...appearance,typography:event.target.value})}><option value="neon">Neon glow</option><option value="comic">Comic bounce</option><option value="kinetic">Kinetic reveal</option><option value="matrix">Glitch matrix</option></select></label><label>Message animation<select aria-label="Sandbox overlay text animation" value={appearance.text_animation??'words'} onChange={event=>setAppearance({...appearance,text_animation:event.target.value as Appearance['text_animation']})}>{overlayTextOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label><label>Accent<input aria-label="Sandbox overlay accent" type="color" value={appearance.accent} onChange={event=>setAppearance({...appearance,accent:event.target.value})}/></label><label>Font size<input aria-label="Sandbox overlay font size" type="number" min={12} max={96} value={overlayNumbers.font_size} onChange={event=>editOverlayNumber('font_size',event.target.value)}/></label><label>Width<input aria-label="Sandbox overlay width" type="number" min={240} max={1920} value={overlayNumbers.width} onChange={event=>editOverlayNumber('width',event.target.value)}/></label><label>Height<input aria-label="Sandbox overlay height" type="number" min={240} max={1080} value={overlayNumbers.height} onChange={event=>editOverlayNumber('height',event.target.value)}/></label><label>Enter animation<select aria-label="Sandbox overlay enter animation" value={appearance.enter_animation??'fade'} onChange={event=>setAppearance({...appearance,enter_animation:event.target.value as Appearance['enter_animation']})}>{overlayEntryOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label><label>Exit animation<select aria-label="Sandbox overlay exit animation" value={appearance.exit_animation??'fade'} onChange={event=>setAppearance({...appearance,exit_animation:event.target.value as Appearance['exit_animation']})}>{overlayExitOptions.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label><label>Motion<select aria-label="Sandbox overlay motion" value={appearance.motion??'system'} onChange={event=>setAppearance({...appearance,motion:event.target.value as 'system'|'reduced'|'full'})}><option value="system">Follow system preference</option><option value="reduced">Reduce motion</option><option value="full">Full motion</option></select></label><label>Alignment<select aria-label="Sandbox overlay alignment" value={appearance.align} onChange={event=>setAppearance({...appearance,align:event.target.value as 'left'|'center'|'right'})}><option value="left">Left</option><option value="center">Center</option><option value="right">Right</option></select></label></div></fieldset><label className="spaced">Preview display duration (seconds)<input aria-label="Sandbox overlay display duration" type="number" min={2} max={120} value={overlayNumbers.display_seconds} onChange={event=>editOverlayNumber('display_seconds',event.target.value)}/></label></div><footer className="sandbox-dialog-actions"><button type="button" className="button primary" onClick={()=>setOverlayOptionsOpen(false)}>Done</button></footer></ChatDialog>
      {quickVoice&&<ChatDialog id="sandbox-inspection-dialog" title="Speech analysis" eyebrow="PRIVATE PREVIEW" open={inspectionOpen} onClose={()=>setInspectionOpen(false)}><section id="sandbox-results" tabIndex={-1} className="panel" aria-label="Sandbox test results"><div className="panel-header"><h2 ref={resultsHeading} tabIndex={-1}><Sparkles size={17}/>Result</h2>{stale&&<span className="tag subtle">OUT OF DATE</span>}</div><div className="panel-content">

            {inspectionOpen&&<>{progress}{settledControls}{feedback}</>}

            {!result&&!working&&<p className="sandbox-empty-copy">Your result appears here after you run this test.</p>}
            {result&&<>

              {stale&&<p className="notice" role="status">This is the previous result. Test again to use your edited message and options.</p>}

              {expired&&!stale&&<p className="notice" role="status">This test expired. Run it again for fresh results.</p>}

              <div className="sandbox-result-summary"><strong>{deterministicBlock?'Blocked by message filters':result.review.decision==='block'?'Would be blocked live':result.review.decision==='hold'?'Would wait for human approval':missingReply?'No reply generated':result.renderable?'Ready for a private speech test':'Analysis complete'}</strong><span>{seconds(result.timings.total_seconds)} · {resultLanguage}</span></div>

              {result.review.reason&&<p className="sandbox-field-help">{result.review.reason}</p>}<p className="sandbox-field-help">Voice: {config?.profiles.find(profile=>profile.id===result.profile_id)?.name??'No voice selected'}{result.reply?.persona_name?` · Persona: ${result.reply.persona_name}${result.reply.persona_temporary?' (not saved)':''}`:''}</p>

              {(result.review.decision==='hold'||result.review.decision==='block')&&!deterministicBlock&&<p className="sandbox-field-help">This review policy would hold or block the message live. You can still audition it privately; no live alert is approved or sent.</p>}

              {draft.kind==='question'&&replyPreset&&<div className="sandbox-reply-persona"><SandboxPersonaAvatar id={replyPreset.avatar.id} label={`${replyPreset.name} fictional avatar`}/><div><strong>{replyPreset.name}</strong><p>Fictional preset</p></div></div>}

              <p className="sandbox-result-spoken">{result.spoken_text||'No speech output.'}</p>
              {replyFeedback}
              <ReplyFactSources key={result.id} facts={replyFacts} channelKnowledge={result.reply?.channel_knowledge} savedChannelAnswer={result.reply?.channel_answer_fallback} showUnrequested={draft.kind==='question'}/>
              <details className="sandbox-result-details"><summary>Analysis & delivery details</summary>              <div className="sandbox-text-overview"><div data-advanced><span>Received</span><p>{result.original_text}</p></div>{result.reply&&<div data-advanced><span>Reply before filters</span><p>{result.reply.text}</p></div>}<div><span>On-screen message</span><p>{displayText||'No on-screen words remain.'}</p></div><div><span>Words sent to speech</span><p>{result.spoken_text||'No speech output.'}</p></div></div>

              {result.analysis?.warnings.map((warning,index)=><p className="sandbox-warning" key={index}>{warning}</p>)}

              <ul data-simple className="sandbox-simple-checks" aria-label="Test checks">{result.stages.filter(stage=>['changed','blocked','held','unavailable','error'].includes(stage.status)).map(stage=><li key={stage.id}><strong>{stage.label}: {labels[stage.status]}</strong>{stage.reason&&<p>{stage.reason}</p>}</li>)}</ul><ol data-advanced className="sandbox-stages" aria-label="Test pipeline stages">{result.stages.map(stage=><StageReceipt key={stage.id} stage={stage} models={modelOptions}/>)}</ol>

              {result.delivery_plan&&<SandboxDeliveryDetails plan={result.delivery_plan}/>}

<button type="button" className="text-button spaced" onClick={downloadReport}>Download test report</button></details>
              <div className="sandbox-speech-action"><button type="button" className="button primary" disabled={!canRun||!fresh||!result.renderable} onClick={()=>void perform('render',undefined,'inspection')}>{working==='render'?<LoaderCircle size={16} className="spin"/>:<Volume2 size={16}/>}Generate speech</button>{currentAudio&&<span role="status">Private audio ready · {currentAudio.duration.toFixed(1)} s{currentAudio.delivery_plan?.checkpoint_id===FISH_DRAMA3_CHECKPOINT?' · Fish Audio Drama 3':currentAudio.delivery_plan?.generation?` · ${currentAudio.delivery_plan.generation.num_step} steps`:''}</span>}</div>

{speechReadiness}





            </>}

          </div></section><footer className="sandbox-dialog-actions"><button type="button" className="button" data-guide-navigation="overlay-preview" onClick={()=>{setInspectionOpen(false);navigateTab('overlay');}}>Preview overlay</button><button type="button" className="button primary" onClick={()=>setInspectionOpen(false)}>Done</button></footer></ChatDialog>}

    </>}
    {settingsVoice&&<VoiceGenerationSettingsModal voiceId={settingsVoice} online={online} onClose={()=>setSettingsVoice('')} onSaved={settings=>{if(draft)update({speech:{...draft.speech,generation:settings.generation,speed:settings.speed,quality:'profile'}});setNotice('Voice settings saved and applied to this test. Generate a new preview to hear them.');void load();}}/>}
  </div>;
}
