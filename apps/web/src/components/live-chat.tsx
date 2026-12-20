'use client';
import {useInterfaceMode} from './interface-mode';
import { useCallback,useEffect,useLayoutEffect,useRef,useState,type FormEvent } from 'react';
import Link from '@/components/app-link';
import { ArrowDownToLine,ArrowLeft,ArrowRight,Check,ExternalLink,LoaderCircle,MessageSquare,RefreshCw,Save,Settings2,Sparkles } from 'lucide-react';
import { API,api,type Job } from '@/lib/api';
import {pollWhileVisible} from '@/lib/visible-polling';
import {isGeneralChatModel,chatFastPriority,chatModelSupports,chatPersonaPriority,chatRequestedModel,normalizeChatSettings,personaDonationLabels,validCustomReplyLanguage,validPersonaDonationSettings,type ChatLanguage,type ChatModel,type ChatModelSelection,type ChatReply,type ChatRuntime,type ChatSettings,type Persona,type PersonaDonationSettings,type PersonaQuestion} from '@/lib/live-chat';
import { useHeart } from './workspace';
import {CustomChatModelImport} from './custom-chat-model-import';
import {ChatDialog} from './chat-dialog';
import {PersonaDonationModeFields} from './persona-donation-mode';
import {StreamIntelligence,ViewerMemoryTestPicker} from './stream-intelligence';
import {ChatActions} from './chat-actions';
import {LiveChatbot} from './live-chatbot';
import {PersonaQuestionnaireTools} from './persona-questionnaire-tools';
import {PersonaSpeakingGuide} from './persona-speaking-guide';
import {PersonaCharacterControls,defaultPersonaCharacterControls,normalizePersonaCharacterControls,type PersonaCharacterSettings} from './persona-character-controls';
import {moveDraftAssistance,questionnaireDraft,questionnaireFingerprint,questionnaireRequestId,speakingGuideKey,type PersonaDraft,type SpeakingGuideChoice} from '@/lib/persona-questionnaire';
import {DeliveryPlanSummary} from './delivery-plan-summary';
import {PersonaReplyAudition,type PersonaTake} from './persona-reply-audition';
import {ReplyFactSources,newsLookupDisclosure,newsReplyLabel,personaReplyLabel} from './reply-fact-sources';
import type {ChatActionsState} from '@/lib/chat-actions';
import './live-panels.css';

const running=(job:Job)=>['queued','running'].includes(job.status);
const reason=(error:unknown)=>error instanceof Error?error.message:'Local AI could not finish this request.';
const source=(value:string)=>{try{const url=new URL(value);return ['http:','https:'].includes(url.protocol)?url.href:null;}catch{return null;}};
const draftKey=`mymio:live:chat-draft:v1:${API}`;
const createReceiptKey=`mymio:persona-create:v1:${API}`;
const record=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
const sameCharacter=(left:PersonaCharacterSettings,right:PersonaCharacterSettings)=>left.fidelity===right.fidelity&&left.attitude===right.attitude&&left.energy===right.energy;
const restoredCharacter=(value:unknown)=>normalizePersonaCharacterControls(record(value)?{
  fidelity:typeof value.fidelity==='number'?value.fidelity:undefined,
  attitude:typeof value.attitude==='number'?value.attitude:undefined,
  energy:typeof value.energy==='number'?value.energy:undefined,
}:undefined);
const statusOf=(error:unknown)=>record(error)?error.status:undefined;
const modelId=(value:unknown)=>value===null||typeof value==='string'&&value.length<=150;
const validSettings=(value:unknown):value is ChatSettings=>record(value)&&validPersonaDonationSettings(value)&&typeof value.enabled==='boolean'&&typeof value.model_id==='string'&&value.model_id.length<=150&&modelId(value.persona_id)&&typeof value.language==='string'&&value.language.length<=20&&(value.custom_reply_language==null||typeof value.custom_reply_language==='string'&&value.custom_reply_language.length<=64)&&Number.isFinite(value.temperature)&&Number.isFinite(value.max_tokens)&&(value.model_selection===undefined||['recommended','per_language','manual'].includes(String(value.model_selection)))&&(value.reply_mode===undefined||['fast','quality'].includes(String(value.reply_mode)))&&(value.content_mode===undefined||['standard','open'].includes(String(value.content_mode)))&&(value.current_facts===undefined||typeof value.current_facts==='boolean')&&(value.fallback_model_id===undefined||modelId(value.fallback_model_id))&&(value.model_by_language===undefined||record(value.model_by_language)&&Object.keys(value.model_by_language).length<=20&&Object.entries(value.model_by_language).every(([key,id])=>key.length<=20&&modelId(id)));
const seconds=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?`${value.toFixed(1)} s`:null;
function replyRouteKey(settings:ChatSettings|null){
  if(!settings)return '';
  return JSON.stringify([settings.language,settings.custom_reply_language,settings.model_selection,
    settings.model_id,settings.model_by_language?.[settings.language],settings.fallback_model_id,settings.reply_mode]);
}
const leadingActionTag=(message:string,tag:string)=>new RegExp(`^\\s*${tag.normalize('NFC').replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}${tag.startsWith('[')?'':'(?=$|[\\s:])'}`,'iu').test(message.normalize('NFC'));
function replyTiming(reply:ChatReply){
  const generation=reply.reply_origin==='news'?null:seconds(reply.timings?.inference_seconds??reply.timings?.generation_seconds),review=reply.moderation.decision==='unreviewed'?null:seconds(reply.timings?.review_seconds);
  const delivery=reply.delivery_plan?.source==='llm'?seconds(reply.timings?.expression_seconds):null;
  return [generation?`Reply generated in ${generation}`:null,review?`Review took ${review}`:null,delivery?`Delivery planned in ${delivery}`:null].filter(Boolean).join(' · ');
}
function reviewLabel(reply:ChatReply){return reply.moderation.decision==='unreviewed'?'Private reply unreviewed':reply.moderation.decision==='hold'?'Held for human review':reply.moderation.decision==='block'?'Blocked before broadcast':reply.moderation.available?'Moderation check passed':'Review unavailable';}
export function LiveChat(){
  const {health,profiles,notify}=useHeart(),online=Boolean(health);
  const {advanced,setMode}=useInterfaceMode();
  const [repairSetup,setRepairSetup]=useState(false);
  useEffect(()=>{setRepairSetup(new URL(window.location.href).searchParams.get('setup')==='repair');},[]);
  const [questions,setQuestions]=useState<PersonaQuestion[]>([]),[languages,setLanguages]=useState<ChatLanguage[]>([]),[personas,setPersonas]=useState<Persona[]>([]),[models,setModels]=useState<ChatModel[]>([]),[runtime,setRuntime]=useState<ChatRuntime|null>(null),[saved,setSaved]=useState<ChatSettings|null>(null),[draft,setDraft]=useState<ChatSettings|null>(null),[jobs,setJobs]=useState<Job[]>([]);
  const [runtimeRoute,setRuntimeRoute]=useState('');
  const [loading,setLoading]=useState(false),[busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [draftHydrated,setDraftHydrated]=useState(false),[draftNotice,setDraftNotice]=useState('');
  const [editorId,setEditorId]=useState(''),[name,setName]=useState(''),[personaLanguage,setPersonaLanguage]=useState('en'),[defaultAnswerLanguage,setDefaultAnswerLanguage]=useState('en'),[answers,setAnswers]=useState<Record<string,string>>({}),[answerLanguages,setAnswerLanguages]=useState<Record<string,string>>({}),[step,setStep]=useState(0);
  const [character,setCharacter]=useState<PersonaCharacterSettings>(defaultPersonaCharacterControls);
  const [guideChoice,setGuideChoice]=useState<SpeakingGuideChoice|null>(null);
  const [characterSupported,setCharacterSupported]=useState(false),[characterEdited,setCharacterEdited]=useState(false);
  const [input,setInput]=useState(''),[speak,setSpeak]=useState(false),[voice,setVoice]=useState(''),[thread,setThread]=useState<Array<{message:string;reply:ChatReply;privateTest:boolean;takes?:Record<string,PersonaTake>}>>([]);
  const [actionsVisited,setActionsVisited]=useState(false);
  const [testViewer,setTestViewer]=useState('');
  const [testCurrentFacts,setTestCurrentFacts]=useState<boolean>();
  const [dialog,setDialog]=useState<'model'|'persona'|'test'|'actions'|'donations'|null>(null),[actionId,setActionId]=useState(''),[actionsState,setActionsState]=useState<ChatActionsState|null>(null);
  const [donationDraft,setDonationDraft]=useState<PersonaDonationSettings>({});
  const [setupFromTest,setSetupFromTest]=useState(false);
  const mounted=useRef(false),request=useRef<AbortController|null>(null),operation=useRef<AbortController|null>(null),version=useRef(0),draftDirty=useRef(false),busyRef=useRef(false);
  const [switchTarget,setSwitchTarget]=useState<string|null>(null);
  const [confirmRemove,setConfirmRemove]=useState(false);
  const createAttempt=useRef<{fingerprint:string;requestId:string}|null>(null);
  const [editorVersion,setEditorVersion]=useState(''),[conflicted,setConflicted]=useState(false);
  const questionStart=useRef<HTMLDivElement>(null);
  const focusNextQuestions=useRef(false);
  useLayoutEffect(()=>{
    if(!focusNextQuestions.current)return;
    focusNextQuestions.current=false;
    const target=questionStart.current;
    target?.querySelector('textarea')?.focus({preventScroll:true});
    target?.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
  },[step]);
  const personaNameInput=useRef<HTMLInputElement>(null);
  const modelDownloadButton=useRef<HTMLButtonElement>(null),modelSaveButton=useRef<HTMLButtonElement>(null);
  const load=useCallback(async(quiet=false)=>{
    if(request.current||busyRef.current)return;const controller=new AbortController(),token=++version.current;request.current=controller;
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},12000);if(!quiet)setLoading(true);
    try{const [setup,people,options,status,settings,tasks,actionOptions]=await Promise.all([api<{languages:ChatLanguage[];questions:PersonaQuestion[];character_controls?:PersonaCharacterSettings}>('/api/chat/questions',{signal:controller.signal}),api<Persona[]>('/api/chat/personas',{signal:controller.signal}),api<ChatModel[]>('/api/chat/models',{signal:controller.signal}),api<ChatRuntime>('/api/chat/status',{signal:controller.signal}),api<ChatSettings>('/api/chat/settings',{signal:controller.signal}),api<Job[]>('/api/jobs',{signal:controller.signal}),api<ChatActionsState>('/api/chat/actions',{signal:controller.signal}).catch(()=>null)]);if(!mounted.current||token!==version.current||controller.signal.aborted)return;const normalized=normalizeChatSettings(settings);setQuestions(setup.questions);setCharacterSupported(Boolean(setup.character_controls));if(actionOptions)setActionsState(actionOptions);setLanguages(setup.languages);setPersonas(people);setModels(options.filter(isGeneralChatModel));setRuntime(status);setRuntimeRoute(replyRouteKey(normalized));setSaved(normalized);setDraft(current=>draftDirty.current&&current?{...normalized,...current,model_by_language:{...normalized.model_by_language,...current.model_by_language}}:normalized);setJobs(tasks.filter(job=>job.kind.startsWith('chat:')));if(!quiet)setError('');}
    catch(failure){if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired))setError(expired?'Loading local AI settings timed out. Retry when Heart is available.':reason(failure));}
    finally{clearTimeout(timer);controller.abort();if(token===version.current){request.current=null;if(mounted.current)setLoading(false);}}
  },[]);
  useEffect(()=>{
    mounted.current=true;
    try{
      const raw=sessionStorage.getItem(draftKey);
      if(raw){
        if(raw.length>64000)throw new Error('Oversized draft');
        const value:unknown=JSON.parse(raw);
        if(!record(value)||![1,2,3].includes(Number(value.version))||typeof value.name!=='string'||value.name.length>80||typeof value.personaLanguage!=='string'||typeof value.editorId!=='string'||!record(value.answers)||Object.keys(value.answers).length>30||!Object.values(value.answers).every(answer=>typeof answer==='string'&&answer.length<=400)||typeof value.input!=='string'||value.input.length>2000||!Number.isInteger(value.step)||Number(value.step)<0||Number(value.step)>4)throw new Error('Unreadable draft');
        setName(value.name);
        setPersonaLanguage(value.personaLanguage);
        setEditorId(value.editorId);
        setEditorVersion(typeof value.editorVersion==='string'&&value.editorVersion.length<=64?value.editorVersion:'');
        setAnswers(value.answers as Record<string,string>);
        setDefaultAnswerLanguage(typeof value.defaultAnswerLanguage==='string'&&['en','pl','sv','fr','it','es','de'].includes(value.defaultAnswerLanguage)?value.defaultAnswerLanguage:value.personaLanguage);
        const restoredLanguages=record(value.answerLanguages)?value.answerLanguages:{};
        setAnswerLanguages(Object.fromEntries(Object.keys(value.answers).map(id=>[id,typeof restoredLanguages[id]==='string'&&['en','pl','sv','fr','it','es','de'].includes(String(restoredLanguages[id]))?String(restoredLanguages[id]):String(value.personaLanguage)])));
        setCharacter(restoredCharacter(value.character));
        setCharacterEdited(value.characterEdited===true);
        if(record(value.guideChoice)&&typeof value.guideChoice.fingerprint==='string'&&
          (value.guideChoice.jobId===null||typeof value.guideChoice.jobId==='string'&&/^[\w-]{1,80}$/.test(value.guideChoice.jobId))){
          setGuideChoice({fingerprint:value.guideChoice.fingerprint,jobId:value.guideChoice.jobId});
        }
        setInput(value.input);
        setStep(Number(value.step));
        if(typeof value.actionId==='string'&&value.actionId.length<=80)setActionId(value.actionId);
        if(typeof value.voice==='string'&&value.voice.length<=150)setVoice(value.voice);
        if(validSettings(value.settings)){draftDirty.current=true;setDraft(normalizeChatSettings(value.settings));}
        setDraftNotice('Your unfinished AI persona and message were restored in this browser tab.');
      }
    }catch{
      try{sessionStorage.removeItem(draftKey);}catch{}
      setDraftNotice('The unfinished AI draft could not be restored. Saved personas remain in Heart.');
    }
    setDraftHydrated(true);
    return()=>{mounted.current=false;version.current++;request.current?.abort();operation.current?.abort();request.current=null;operation.current=null;};
  },[]);
  useEffect(()=>{if(online)void load();},[online,load]);
  const activeJobs=jobs.filter(running).map(job=>job.id).join('|');
  useEffect(()=>{if(!online)return;const refresh=()=>{if(document.visibilityState==='visible')void load(true);};window.addEventListener('focus',refresh);const stop=pollWhileVisible(refresh,activeJobs?2000:15000,{immediate:false});return()=>{window.removeEventListener('focus',refresh);stop();};},[online,activeJobs,load]);
  const update=(patch:Partial<ChatSettings>)=>{setDraft(current=>{if(!current)return current;const next={...current,...patch};draftDirty.current=!saved||JSON.stringify(next)!==JSON.stringify(saved);return next;});};
  async function mutate<T>(path:string,kind:string,body?:unknown,method='POST',onConflict?:()=>void):Promise<T|null>{
    if(!online||busyRef.current)return null;busyRef.current=true;request.current?.abort();request.current=null;const token=++version.current,controller=new AbortController();operation.current=controller;setBusy(kind);setError('');setNotice('');let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},kind==='reply'?180000:30000);
    try{const value=await api<T>(path,{method,signal:controller.signal,...(body!==undefined?{body:JSON.stringify(body)}:{})});if(!mounted.current||token!==version.current||controller.signal.aborted)return null;return value;}
    catch(failure){if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired)){setError(expired?'Heart did not finish this request in time. Your text and answers are kept.':reason(failure));if(statusOf(failure)===409||statusOf(failure)===404)onConflict?.();}return null;}
    finally{clearTimeout(timer);if(token===version.current){operation.current=null;busyRef.current=false;if(mounted.current){setBusy('');setLoading(false);}}}
  }
  async function startJob(path:string){const job=await mutate<Job>(path,path);if(job){setJobs(current=>[...current.filter(item=>item.id!==job.id),job]);setNotice('The local installation task has started. Its progress below comes from Heart.');}}
  async function saveSettings(event:FormEvent){
    event.preventDefault();if(!draft||draftIssue)return;
    const {current_facts,...settings}=draft;
    const payload=runtime?.current_facts_available?{...settings,current_facts:current_facts??false}:settings;
    const value=await mutate<ChatSettings>('/api/chat/settings','settings',payload,'PUT');
    if(value){const normalized=normalizeChatSettings(value);setSaved(normalized);setDraft(normalized);draftDirty.current=false;setNotice('AI reply settings saved.');notify('AI reply settings saved.');closeSetup('model');if(replyRouteKey(normalized)!==runtimeRoute)void load(true);}
  }
  function acknowledgeSettings(value:ChatSettings,patch:Partial<ChatSettings>){const normalized=normalizeChatSettings(value);setSaved(normalized);setDraft(current=>{const edits=draftDirty.current&&current&&saved?Object.fromEntries(Object.entries(current).filter(([key,value])=>JSON.stringify(value)!==JSON.stringify(saved[key as keyof ChatSettings]))):{};const next={...normalized,...edits,...patch};draftDirty.current=JSON.stringify(next)!==JSON.stringify(normalized);return next;});if(replyRouteKey(normalized)!==runtimeRoute)void load(true);}
  async function toggleCompanion(){if(!saved)return;const enabled=!saved.enabled;const value=await mutate<ChatSettings>('/api/chat/settings','toggle',{...saved,enabled},'PUT');if(value){acknowledgeSettings(value,{enabled:value.enabled});setNotice(value.enabled?'AI companion turned on.':'AI companion turned off.');}}
  function openDonationSetup(){
    if(!saved)return;
    setError('');
    setDonationDraft({donation_mode:saved.donation_mode??null,donation_fallback:saved.donation_fallback??'read'});
    setDialog('donations');
  }
  const donationChanged=Boolean(donationDraft.donation_mode&&(
    donationDraft.donation_mode!==saved?.donation_mode||donationDraft.donation_fallback!==(saved?.donation_fallback??'read')));
  async function saveDonationMode(event:FormEvent){
    event.preventDefault();
    if(!donationChanged||busyRef.current)return;
    const value=await mutate<ChatSettings>('/api/chat/settings/donation-mode','donation-mode',donationDraft,'PUT');
    if(!value)return;
    acknowledgeSettings(value,{donation_mode:value.donation_mode,donation_fallback:value.donation_fallback});
    setNotice('Donation mode saved.');
    setDialog(null);
  }
  const pageQuestions=questions.slice(step*4,step*4+4),answered=questions.filter(question=>answers[question.id]?.trim()).length;
  const canNext=pageQuestions.length>0;
  const answerChars=Object.values(answers).reduce((total,text)=>total+text.length,0),settingsChanged=Boolean(saved&&draft&&JSON.stringify(saved)!==JSON.stringify(draft));
  const unansweredOnStep=pageQuestions.filter(question=>!answers[question.id]?.trim()).length;
  const personaSaveIssues=[...(questions.length!==20?['Wait for the twenty persona questions to load.']:!answered?['Add an answer to describe this personality.']:[]),...(!name.trim()?['Add a persona name before saving.']:[]),...(answerChars>6000?[`Shorten your combined answers by ${answerChars-6000} characters to fit the 6,000-character limit.`]:[])];
  function focusPersonaName(){personaNameInput.current?.scrollIntoView({block:'center'});personaNameInput.current?.focus({preventScroll:true});}
  useEffect(()=>{if(!draftHydrated)return;try{sessionStorage.setItem(draftKey,JSON.stringify({version:3,name,personaLanguage,defaultAnswerLanguage,editorId,editorVersion,answers,answerLanguages,character,characterEdited,guideChoice,step,input,voice,actionId,settings:draftDirty.current?draft:null}));}catch{setDraftNotice('Browser draft storage is unavailable. Keep this page open until your persona is saved.');}},[draftHydrated,name,personaLanguage,defaultAnswerLanguage,editorId,editorVersion,answers,answerLanguages,character,characterEdited,guideChoice,step,input,voice,actionId,draft,settingsChanged]);
  async function savePersona(event:FormEvent){
    event.preventDefault();
    if(personaSaveIssues.length||busyRef.current)return;
    const wasNew=!editorId;
    const attach=runtime?.persona_speaking_guide_available&&guideChoice?.fingerprint===guideFingerprint?guideChoice:null;
    const payload={...currentQuestionnaire,name:name.trim(),...(attach?{speaking_guide_job_id:attach.jobId}:{})};
    let path='/api/chat/personas';
    if(editorId)path+=`/${encodeURIComponent(editorId)}`+(editorVersion?`?expected_updated_at=${encodeURIComponent(editorVersion)}`:'');
    else{
      const authored=questionnaireFingerprint(payload);
      const questionnaire=attach?.jobId?JSON.stringify([authored,attach.jobId]):authored;
      const fingerprint=payload.character_controls&&!sameCharacter(payload.character_controls,defaultPersonaCharacterControls)
        ?JSON.stringify([questionnaire,payload.character_controls]):questionnaire;
      let attempt=createAttempt.current;
      if(!attempt){try{attempt=JSON.parse(sessionStorage.getItem(createReceiptKey)??'null');}catch{/* Browser storage is optional. */}}
      if(attempt?.fingerprint!==fingerprint||!/^[a-f0-9]{32}$/.test(attempt.requestId)){
        attempt={fingerprint,requestId:questionnaireRequestId()};
      }
      createAttempt.current=attempt;
      try{sessionStorage.setItem(createReceiptKey,JSON.stringify(attempt));}catch{/* Retries in this tab still reuse the request. */}
      path+=`?request_id=${attempt.requestId}`;
    }
    const value=await mutate<Persona>(path,'persona',payload,editorId?'PATCH':'POST',editorId?()=>setConflicted(true):undefined);
    if(!value)return;
    createAttempt.current=null;
    try{sessionStorage.removeItem(createReceiptKey);}catch{/* The server confirmed this save. */}
    setPersonas(current=>[...current.filter(item=>item.id!==value.id),value]);
    if(!editorId)moveDraftAssistance(value.id);
    try{
      const key=speakingGuideKey(editorId);
      if(attach)sessionStorage.removeItem(key);
      else if(!editorId){
        const raw=sessionStorage.getItem(key);
        if(raw&&JSON.parse(raw)?.fingerprint===guideFingerprint)sessionStorage.setItem(speakingGuideKey(value.id),raw);
        sessionStorage.removeItem(key);
      }
    }catch{/* The saved persona is authoritative. */}
    setGuideChoice(null);
    setEditorId(value.id);setEditorVersion(value.updated_at);setCharacter(restoredCharacter(value.character_controls));setCharacterEdited(false);setConflicted(false);
    if(wasNew&&!saved?.persona_id){
      const selected=await activatePersona(value.id,true);
      if(!selected){setNotice('Your persona was saved. Use this persona for Live when you are ready.');return;}
      finishPersonaEdit(selected.persona_id===value.id?'AI persona saved and selected.':'AI persona saved.');
    }else finishPersonaEdit('AI persona saved.');
  }
  async function activatePersona(id:string,onlyIfUnset=false){
    const endpoint='/api/chat/settings/persona'+(onlyIfUnset?'?only_if_unset=true':'');
    const selected=await mutate<ChatSettings>(endpoint,'persona-select',{persona_id:id},'PUT');
    if(selected)acknowledgeSettings(selected,{persona_id:selected.persona_id,language:selected.language});
    return selected;
  }
  function finishPersonaEdit(message:string){setNotice(message);notify(message);closeSetup('persona');}
  async function removePersona(){
    if(!editedPersona||!confirmRemove||busyRef.current)return;
    const wasLive=saved?.persona_id===editedPersona.id;
    const query=new URLSearchParams({expected_updated_at:editorVersion});
    const removed=await mutate<{id:string;deleted:boolean;settings?:ChatSettings}>(
      `/api/chat/personas/${encodeURIComponent(editedPersona.id)}?${query}`,'persona-remove',undefined,'DELETE');
    if(!removed?.deleted)return;
    if(removed.settings)acknowledgeSettings(removed.settings,{
      ...(wasLive?{enabled:removed.settings.enabled}:{}),
      ...(wasLive||draft?.persona_id===removed.id?{persona_id:removed.settings.persona_id}:{})});
    else void load(true);
    setPersonas(current=>current.filter(item=>item.id!==removed.id));
    editPersona('');
    finishPersonaEdit(wasLive?'Persona removed. The Live companion is off.':'Persona removed.');
  }
  function moveStep(value:number){focusNextQuestions.current=true;setStep(Math.max(0,Math.min(4,value)));}
  function editPersona(id:string){setGuideChoice(null);setSwitchTarget(null);setConfirmRemove(false);const person=personas.find(item=>item.id===id),language=person?.language??saved?.language??'en';setEditorId(id);setEditorVersion(person?.updated_at??'');setConflicted(false);setStep(0);setName(person?.name??'');setPersonaLanguage(language);setDefaultAnswerLanguage(language);setAnswers(person?{...person.answers}:{});setAnswerLanguages(person?Object.fromEntries(Object.keys(person.answers).map(question=>[question,person.answer_languages?.[question]??language])):{});setCharacter(restoredCharacter(person?.character_controls));setCharacterEdited(false);}
  function applyQuestionnaire(value:PersonaDraft,source:'import'|'improve'){if(source==='import'){setGuideChoice(null);setEditorId('');setEditorVersion('');setConflicted(false);setCharacter(restoredCharacter(value.character_controls));setCharacterEdited(Boolean(value.character_controls));}setName(value.name);setPersonaLanguage(value.language);setAnswers({...value.answers});setAnswerLanguages({...value.answer_languages});setDefaultAnswerLanguage(Object.values(value.answer_languages)[0]??value.language);setStep(0);}
  async function send(event:FormEvent){
    event.preventDefault();
    if(!canReply||!saved||!input.trim())return;
    const submitted=input,privateTest=!speak;
    const reply=await mutate<ChatReply>('/api/chat/reply','reply',{
      message:submitted,persona_id:saved.persona_id,language:saved.language,speak,private_test:privateTest,profile_id:voice||null,
      ...(privateTest&&testViewer?{viewer_memory_id:testViewer}:{}),
      ...(privateTest&&canOverrideCurrentFacts&&testCurrentFacts!==undefined?{current_facts:testCurrentFacts}:{}),
      ...(actionId?{action_id:actionId}:{}),
    });
    if(!reply)return;
    setThread(current=>[...current.slice(-19),{message:submitted,reply,privateTest}]);
    setInput('');setSpeak(false);
    if(speak)setNotice(reply.queue_item?`AI reply sent to the shared queue: ${reply.queue_item.status}.`:'The AI reply was generated but was not queued. Check its moderation result.');
    else setNotice('Private reply generated. Nothing was sent to your stream; the companion switch is unchanged.');
  }
  const otherLanguage=draft?.custom_reply_language!=null;
  const draftLanguage=otherLanguage?(draft?.custom_reply_language?.trim()||'your chosen language'):
    languages.find(language=>language.id===draft?.language)?.name??draft?.language??'this language';
  const savedLanguage=saved?.custom_reply_language||languages.find(language=>language.id===saved?.language)?.name||saved?.language;
  const routePending=!!saved&&runtimeRoute!==replyRouteKey(saved);
  const routing=!routePending&&saved?.model_selection==='recommended'&&runtime?.model_selection==='recommended'&&runtime.model_resolution?.language===saved.language?runtime.model_resolution:undefined;
  const draftRouting=(!settingsChanged&&draft?.model_selection==='recommended')?routing:undefined;
  const requestedDraftId=draftRouting?.requested_model_id??(draft?chatRequestedModel(draft,models,languages):null);
  const draftModel=models.find(model=>model.id===requestedDraftId),draftFallback=models.find(model=>model.id===draft?.fallback_model_id);
  const fuller=draft?.reply_mode!=='fast';
  const preference=(model:ChatModel)=>otherLanguage?0:chatPersonaPriority(model,draft?.language??'');
  const fastPreference=(model:ChatModel)=>otherLanguage?0:chatFastPriority(model,draft?.language??'');
  const compatibleModels=models.filter(model=>draft&&(otherLanguage||chatModelSupports(model,draft.language,languages))).sort((a,b)=>{
    if(fuller&&(preference(a)||preference(b)))return preference(b)-preference(a);
    return fastPreference(b)-fastPreference(a)||(!otherLanguage?Number(b.language_focus==='specialist')-Number(a.language_focus==='specialist'):0)||a.size_bytes-b.size_bytes;
  });
  const offersRecommended=models.some(model=>model.persona_preferred||model.persona_preferred_for?.length)||saved?.model_selection==='recommended';
  const preferredModel=compatibleModels.find(model=>preference(model)===2)??compatibleModels.find(model=>model.persona_preferred);
  const fallbackOptions=compatibleModels.filter(model=>model.status==='ready');
  const selectedDownload=jobs.find(task=>task.kind===`chat:model:${requestedDraftId}`&&running(task));
  const taggedAction=actionsState?.enabled?actionsState.actions.find(action=>action.enabled&&action.tags.some(tag=>leadingActionTag(input,tag))):undefined;
  const actionHint=!actionsState?.enabled?'Tag actions are off. Enable them in Tag actions to use action-specific replies.':actionId?`Using ${actionsState.actions.find(action=>action.id===actionId)?.name??'your selected action'} instructions.`:taggedAction?`Matched ${taggedAction.name}; its leading marker is removed before the model replies.`:'Begin your message with [q] for a question or [f] for flirt, or choose an action here. Tags later in a message do not trigger actions.';
  useEffect(()=>{if(actionsState&&actionId&&(!actionsState.enabled||!actionsState.actions.some(action=>action.enabled&&action.id===actionId)))setActionId('');},[actionsState,actionId]);
  const tokenLimit=runtime?.reply_token_limit??256;
  const invalidBudget=Boolean(draft&&(!Number.isInteger(draft.max_tokens)||draft.max_tokens<32||draft.max_tokens>tokenLimit));
  const draftIssue=otherLanguage&&!validCustomReplyLanguage(draft!.custom_reply_language??'')?'Enter a language name using letters, spaces, hyphens or apostrophes.':
    otherLanguage&&!draftModel?'Choose a model for this language before saving.':
    !otherLanguage&&requestedDraftId&&!chatModelSupports(draftModel,draft!.language,languages)?`Choose a model that supports ${draftLanguage}. Your previous choice is retained until you select a replacement.`:
    !otherLanguage&&draft?.fallback_model_id&&!chatModelSupports(draftFallback,draft.language,languages)?`The saved fallback does not support ${draftLanguage}. Choose a compatible fallback or turn fallback off.`:
    invalidBudget?`Set the reply limit between 32 and ${tokenLimit} tokens.`:null;
  function chooseReplyStyle(reply_mode:'fast'|'quality'){
    if(!draft)return;
    const longerDefault=reply_mode==='quality'&&draft.reply_mode==='fast'&&runtime?.reply_token_limit!==undefined;
    update({reply_mode,...(longerDefault?{max_tokens:Math.min(tokenLimit,Math.max(256,draft.max_tokens))}:{})});
  }
  const replyPreferences=draft&&<div className="live-reply-preferences">
    <label>Reply style<select aria-label="Reply style" disabled={!online||!!busy} value={draft.reply_mode}
      onChange={event=>chooseReplyStyle(event.target.value==='fast'?'fast':'quality')}>
      <option value="fast">Fast concise</option><option value="quality">Fuller answers</option>
    </select><small>{draft.reply_mode==='fast'?'Short replies usually take less time to generate and read aloud.':'More room for reasoning and examples. Longer replies can take longer to generate and read aloud.'}</small></label>
    {advanced&&draft.reply_mode==='quality'&&<label>Reply token limit<input type="number" min={32} max={tokenLimit} step={1}
      aria-label="Reply token limit" disabled={!online||!!busy} value={draft.max_tokens||''} onChange={event=>update({max_tokens:event.currentTarget.valueAsNumber||0})}/>
      <small>A higher limit gives the model more room and can take longer on CPU.</small></label>}
    {runtime?.current_facts_available&&<div className="live-reply-facts-control">
      <label className="check-label"><input type="checkbox" checked={draft.current_facts??false} disabled={!online||!!busy}
        aria-describedby="live-current-facts-description" onChange={event=>update({current_facts:event.currentTarget.checked})}/>Check current facts online</label>
      <small id="live-current-facts-description">{newsLookupDisclosure(runtime)}</small>
    </div>}
  </div>;
  function chooseModel(id:string){
    if(!draft)return;
    if(draft.model_selection==='manual'){
      update({model_id:id});
    }else if(draft.model_selection!=='recommended'||id!==requestedDraftId){
      update({model_selection:'per_language',model_by_language:{...draft.model_by_language,[draft.language]:id}});
    }
    requestAnimationFrame(()=>{
      const model=models.find(item=>item.id===id);
      const next=model?.status!=='ready'&&model?.downloadable!==false?modelDownloadButton.current:modelSaveButton.current;
      if(!next)return;
      const element=next.closest<HTMLDialogElement>('dialog');
      if(element){
        const heading=element.querySelector<HTMLElement>('.live-chat-dialog-heading');
        const reveal=next===modelDownloadButton.current?next.closest<HTMLElement>('.live-chat-selected-download')??next:next;
        const offset=reveal.getBoundingClientRect().top-element.getBoundingClientRect().top+element.scrollTop;
        element.scrollTo({top:Math.max(0,offset-(heading?.getBoundingClientRect().height??0)-24),behavior:'instant'});
      }
      next.focus({preventScroll:true});
    });
  }
  const requestedId=routing?.requested_model_id??(saved?chatRequestedModel(saved,models,languages):null);
  const requested=models.find(model=>model.id===requestedId),fallback=models.find(model=>model.id===saved?.fallback_model_id),persona=personas.find(person=>person.id===saved?.persona_id);
  const editedPersona=personas.find(person=>person.id===editorId);
  useEffect(()=>{
    if(!editedPersona||characterEdited)return;
    const latest=restoredCharacter(editedPersona.character_controls);
    setCharacter(previous=>sameCharacter(previous,latest)?previous:latest);
  },[editedPersona,characterEdited]);
  const currentQuestionnaire:PersonaDraft={...questionnaireDraft(name,personaLanguage,answers,answerLanguages,questions,defaultAnswerLanguage),
    ...(characterSupported?{character_controls:character}:{})};
  const guideFingerprint=questionnaireFingerprint({...currentQuestionnaire,name:name.trim()});
  const guideMatchesSaved=Boolean(editedPersona&&guideFingerprint===questionnaireFingerprint(
    questionnaireDraft(editedPersona.name,editedPersona.language,editedPersona.answers,editedPersona.answer_languages??{},questions)));
  const characterDraftChanged=characterSupported&&characterEdited&&!sameCharacter(character,restoredCharacter(editedPersona?.character_controls));
  const personaDraftChanged=Boolean(guideChoice&&guideChoice.fingerprint===guideFingerprint)||characterDraftChanged||(editedPersona
    ?questionnaireFingerprint(currentQuestionnaire)!==questionnaireFingerprint(questionnaireDraft(editedPersona.name,editedPersona.language,editedPersona.answers,editedPersona.answer_languages??{},questions))
    :Boolean(name.trim()||Object.values(answers).some(answer=>answer.trim())));
  function requestPersonaSwitch(id:string){
    if(id===editorId)return;
    if(personaDraftChanged)setSwitchTarget(id);
    else editPersona(id);
  }
  const primaryReady=Boolean(saved&&(saved.custom_reply_language||chatModelSupports(requested,saved.language,languages))&&requested?.status==='ready');
  const fallbackReady=Boolean(saved&&!saved.custom_reply_language&&fallback&&fallback.id!==requestedId&&chatModelSupports(fallback,saved.language,languages)&&fallback.status==='ready');
  const selected=routing?models.find(model=>model.id===routing.selected_model_id&&model.status==='ready'):primaryReady?requested:fallbackReady?fallback:undefined;
  const automaticFallback=Boolean(routing?.fallback_used&&selected);
  const pendingRecommended=saved?.model_selection==='recommended'&&requested&&requested.status!=='ready'?requested:undefined;
  const pendingDownload=jobs.some(task=>task.kind===`chat:model:${pendingRecommended?.id}`&&running(task));
  const modelSelection=draft&&!otherLanguage&&<label>Model selection
    <select aria-label="Model selection" disabled={!online||!!busy} value={draft.model_selection}
      onChange={event=>update({model_selection:event.target.value as ChatModelSelection})}>
      {offersRecommended&&<option value="recommended">Recommended for personas</option>}
      <option value="per_language">Choose a model per language</option>
      <option value="manual">Choose one model manually</option>
    </select>
    <small>{draft.model_selection==='recommended'
      ?`Fuller answers prefer ${preferredModel?.name??'a recommended model for this language'} when downloaded. Fast concise uses a lightweight language model.`
      :draft.model_selection==='per_language'?'Each language keeps its own model choice.':'Your manual model stays selected when you change language.'}</small>
  </label>;
  function changeReplyLanguage(value:string){
    if(value==='other')update({custom_reply_language:'',model_selection:'manual',model_id:'',fallback_model_id:null});
    else if(otherLanguage)update({language:value,custom_reply_language:null,
      model_selection:saved?.custom_reply_language?'recommended':saved?.model_selection??'per_language',
      model_id:saved?.model_id??draft?.model_id??'',fallback_model_id:saved?.fallback_model_id??null});
    else update({language:value});
  }
  const replyLanguageControl=draft&&<>
    <label>Reply language<select aria-label="Reply language" disabled={!online||!!busy} value={otherLanguage?'other':draft.language}
      onChange={event=>changeReplyLanguage(event.target.value)}>
      {languages.map(language=><option key={language.id} value={language.id}>{language.name}</option>)}
      {saved?.custom_reply_language!==undefined&&<option value="other">Other language</option>}
    </select></label>
    {otherLanguage&&<label>Other reply language
      <input aria-label="Other reply language" maxLength={64} value={draft.custom_reply_language??''}
        onChange={event=>update({custom_reply_language:event.target.value})}/>
      <small>Enter the language you want the persona to write in, then choose a model that supports it. Speech and review keep the saved processing language.</small>
    </label>}
  </>;
  useEffect(()=>{if(saved&&!saved.enabled)setSpeak(false);},[saved]);
  const canOverrideCurrentFacts=Boolean(runtime?.private_current_facts_override_available&&saved&&saved.custom_reply_language==null);
  const canReply=Boolean(online&&(!speak||saved?.enabled)&&persona&&selected&&runtime?.runtime_available&&runtime.available!==false&&!runtime.busy&&!busy&&!settingsChanged&&!routePending);
  const modelNeedsSetup=Boolean(runtime?.runtime_available&&!routePending&&!selected);
  const replyHelp=settingsChanged?'Save your reply changes before generating a reply.':!online?'Connect Heart to generate a reply.':
    routePending?'Checking your saved reply model…':!runtime?'Checking local chat status…':!runtime.runtime_available?'Install the local chat engine to generate replies.':
    modelNeedsSetup?'Choose and download a compatible model for this reply language, or explicitly select a downloaded fallback.':
    runtime.available===false?runtime.message||'Local replies are temporarily unavailable. This page will check again shortly.':
    !persona?'Create and select a saved AI persona, then save your reply settings.':speak&&!saved?.enabled?'Turn off stream delivery for a private test, or explicitly turn on the AI companion first.':
    runtime.busy?'The local model is busy. Try again when its current task finishes.':'';
  const personaSetupPending=!draftHydrated||(!saved&&(loading||!error));
  function closeSetup(kind:'model'|'persona'){
    setDialog(current=>current===kind?(setupFromTest?'test':null):current);
    setSetupFromTest(false);
  }
  function openPersonaSetup(fromTest=false){setSetupFromTest(fromTest);setError('');setSwitchTarget(null);setConfirmRemove(false);if(!personaDraftChanged){if(persona)editPersona(persona.id);else if(!name&&!Object.keys(answers).length){setPersonaLanguage(saved?.language??'en');setDefaultAnswerLanguage(saved?.language??'en');}}setDialog('persona');}
  function openModelSetup(fromTest=false){setSetupFromTest(fromTest);setError('');setDialog('model');}
  function focusPrivateReply(){
    setSpeak(false);setTestCurrentFacts(undefined);setDialog('test');
    requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message for AI persona"]')?.focus({preventScroll:true}));
  }
  const simpleStep=!repairSetup&&!persona?'persona':!runtime?.runtime_available?'engine':settingsChanged||!selected?'model':'test';
  const lightweight=compatibleModels.find(model=>fastPreference(model)===2)??compatibleModels.find(model=>fastPreference(model)===1);
  const simpleSuggestions=compatibleModels.slice(0,3);
  if(lightweight&&!simpleSuggestions.includes(lightweight))simpleSuggestions.splice(2,1,lightweight);
  const simpleModels=otherLanguage?compatibleModels:compatibleModels.filter(model=>model.id===requestedDraftId||simpleSuggestions.includes(model));
  return <div className="live-chat-stack">
    {(repairSetup||!advanced&&simpleStep!=='test')&&<section className="live-simple-ai-setup" aria-label="Guided AI reply setup"><h3>{repairSetup?'Prepare the text repair engine':simpleStep==='engine'?'First: Prepare the local engine':simpleStep==='model'?'Next: Choose a language and model':simpleStep==='persona'?'Shape your personality':'Ready for a private reply'}</h3><p>{repairSetup?'Text repair uses the same local engine. No personality or live AI replies are required.':simpleStep==='engine'?'Install the local chat engine once. Models download only after you select one.':simpleStep==='model'?'Choose your reply language, compare a few suitable models, then download and save your selection.':simpleStep==='persona'?'Create a questionnaire or import saved answers. You can save a persona before setting up the local AI engine.':'Try a message while the AI companion stays off. Private tests never enter the voice or overlay queue.'}</p>
      {!online?<p role="status">Start Mymio to continue. Saved setup is kept.</p>:!runtime?<p role="status">Loading local engine status…</p>:repairSetup&&runtime.runtime_available?<Link className="button primary" href="/streamer/?tab=analysis">Next: Prepare text repair model</Link>:simpleStep==='engine'?<button type="button" className="button primary" disabled={!!busy||!runtime.installation_available||jobs.some(job=>running(job)&&job.kind.includes('runtime'))} onClick={()=>void startJob('/api/chat/runtime/install')}><ArrowDownToLine size={14}/>{jobs.some(job=>running(job)&&job.kind.includes('runtime'))?'Preparing local engine…':'Install local chat engine'}</button>:simpleStep==='model'?<button type="button" className="button primary" disabled={!!busy} onClick={()=>openModelSetup()}>Choose language and model <ArrowRight size={14}/></button>:simpleStep==='persona'?<button type="button" className="button primary" disabled={!!busy||personaSetupPending} onClick={()=>openPersonaSetup()}>{personaDraftChanged?'Continue persona':'Create persona'} <ArrowRight size={14}/></button>:<button type="button" className="button primary" disabled={!!busy||runtime.busy||runtime.available===false} onClick={focusPrivateReply}>Try a private reply <ArrowRight size={14}/></button>}
      {simpleStep==='persona'&&runtime&&!runtime.runtime_available&&runtime.installation_available&&<button type="button" className="button" disabled={!!busy||jobs.some(job=>running(job)&&job.kind.includes('runtime'))} onClick={()=>void startJob('/api/chat/runtime/install')}>{jobs.some(job=>running(job)&&job.kind.includes('runtime'))?'Preparing local engine...':'Install local chat engine'}</button>}
      {(repairSetup||simpleStep==='engine')&&runtime&&!runtime.runtime_available&&!runtime.installation_available&&<p role="status">{runtime.message||'Setup / repair is needed before this engine can be installed.'}</p>}
      {repairSetup&&<button type="button" className="text-button" onClick={()=>{setRepairSetup(false);const url=new URL(window.location.href);url.searchParams.delete('setup');window.history.replaceState(null,'',`${url.pathname}${url.search}${url.hash}`);}}>Open persona settings</button>}
    </section>}
    <div hidden={repairSetup}>
    <section className="panel" aria-label="Local AI replies"><div className="panel-header"><h2><MessageSquare size={18}/>An AI companion for your stream</h2><button className="icon-button" aria-label="Refresh local AI settings" disabled={!online||loading||!!busy} onClick={()=>void load()}><RefreshCw size={16} className={loading?'spin':undefined}/></button></div><div className="panel-content"><div className="live-chat-power"><div><strong>AI companion {saved?.enabled?'On':'Off'}</strong><p>Live replies use your saved setup. Changes in the dialogs apply when you save them.</p></div><button type="button" role="switch" aria-label="AI companion" aria-checked={saved?.enabled??false} className={`live-chat-switch ${saved?.enabled?'is-on':''}`} disabled={!online||!saved||!!busy} onClick={()=>void toggleCompanion()}><span aria-hidden="true"/>{busy==='toggle'?'Saving...':saved?.enabled?'On':'Off'}</button></div>{!online&&<p className="notice" role="status">Connect Mymio Heart to set up local AI replies.</p>}{loading&&!saved&&<p role="status"><LoaderCircle className="spin" size={15}/>Loading local AI setup...</p>}{error&&<p className="notice error-text" role="alert">{error}</p>}{notice&&<p className="live-inline-success" role="status">{notice}</p>}{draftNotice&&<p className="live-chat-note" role="status">{draftNotice}</p>}{runtime&&!runtime.runtime_available&&<div data-advanced className="live-chat-note"><strong>Local chat engine needed</strong><p>{runtime.message||'Install the local chat runtime before generating replies.'}</p><button className="button spaced" disabled={!online||!!busy||!runtime.installation_available||jobs.some(job=>running(job)&&job.kind.includes('runtime'))} onClick={()=>void startJob('/api/chat/runtime/install')}><ArrowDownToLine size={14}/>Install local chat engine</button></div>}{runtime?.runtime_available&&runtime.available===false&&<p className="notice" role="status">{runtime.message||'Local replies are temporarily unavailable.'}</p>}{jobs.filter(job=>running(job)||job.status==='failed').map(job=><div className="live-chat-model-job" role="status" key={job.id}><strong>{job.status==='failed'?'Task could not finish':'Local AI task'}</strong><p>{job.message}</p>{running(job)&&<progress max={100} value={job.progress??undefined} aria-label="Local AI task progress"/>}</div>)}</div></section>
    <section className="panel" id="chat-companion-setup" aria-label="Chat companion setup"><div className="panel-header"><h2><Settings2 size={18}/>Your companion setup</h2></div><div className="panel-content">
      <div className="live-chat-overview"><div><span className="eyebrow">PERSONALITY</span><h3>{persona?.name??'Create your persona'}</h3><p>{persona?'Your saved answers guide this companion’s replies.':'Start with a name and one answer, or import an existing questionnaire.'}</p><button type="button" className="button" disabled={!online||!!busy||personaSetupPending} onClick={()=>openPersonaSetup()}><Sparkles size={14}/>{advanced?(personaDraftChanged?'Continue persona':persona?'Edit persona':'Create persona'):(persona?'Edit / import persona':'Create / import persona')}</button></div><div><span className="eyebrow">MODEL</span><h3>{(automaticFallback?selected?.name:requested?.name)??'Choose your model'}</h3><p>{savedLanguage??'Choose a language'} / {saved?.reply_mode==='fast'?'Fast concise':'Fuller answers'} / {saved?.content_mode==='open'?'Open topics':'Standard topics'}{automaticFallback?' / Installed fallback':''}</p><button type="button" className="button" disabled={!online||!!busy} onClick={()=>openModelSetup()}><Settings2 size={14}/>Choose model</button></div></div>
      {saved&&<div className="persona-donation-row">
        <div><strong>Persona for donations</strong>
          <p>{saved.donation_mode?personaDonationLabels[saved.donation_mode]:'Existing action tags'}
            {saved.donation_mode==='answerer'&&` · Other donations: ${personaDonationLabels[saved.donation_fallback??'read']}`}
            {!saved.enabled&&' · Companion is off. Donations use standard reading.'}</p>
        </div>
        <button type="button" className="button" aria-haspopup="dialog" disabled={!online||!!busy} onClick={openDonationSetup}>Set donation mode</button>
      </div>}
      {pendingRecommended&&<div className="live-chat-note">
        <strong>Recommended model download pending</strong>
        <p role="status">{pendingRecommended.name} needs a download. {selected?`Replies currently use ${selected.name}.`:'Download it or choose an installed model before generating a reply.'}</p>
        {pendingRecommended.downloadable!==false&&<button type="button" className="button" disabled={!online||!!busy||pendingDownload}
          onClick={()=>void startJob(`/api/chat/models/${encodeURIComponent(pendingRecommended.id)}/download`)}>
          <ArrowDownToLine size={14}/>{pendingDownload?'Downloading recommended model…':'Download recommended model'}
        </button>}
      </div>}
      {settingsChanged&&<div className="live-chat-note" role="status"><strong>You have unapplied model settings.</strong><p>Save your reply changes before generating a reply. Your draft is kept when a dialog closes.</p><button data-advanced type="button" className="text-button" disabled={!!busy} onClick={()=>openModelSetup()}>Continue model setup</button></div>}
    </div></section>
    <div className="live-chat-tool-actions"><button type="button" className="button primary" disabled={!online||!!busy} onClick={focusPrivateReply}><MessageSquare size={15}/>Test persona</button><button type="button" className="button" disabled={!online||!!busy} onClick={()=>{setActionsVisited(true);setDialog('actions');}}>Action tags & prompts</button><LiveChatbot online={online} personaReady={Boolean(persona&&selected&&runtime?.runtime_available&&saved?.enabled)}/><StreamIntelligence replyLanguage={saved?.custom_reply_language??saved?.language}/><Link className="text-button" href="/sandbox/?tab=persona">Open full persona sandbox <ArrowRight size={14}/></Link></div>
    <ChatDialog id="chat-private-test" title="Test your persona" description="Try a private reply. Sending a reply to your stream remains an explicit choice." open={dialog==='test'} closeLabel="Close persona test" onClose={()=>setDialog(null)}>
    <section className="panel" id="chat-reply-test" aria-label="Try your AI persona"><div className="panel-header"><h2><MessageSquare size={18}/>Try a reply</h2><span className="tag">AI GENERATED</span></div><div className="panel-content">{error&&<p className="notice error-text" role="alert">{error}</p>}
        {saved&&<p className="muted">Saved reply setup: {savedLanguage} · {routePending?'Checking model…':selected?.name??'No ready model'} · {saved.reply_mode==='fast'?'Fast concise':'Fuller answers'} / {saved.content_mode==='open'?'Open topics':'Standard topics'}.</p>}
        {automaticFallback&&<p className="live-chat-note" role="status">Using {selected?.name} while {requested?.name??'the recommended model'} is unavailable.</p>}
        {!routePending&&!routing&&!primaryReady&&fallbackReady&&<p className="live-chat-note" role="status">Using your saved fallback, {fallback!.name}, because the selected language model is not ready.{runtime?.model_resolution?.fallback_used&&runtime.model_resolution.language===saved?.language&&runtime.model_resolution.selected_model_id===fallback!.id&&runtime.model_resolution.reason?` ${runtime.model_resolution.reason}`:''}</p>}
        {!canReply&&!busy&&<div className="live-chat-note"><p role="status">{replyHelp}</p>
          {online&&(settingsChanged||modelNeedsSetup)&&<button type="button" className="text-button" onClick={()=>openModelSetup(true)}>{settingsChanged?'Open reply settings':'Choose reply model'}</button>}
          {online&&!settingsChanged&&!routePending&&selected&&!persona&&runtime?.available!==false&&<button type="button" className="text-button" disabled={personaSetupPending} onClick={()=>openPersonaSetup(true)}>Create persona</button>}
          {online&&!settingsChanged&&((routePending&&error)||runtime?.busy)&&<button type="button" className="text-button" disabled={loading} onClick={()=>void load()}>Refresh reply status</button>}
        </div>}
        <div className="live-chat-thread" aria-live="polite">{thread.map(item=>{
          const context=personaReplyLabel(item.reply.current_facts)??(item.reply.reply_origin==='news'?newsReplyLabel(item.reply.current_facts):null);
          return <div key={item.reply.id}>
          <div className="live-chat-bubble"><strong>YOU</strong>{item.message}</div>
          <div className="live-chat-bubble is-ai">
            <strong>AI REPLY{item.reply.action?` / ${item.reply.action.name}`:''} · {item.reply.custom_reply_language||item.reply.language.toUpperCase()}</strong>
            <p className="live-chat-response-text">{item.reply.text}</p>
            {item.reply.completion_warning&&<p className="notice" role="status">{item.reply.completion_warning}</p>}
            <small>{reviewLabel(item.reply)}{item.reply.queue_item?` · Queue: ${item.reply.queue_item.status}`:''}</small>
            {item.reply.reply_origin!=='news'&&item.reply.model_id&&<small>{models.find(model=>model.id===item.reply.model_id)?.name??item.reply.model_id}{item.reply.model_resolution?.fallback_used?' · Reply fallback':''}</small>}
            {context&&<small>{context}</small>}
            {item.reply.context_used&&(item.reply.context_used.stream||item.reply.context_used.viewer_memory||item.reply.context_used.recent_messages>0)&&
              <small>Background used: {[item.reply.context_used.stream?'stream context':null,item.reply.context_used.viewer_memory?'saved viewer':null,item.reply.context_used.recent_messages?`${item.reply.context_used.recent_messages} recent messages`:null].filter(Boolean).join(', ')}.</small>}
            {replyTiming(item.reply)&&<small>{replyTiming(item.reply)}</small>}
            <ReplyFactSources facts={item.reply.current_facts} channelKnowledge={item.reply.channel_knowledge} savedChannelAnswer={item.reply.channel_answer_fallback} showUnrequested={item.privateTest}/>
            {dialog==='test'&&item.privateTest&&item.reply.moderation.decision!=='block'&&<PersonaReplyAudition reply={item.reply} profiles={profiles} takes={item.takes}
              onTake={(key,take)=>setThread(entries=>entries.map(entry=>entry.reply.id===item.reply.id?{...entry,takes:{...entry.takes,[key]:take}}:entry))}/>}
            {item.reply.delivery_plan&&<DeliveryPlanSummary plan={item.reply.delivery_plan}/>}
          </div>
        </div>;})}</div>
        <form onSubmit={event=>void send(event)}><fieldset className="live-form-fields" disabled={!online||!!busy}>
          <label>Reply action<select aria-label="Reply action" value={actionId} onChange={event=>setActionId(event.target.value)} disabled={!actionsState?.enabled}><option value="">Automatic from tags</option>{actionsState?.actions.filter(action=>action.enabled).map(action=><option key={action.id} value={action.id}>{action.name}</option>)}</select><small>{actionHint}</small></label>
          <ViewerMemoryTestPicker active={dialog==='test'&&!speak} value={testViewer} onChange={setTestViewer}/>
          <label>Your message<textarea aria-label="Message for AI persona" maxLength={2000} rows={4} value={input} onChange={event=>setInput(event.target.value)}/></label>
          {!speak&&canOverrideCurrentFacts&&<label className="check-label"><input type="checkbox" checked={testCurrentFacts??saved?.current_facts??false}
            onChange={event=>setTestCurrentFacts(event.currentTarget.checked)}/>Check current facts online</label>}
          <label className="check-label"><input type="checkbox" checked={speak} disabled={!saved?.enabled} onChange={event=>setSpeak(event.target.checked)}/>Send the reply to the overlay and voice queue</label>
          {!saved?.enabled&&<small>Live delivery is off. Test privately first; turn on the companion explicitly when you are ready for stream replies.</small>}
          {speak&&<label>Reply voice<select aria-label="Reply voice" value={voice} onChange={event=>setVoice(event.target.value)}><option value="">Use saved Streamer voice rules</option>{profiles.map(profile=><option key={profile.id} value={profile.id}>{profile.name}</option>)}</select><small>Queue review and timing still apply. A missing voice produces a visual alert.</small></label>}
          <button className="button primary" disabled={!canReply||!input.trim()}>{busy==='reply'?<LoaderCircle size={15} className="spin"/>:<Sparkles size={15}/>}{speak?'Send reply to live queue':'Generate AI reply'}</button>
        </fieldset></form>
        {busy==='reply'&&<p role="status" className="muted">Preparing your persona reply. Your message stays here while it works.</p>}
        <p className="muted">Replies follow your saved <Link href="/streamer/?tab=queue">review and queue settings</Link> before broadcast.</p>
      </div></section>
    </ChatDialog>
    <ChatDialog id="chat-actions-tools" title="Action tags & prompts" open={dialog==='actions'} closeLabel="Close action tags" onClose={()=>setDialog(null)}><div id="chat-tag-actions">{saved?.donation_mode&&<p className="live-chat-note">Answerer mode follows the enabled Question tags. Every other donation follows the mode and fallback saved in Persona for donations.</p>}{actionsVisited&&<ChatActions online={online} active={dialog==='actions'} disabled={!!busy} language={saved?.language??'en'} onChange={setActionsState}/>}</div></ChatDialog>
    <ChatDialog id="chat-donation-mode" title="Persona for donations" description="Choose what the active persona does with incoming donations. Chat replies use their own settings." size="compact" open={dialog==='donations'} onClose={()=>{if(busy!=='donation-mode')setDialog(null);}}>
      <form onSubmit={event=>void saveDonationMode(event)}>
        {dialog==='donations'&&error&&<p className="notice error-text" role="alert">{error}</p>}
        {!saved?.enabled&&<p className="live-chat-note">Turn on the AI companion to use this mode live. While it’s off, Mymio reads donations normally.</p>}
        <PersonaDonationModeFields value={donationDraft} onChange={patch=>setDonationDraft(current=>({...current,...patch}))} disabled={!online||!!busy}/>
        <div className="persona-donation-save">
          <button type="submit" className="button primary" disabled={!online||!!busy||!donationChanged}><Save size={14}/>{busy==='donation-mode'?'Saving…':'Save donation mode'}</button>
          <Link className="text-button" href="/sandbox/?tab=donation">Open donation sandbox <ArrowRight size={14}/></Link>
        </div>
      </form>
    </ChatDialog>
    </div>
    {dialog==='persona'&&<ChatDialog id="chat-persona" title="Shape your AI persona" description="Your answers shape the next reply. Closing keeps your unfinished answers in this browser tab." closeLabel={setupFromTest?"Back to persona test":"Close persona setup"} onClose={()=>closeSetup("persona")}>
      {setupFromTest&&<button type="button" className="button small" onClick={()=>closeSetup("persona")}><ArrowLeft size={14}/>Back to private test</button>}
      <section className="panel" aria-label="Twenty-question persona setup"><div className="panel-header"><h2><Sparkles size={18}/>Shape your AI persona</h2><span className="tag">20 QUESTIONS</span></div><div className="panel-content">{error&&<p className="notice error-text" role="alert">{error}</p>}<p>Give your persona a name and at least one answer. Save it whenever you are ready, or keep going to describe more of its personality.</p><label className="spaced">Edit a saved persona<select disabled={!!busy} value={editorId} onChange={event=>requestPersonaSwitch(event.target.value)}><option value="">Create a new persona</option>{personas.map(person=><option key={person.id} value={person.id}>{person.name}</option>)}</select></label>{switchTarget!==null&&<div className="notice" role="group" aria-label="Unsaved persona changes"><p>Switching will discard the edits in this questionnaire.</p><div className="persona-questionnaire-actions"><button type="button" className="button" onClick={()=>setSwitchTarget(null)}>Keep editing</button><button type="button" className="text-button" onClick={()=>{if(!editorId)moveDraftAssistance();editPersona(switchTarget);}}>Discard edits and switch</button></div></div>}<PersonaQuestionnaireTools key={editorId} editorId={editorId} draft={currentQuestionnaire} questions={questions} languages={languages} online={online} disabled={Boolean(busy)} runtimeInstallable={runtime?.installation_available??false} onApply={applyQuestionnaire} onRefresh={()=>load(true)}/><form onSubmit={event=>void savePersona(event)}><fieldset className="live-form-fields" disabled={!online||!!busy}>
        {editedPersona&&<div className="persona-questionnaire-actions">
          {saved?.persona_id===editedPersona.id?<small>Selected for Live</small>:<button type="button" className="button small" disabled={personaDraftChanged} onClick={async()=>{
            const selected=await activatePersona(editedPersona.id);
            if(selected?.persona_id===editedPersona.id)finishPersonaEdit(`${editedPersona.name} is selected for Live.`);
          }}>Use this persona for Live</button>}
          {personaDraftChanged&&saved?.persona_id!==editedPersona.id&&<small>Save your edits before using this persona for Live.</small>}
          {!confirmRemove&&<button type="button" className="text-button" onClick={()=>setConfirmRemove(true)}>Remove persona</button>}
        </div>}
        {confirmRemove&&editedPersona&&<div className="notice" role="group" aria-label="Confirm persona removal">
          <p>Remove {editedPersona.name} and its saved answers?{saved?.persona_id===editedPersona.id?' This will turn off the Live companion.':''}</p>
          {personaDraftChanged&&<p>This also discards your unsaved edits. Export your questionnaire first if you want to keep it.</p>}
          <div className="persona-questionnaire-actions"><button type="button" className="button" onClick={()=>setConfirmRemove(false)}>Keep persona</button><button type="button" className="button danger" onClick={()=>void removePersona()}>Confirm removal</button></div>
        </div>}
        <label>Persona name<input ref={personaNameInput} required maxLength={80} value={name} onChange={event=>setName(event.target.value)} placeholder="e.g. Warm co-host" aria-describedby={step===4&&!name.trim()?'persona-save-help':undefined}/></label>
        <label>Persona language<select aria-label="Persona language" value={personaLanguage} onChange={event=>setPersonaLanguage(event.target.value)}>{languages.map(language=><option value={language.id} key={language.id}>{language.name}</option>)}</select></label><label>Default answer language<select aria-label="Default answer language" value={defaultAnswerLanguage} onChange={event=>{const language=event.target.value;setDefaultAnswerLanguage(language);setAnswerLanguages(current=>({...current,...Object.fromEntries(questions.filter(question=>!answers[question.id]?.trim()).map(question=>[question.id,language]))}));}}>{languages.map(language=><option value={language.id} key={language.id}>{language.name}</option>)}</select><small>Sets the language of unanswered questions. Completed answers keep their language; changing the persona language does not translate them.</small></label>
        {characterSupported?<details className="live-persona-character">
          <summary>Character controls</summary>
          <PersonaCharacterControls heading={false} value={character} onChange={value=>{setCharacter(value);setCharacterEdited(true);}} disabled={!online||Boolean(busy)}/>
        </details>:online&&questions.length>0&&<small>Restart Mymio to use the character controls.</small>}
        <div className="live-persona-progress" data-guide-navigation={`persona-page-${step+1}`} data-persona-guide-page={step+1}><span>{answered} of 20 answered · step {step+1} of 5</span><progress max={20} value={answered} aria-label="Persona questions answered"/></div>
        <div ref={questionStart} style={{scrollMarginTop:24}}>{pageQuestions.map((question,index)=><div className="live-persona-question" key={question.id}><label>{step*4+index+1}. {question.text}<small>{question.hint}</small><textarea maxLength={400} aria-label={`Persona question ${step*4+index+1}`} value={answers[question.id]??''} onChange={event=>{setAnswers(current=>({...current,[question.id]:event.target.value}));setAnswerLanguages(current=>({...current,[question.id]:current[question.id]??defaultAnswerLanguage}));}}/></label><label className="persona-answer-language">Answer language<select aria-label={`Answer language for question ${step*4+index+1}`} value={answerLanguages[question.id]??defaultAnswerLanguage} onChange={event=>setAnswerLanguages(current=>({...current,[question.id]:event.target.value}))}>{languages.map(language=><option value={language.id} key={language.id}>{language.name}</option>)}</select></label></div>)}</div>
        {step<4?<p id="persona-step-help" className="muted" role="status">{pageQuestions.length===0?'Wait for the persona questions to load. Your unfinished answers are kept.':unansweredOnStep?'You can continue with blank questions and return to them later.':'All four answers on this step are complete. Continue to the next questions.'}</p>:personaSaveIssues.length?<div id="persona-save-help" className="notice" role="status"><strong>Before you save</strong><ul>{personaSaveIssues.map(issue=><li key={issue}>{issue}</li>)}</ul><p>Your answers are kept while you finish these details.</p>{!name.trim()&&<button type="button" className="button" onClick={focusPersonaName}>Add persona name</button>}</div>:<p id="persona-save-help" className="muted" role="status">Your persona draft is ready to save. You can add more answers later.</p>}
        {conflicted&&<div className="notice" role="status"><p>Your edits are still here. You can keep them in a separate persona.</p><button type="button" className="button" onClick={()=>{setEditorId('');setEditorVersion('');setConflicted(false);setError('');setName(current=>Array.from(current).slice(0,73).join('')+' (copy)');requestAnimationFrame(()=>personaNameInput.current?.focus());}}>Keep my edits as a new draft</button></div>}
        {runtime?.persona_speaking_guide_available&&<PersonaSpeakingGuide key={editorId} editorId={editorId} draft={currentQuestionnaire}
          fingerprint={guideFingerprint} questions={questions} hasAnswers={!personaSaveIssues.length} online={online} disabled={Boolean(busy)}
          runtimeInstallable={runtime.installation_available} saved={editedPersona?.speaking_guide} savedMatches={guideMatchesSaved}
          choice={guideChoice} onChoose={setGuideChoice}/>}
        <div className="live-persona-controls"><button type="button" className="button" disabled={step===0} onClick={()=>moveStep(step-1)}><ArrowLeft size={14}/>Previous questions</button>{step<4&&<button key="next-questions" type="button" className="button primary" aria-describedby="persona-step-help" disabled={!canNext} onClick={()=>moveStep(step+1)}>Next questions<ArrowRight size={14}/></button>}{(step===4||!personaSaveIssues.length)&&<button key="save-persona" type="submit" className={step===4?"button primary":"button"} aria-describedby={step===4?"persona-save-help":undefined} disabled={personaSaveIssues.length>0}><Save size={14}/>Save AI persona</button>}</div>
        </fieldset></form></div></section>
    </ChatDialog>}
    {dialog==='model'&&<ChatDialog id="chat-model" title="Choose your reply model" description="Pick a language and model, download only your selection, then save the setup." closeLabel={setupFromTest?"Back to persona test":"Close model selection"} onClose={()=>closeSetup("model")}>
      {setupFromTest&&<button type="button" className="button small" onClick={()=>closeSetup("model")}><ArrowLeft size={14}/>Back to private test</button>}
      {advanced?<>
      <section className="panel" aria-label="Local chat model and settings">
        <div className="panel-header"><h2>A model for each language</h2></div>
        <div className="panel-content">
          {error&&<p className="notice error-text" role="alert">{error}</p>}
          <p>Choose the reply language first. Smaller language-focused models need less memory; multilingual choices remain available where a suitable specialist is missing. Select a model to reveal its download button. Browsing, selecting a language and saving preferences never starts a download.</p>
          {draft&&<>
            <div className="live-form-fields">
              {replyLanguageControl}
              {modelSelection}
              {replyPreferences}
              <label>Content rules<select aria-label="Content rules" disabled={!online||!!busy} value={draft.content_mode} onChange={event=>update({content_mode:event.target.value as 'standard'|'open'})}><option value="standard">Standard</option><option value="open">Open topics</option></select><small>{draft.content_mode==='open'?'No extra Mymio content rules; the selected model can still have its own limits.':'Use the standard Mymio persona and private content review.'} Private topic settings are separate from your stream review and message filtering settings.</small></label>
            </div>
            <p className="live-chat-note" role="status"><strong>{draftLanguage} model: {draftModel?.name??(requestedDraftId?'Saved model unavailable':'No model selected')}</strong><br/>{draftModel?.status==='ready'?'Downloaded and ready.':draftModel?.source_kind==='file'?'Re-import the original GGUF if the file is missing.':draftModel?draft.model_selection==='recommended'?'Download the preferred model when you are ready. An installed language model can handle replies in the meantime.':'Download this model before using it, or explicitly choose a downloaded fallback below.':'Choose a compatible model below.'}{draft.model_selection==='per_language'&&draftModel?.language_focus==='multilingual'?' This is a multilingual option, not a single-language model.':''}</p>
            {draftIssue&&<p className="notice" role="alert">{draftIssue}</p>}
            {draftModel&&draftModel.status!=='ready'&&draftModel.downloadable!==false&&!draftIssue&&<div className="live-chat-selected-download"><strong>Selected download: {draftModel.name}</strong><span>{(draftModel.size_bytes/1e6).toFixed(0)} MB will be saved on this computer.</span><button ref={modelDownloadButton} type="button" className="button primary" disabled={!online||!!busy||!!selectedDownload} onClick={()=>void startJob(`/api/chat/models/${encodeURIComponent(draftModel.id)}/download`)}>{selectedDownload?<LoaderCircle size={14} className="spin"/>:<ArrowDownToLine size={14}/>}Download selected model</button>{selectedDownload&&<><p role="status">{selectedDownload.message}</p><progress max={100} value={selectedDownload.progress??undefined} aria-label="Selected model download progress"/></>}</div>}
            {settingsChanged&&<p className="muted">Changes are kept in this browser tab until you save. Closing this dialog keeps your draft.</p>}
          </>}
          {draft&&<form onSubmit={event=>void saveSettings(event)}><fieldset className="live-form-fields" disabled={!online||!!busy}>
            {!otherLanguage&&<label>Fallback model<select aria-label="Fallback model" value={draft.fallback_model_id??''} onChange={event=>update({fallback_model_id:event.target.value||null})}><option value="">{draft.model_selection==='recommended'?'Use a downloaded language model':'Wait until the selected model is ready'}</option>{draft.fallback_model_id&&!fallbackOptions.some(model=>model.id===draft.fallback_model_id)&&<option value={draft.fallback_model_id}>{draftFallback?.name??'Saved fallback'} (unavailable for {draftLanguage})</option>}{fallbackOptions.map(model=><option key={model.id} value={model.id}>{model.name} (downloaded)</option>)}</select><small>Only a downloaded model that supports {draftLanguage} can be used. Downloads always start from your selection.</small></label>}
            <label>Reply persona<select aria-label="Reply persona" value={draft.persona_id??''} onChange={event=>update({persona_id:event.target.value||null})}><option value="">Choose a saved AI persona</option>{personas.map(person=><option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
            <button ref={modelSaveButton} className="button primary" disabled={!settingsChanged||!!draftIssue}><Save size={14}/>Save AI reply settings</button>
          </fieldset></form>}
          <h3 className="live-chat-catalogue-heading">{otherLanguage?`Choose a model that supports ${draftLanguage}`:`Available models for ${draftLanguage}`}</h3>
          <div className="live-chat-models" aria-label={otherLanguage?'Manual reply models':`Models supporting ${draftLanguage}`}>
            {compatibleModels.map(model=>{
              const url=source(model.source_url),isSelected=requestedDraftId===model.id;
              return <article key={model.id} className={`live-chat-model ${isSelected?'is-selected':''}`} aria-label={`Chat model ${model.name}`}>
                <div><h3>{model.name}</h3><span className="tag">{model.status==='ready'?'Downloaded':model.source_kind==='file'?'Missing local file':'Available'}</span></div>
                <p>{model.parameters} · {model.quantization} · {(model.size_bytes/1e6).toFixed(0)} MB · {model.license}</p>
                <small>{model.language_focus==='specialist'?'Language-focused model':model.language_focus==='multilingual'?'Multilingual model':'Declared language support'} · {model.languages.join(' · ')}</small>
                {preference(model)>0&&<small>{preference(model)===2?`Recommended for fuller persona replies in ${draftLanguage}.`:'Recommended multilingual model for fuller persona replies.'}</small>}
                {fastPreference(model)>0&&<small>Suggested lightweight choice for {draftLanguage}.</small>}
                {model.experimental&&<small>Experimental · check sample replies before using this on stream.</small>}
                {model.user_import&&<small>Custom import · language and reply format are user-declared. Compatibility is checked when the model runs.</small>}
                {model.source_kind==='file'&&model.status!=='ready'&&<small>Re-import the original GGUF if the file is missing.</small>}
                {model.content_style==='reduced-refusal'&&<small>Reduced-refusal community variant · {model.content_notes||'Publisher-described behavior; the model may still refuse or answer unpredictably.'}</small>}
                <small>{model.speed_hint}</small>
                <div className="live-queue-actions"><button className="button" disabled={!draft||!online||!!busy} aria-pressed={isSelected} onClick={()=>chooseModel(model.id)}>{isSelected?<Check size={14}/>:null}Select model</button>{url&&<a className="text-button" href={url} target="_blank" rel="noreferrer">Model card<ExternalLink size={12}/></a>}</div>
              </article>;
            })}
          </div>
          {draft&&!loading&&compatibleModels.length===0&&<p className="notice">No compatible model is listed for {draftLanguage}. Refresh the local AI settings to check again; a model for another language will not be selected automatically.</p>}

        </div>
      </section>
      <CustomChatModelImport online={online} disabled={!!busy} onAdded={()=>load(true)}/>
      </>:<section className="panel" aria-label="Guided reply model selection"><div className="panel-content">
        <p>Choose a reply language and one suitable model. Selecting a card never starts a download.</p>
        {error&&<p className="notice error-text" role="alert">{error}</p>}
        {draft&&<form onSubmit={event=>void saveSettings(event)}><fieldset className="live-form-fields" disabled={!online||!!busy}>
          {replyLanguageControl}
          {offersRecommended&&modelSelection}
          <div className="live-simple-model-pick" aria-label={otherLanguage?'Manual reply models':`Suggested models for ${draftLanguage}`}>{simpleModels.map(model=><article className="live-chat-model" key={model.id}><h3>{model.name}</h3><p>{preference(model)>0?'Recommended for fuller persona replies. ':fastPreference(model)>0?'Suggested lightweight choice. ':''}{Math.round(model.size_bytes/1e6)} MB · {model.status==='ready'?'Downloaded':'Download needed'}</p><p>{model.speed_hint}</p><button type="button" className="button" aria-pressed={model.id===requestedDraftId} onClick={()=>chooseModel(model.id)}>{model.id===requestedDraftId?'Selected: ': 'Choose '}{model.name}</button></article>)}</div>
          {!simpleModels.length&&<p className="notice">No compatible model is listed for this language. Open Advanced to inspect other models or import a compatible one.</p>}
          {draftModel&&<p role="status">Selected: {draftModel.name}. {draftModel.status==='ready'?'Downloaded and ready.':'Download it explicitly before testing.'}</p>}
          {draftIssue&&<p className="notice error-text" role="alert">{draftIssue} Advanced includes controls to repair a saved fallback.</p>}
          {draftModel&&draftModel.status!=='ready'&&draftModel.downloadable!==false&&!draftIssue&&<div className="live-chat-selected-download"><p>{Math.round(draftModel.size_bytes/1e6)} MB will be saved on this computer.</p><button ref={modelDownloadButton} type="button" className="button primary" disabled={!!selectedDownload} onClick={()=>void startJob(`/api/chat/models/${encodeURIComponent(draftModel.id)}/download`)}>{selectedDownload?'Downloading selected model…':'Download selected model'}</button>{selectedDownload&&<><p role="status">{selectedDownload.message}</p><progress max={100} value={selectedDownload.progress??undefined} aria-label="Selected model download progress"/></>}</div>}
          {replyPreferences}
          <button ref={modelSaveButton} type="submit" className="button primary" disabled={!settingsChanged||!!draftIssue||!draftModel}>Save model choice</button>
          <button type="button" className="button" onClick={()=>setMode('advanced')}>More models and detailed settings</button>
        </fieldset></form>}
      </div></section>}
    </ChatDialog>}
  </div>;
}
