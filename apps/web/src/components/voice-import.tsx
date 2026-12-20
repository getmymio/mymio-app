'use client';

import {useCallback,useEffect,useEffectEvent,useMemo,useRef,useState,type FormEvent} from 'react';
import {ArrowLeft,ArrowRight,Check,CheckCircle2,Download,FileAudio,FolderOpen,Languages,LoaderCircle,Play,RefreshCw,Save,Scissors,ShieldCheck,Sparkles,Square,Upload,UserRound,Volume2,X,Video,Trash2} from 'lucide-react';
import {API,api,mediaUrl,type Job,type Profile,type SpeechType,type Synthesis,type VoiceEmotion} from '@/lib/api';
import {busyImport,busyJob,importDelivery,isEverydayReference,importDefaultReferenceProblem,importSpeakerState,importCanUseAutomaticChecks,importPublicationProblem,classificationNames,completeImport,copyImport,defaultImportOptions,groupedCandidates,savedCandidateIds,importLanguages,importPreviewEligible,importPreviewPrompt,importReviewPayload,importTime,rangeProblem,importAudioBounds,linkedImportStart,reviewOf,sameReview,requiredImportModelIds,selectedImportReady,youtubeLink,type ImportNextAction,type ImportLogEvent,type ImportCandidate,type ImportConfig,type ImportOptions,type ImportPersona,type ImportPublication,type ImportReview,type ImportSource,type VoiceImport} from '@/lib/voice-import';
import {VOICE_EMOTIONS,SPEECH_TYPES} from '@/lib/voice-samples';
import {FISH_DRAMA3_CHECKPOINT,runnableVoiceCheckpoints,preferredVoiceCheckpoint} from '@/lib/voice-checkpoint';
import {useHeart} from './heart-context';
import {ReferenceLevelAudition} from './reference-level-audition';
import {ImportAudioChoice} from './voice-import-audio-choice';
import {YouTubeDownloaderTools} from './youtube-downloader-tools';
import {PassageRecovery,recoverablePassages} from './voice-import-excerpt';
import Link from './app-link';
import {ChatDialog} from './chat-dialog';
import {useLeaveWarning} from '@/lib/use-leave-warning';
import {VoiceImportOutcome,VoiceImportReviewInbox,VoiceImportSpeakerComparison,VoiceImportRetainedFragments} from './voice-import-outcome';
import {SourceCleanupComparison,SourceCleanupControl} from './voice-import-cleanup';
import {importCandidateIssues,importDraftReviewItem,importReviewQueue,importSpeakerComparison,importStageName,type ImportReviewItem} from '@/lib/voice-import-review';
import {VoiceImportCompletion} from './voice-import-completion';
import {completionAnchor,requestedImportFromSearch,type ImportedProfileCompletion} from '@/lib/voice-completion';
import {DeliveryEvidence,VoiceImportDeliveryResults} from './voice-import-delivery';
import {ProcessGuide} from './process-guide';
import './voice-import.css';

const storageKey=`mymio:voice-import:v1:${API}`;
const problem=(error:unknown)=>error instanceof Error?error.message:'The import could not finish. Your source and review are kept.';
const uuid=()=>crypto.randomUUID().replaceAll('-','');
const youtubeTrackNeeded=(source:ImportSource|null)=>source?.kind==='youtube'&&(source.audio_tracks?.length??0)>1&&source.audio_track==null;
const bytes=(value:number|undefined)=>value?`${(value/1024/1024).toFixed(value<10*1024*1024?1:0)} MB`:'Size checked before installation';
function storedReview(value:unknown):value is ImportReview{
  if(!value||typeof value!=='object')return false;const row=value as ImportReview;
  return Number.isInteger(row.revision)&&Array.isArray(row.personas)&&row.personas.length<=256&&row.personas.every(item=>typeof item.id==='string'&&typeof item.name==='string')&&Array.isArray(row.candidates)&&row.candidates.length<=500&&row.candidates.every(item=>typeof item.id==='string'&&typeof item.transcript==='string'&&item.transcript.length<=5000&&Number.isFinite(item.start)&&Number.isFinite(item.end));
}
type Work=''|'prepare'|'inspect'|'upload'|'start'|'save'|'cancel'|'retry'|'publish'|'enhance'|'preview'|'install'|'refresh';
type PublishBody={request_id:string;revision:number;selected_ids:string[];profile_names:Record<string,string>;default_languages:Record<string,string>;accept_automated?:boolean;checkpoint_id?:string};
type ImportPreview=Synthesis&{checkpoint_id?:string;generation_steps?:number|null};
type HistoryKind='imports'|'sources';
type MediaSelection={url:string;file:File|null;source:ImportSource|null;start:string;end:string;receipt:{id:string;signature:string}|null};
type HistoryRow=Pick<VoiceImport,'id'|'source_id'|'status'|'message'|'stage'|'progress'|'revision'|'source_cleanup'>&{source?:Pick<ImportSource,'id'|'kind'|'title'|'url'|'duration'>;assessment?:{completion?:{label:string}}};
type SavedDraft={version:1;mode?:ImportSource['kind'];pendingFilename?:string;id:string|null;url:string;review:ImportReview|null;publishRequest:string|null;publishBody?:PublishBody|null;profileNames:Record<string,string>;defaultLanguages:Record<string,string>;explicitDefaultLanguages?:Record<string,string>;options:ImportOptions;source?:ImportSource|null;startReceipt?:{id:string;signature:string}|null;start?:string;end?:string;installerId?:string|null;automatic?:boolean;installConsent?:boolean};

export function VoiceImportWorkspace({visible=true}:{visible?:boolean}={}){
  const {health,checkpoints,refresh:refreshLibrary,notify}=useHeart(),online=Boolean(health);
  const speechModels=runnableVoiceCheckpoints(health,checkpoints);
  const panel=useRef<HTMLElement>(null);
  const [hydrated,setHydrated]=useState(false),[remembered,setRemembered]=useState('');
  const [linkTouched,setLinkTouched]=useState(false);
  const [installConsent,setInstallConsent]=useState(false),[createAutomatically,setCreateAutomatically]=useState(true),[acceptAutomated,setAcceptAutomated]=useState(false);
  const [events,setEvents]=useState<ImportLogEvent[]>([]),[logsError,setLogsError]=useState('');
  const [publicationLoading,setPublicationLoading]=useState(false),[publicationError,setPublicationError]=useState(''),[publicationRefresh,setPublicationRefresh]=useState(0);
  const [sources,setSources]=useState<ImportSource[]>([]),[removeSourceTarget,setRemoveSourceTarget]=useState<ImportSource|null>(null);
  const [config,setConfig]=useState<ImportConfig|null>(null),[recent,setRecent]=useState<HistoryRow[]>([]),[configError,setConfigError]=useState('');
  const [historyErrors,setHistoryErrors]=useState<Record<HistoryKind,string>>({imports:'',sources:''});
  const historyRequests=useRef<Partial<Record<HistoryKind,AbortController>>>({});
  const rangeDetails=useRef<HTMLDetailsElement>(null);
  const filePicker=useRef<HTMLInputElement>(null);
  const [mode,setMode]=useState<'youtube'|'upload'>('youtube'),[url,setUrl]=useState(''),[file,setFile]=useState<File|null>(null);
  const inactiveSources=useRef<Partial<Record<ImportSource['kind'],MediaSelection>>>({});
  const [chosenMode,setChosenMode]=useState<ImportSource['kind']>();
  const [startReceipt,setStartReceipt]=useState<{id:string;signature:string}|null>(null);
  const [source,setSource]=useState<ImportSource|null>(null),[start,setStart]=useState('0'),[end,setEnd]=useState('90'),[options,setOptions]=useState<ImportOptions>(copyImport(defaultImportOptions));
  const [active,setActive]=useState<VoiceImport|null>(null),[draft,setDraft]=useState<ImportReview|null>(null),[base,setBase]=useState<ImportReview|null>(null);
  const [working,setWorking]=useState<Work>(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[loading,setLoading]=useState(false),[pollError,setPollError]=useState(''),[storageError,setStorageError]=useState('');
  const [installJob,setInstallJob]=useState<Job|null>(null),[modelSelection,setModelSelection]=useState<string[]>([]);
  const [profileNames,setProfileNames]=useState<Record<string,string>>({}),[defaultLanguages,setDefaultLanguages]=useState<Record<string,string>>({}),[publication,setPublication]=useState<ImportPublication|null>(null),[publishRequest,setPublishRequest]=useState<string|null>(null),[publishBody,setPublishBody]=useState<PublishBody|null>(null),[publishUnconfirmed,setPublishUnconfirmed]=useState(false);
  const [reviewAfterSave,setReviewAfterSave]=useState(false),[previewQuality,setPreviewQuality]=useState<'quick'|'voice'>('quick');
  const [previewCheckpoint,setPreviewCheckpoint]=useState(''),[publishCheckpoint,setPublishCheckpoint]=useState('');
  const [removeTarget,setRemoveTarget]=useState<HistoryRow|null>(null);
  const [fullResultsOpen,setFullResultsOpen]=useState(false),[retainedResultsOpen,setRetainedResultsOpen]=useState(false);
  const [focusedCandidateId,setFocusedCandidateId]=useState(''),[speakerKept,setSpeakerKept]=useState('');
  const [requestedImport,setRequestedImport]=useState<Pick<ImportedProfileCompletion,'import_id'|'persona_id'|'language_id'>|null>(null);
  const requestedFocus=useRef('');
  const [previewCandidate,setPreviewCandidate]=useState(''),[previewText,setPreviewText]=useState(''),[preview,setPreview]=useState<Partial<Record<'quick'|'voice',ImportPreview>>|null>(null),[enhanceStrength,setEnhanceStrength]=useState(12);
  const heading=useRef<HTMLHeadingElement>(null),mounted=useRef(false),operation=useRef<AbortController|null>(null),poll=useRef<AbortController|null>(null),loadVersion=useRef(0),restored=useRef<SavedDraft|null>(null),restoreAttempt=useRef(''),optionsRef=useRef(options),activeRef=useRef(active);
  optionsRef.current=options;activeRef.current=active;
  const explicitDefaultLanguages=useRef<Record<string,string>>({});
  const savedCandidates=useMemo(()=>savedCandidateIds(active),[active]);
  const hasSavedPublication=Boolean(publication||active?.publication?.profile_ids.length||active?.published?.profiles.length);
  const dirty=Boolean(draft&&base&&!sameReview(draft,base)),running=busyImport(active),locked=Boolean(working)||running||(hasSavedPublication&&!reviewAfterSave)||publishUnconfirmed,selected=draft?.candidates.filter(row=>row.selected&&!savedCandidates.has(row.id))??[];
  const previewReference=draft?.candidates.find(row=>row.id===previewCandidate);
  const matchingSpeechModels=speechModels.filter(model=>!model.is_adapter&&preferredVoiceCheckpoint([model],previewReference?.language_id));
  const previewModel=(previewCheckpoint?matchingSpeechModels.find(model=>model.id===previewCheckpoint):preferredVoiceCheckpoint(matchingSpeechModels));
  const previewIsFish=previewModel?.id===FISH_DRAMA3_CHECKPOINT;
  const newVoiceLanguages=[...new Set(selected.filter(row=>!active?.assessment?.per_persona?.some(person=>person.persona_id===row.persona_id&&person.saved))
    .map(row=>defaultLanguages[row.persona_id??'']||row.language_id))];
  const publicationModels=speechModels.filter(model=>!model.is_adapter&&newVoiceLanguages.every(language=>preferredVoiceCheckpoint([model],language)));
  const defaultProblem=draft?importDefaultReferenceProblem(draft,active?.assessment,defaultLanguages):null;
  const automatedAllowed=!defaultProblem&&importCanUseAutomaticChecks(draft,active?.assessment),usingAutomaticChecks=acceptAutomated&&automatedAllowed;
  const invalid=defaultProblem??selected.map(row=>importPublicationProblem(row,draft!,active?.assessment,usingAutomaticChecks)).find(Boolean)??null;
  const bounds=source?importAudioBounds(source):{start:0,end:90};
  const from=Number(start),to=Number(end),rangeIssue=rangeProblem(source,start,end),duration=to-from;
  useEffect(()=>{
    if(visible&&source&&rangeIssue&&rangeDetails.current)rangeDetails.current.open=true;
  },[visible,source,rangeIssue]);
  useLeaveWarning(Boolean(storageError&&(dirty||publishUnconfirmed))||working==='publish'||working==='save'||working==='upload','Your import changes are still being saved or cannot be stored in this browser. Stay here until Heart confirms the action.');
  const runtimeReady=selectedImportReady(config?.runtime,options.asr_model),runtimeInstalling=busyJob(installJob)||Boolean(config?.runtime.installing);

  useEffect(()=>{
    mounted.current=true;
    try{const raw=sessionStorage.getItem(storageKey);if(raw&&raw.length<2500000){const value=JSON.parse(raw) as SavedDraft;if(value.version===1&&typeof value.url==='string'&&value.url.length<2048){restored.current=value;const kind=value.source?.kind??value.mode;const restoredMode=kind==='upload'?'upload':'youtube';setMode(restoredMode);if(restoredMode==='upload'&&!value.source&&value.pendingFilename)setNotice(`Choose ${value.pendingFilename} again. The file had not been uploaded before this page closed.`);setUrl(restoredMode==='youtube'?(value.source?.url??value.url):'');if(typeof value.id==='string')setRemembered(value.id);if(storedReview(value.review))setDraft(value.review);if(value.source&&typeof value.source.id==='string'&&Number.isFinite(value.source.duration)){setSource(value.source);const bounds=importAudioBounds(value.source);setStart(value.start??String(bounds.start));setEnd(value.end??String(Math.min(bounds.start+90,bounds.end)));}if(value.options&&typeof value.options.asr_model==='string')setOptions({...defaultImportOptions,...value.options});if(value.startReceipt)setStartReceipt(value.startReceipt);if(typeof value.automatic==='boolean')setCreateAutomatically(value.automatic);if(value.installConsent===true)setInstallConsent(true);if(value.profileNames)setProfileNames(value.profileNames);if(value.defaultLanguages)setDefaultLanguages(value.defaultLanguages);explicitDefaultLanguages.current=value.explicitDefaultLanguages??value.defaultLanguages??{};if(value.publishRequest){setPublishRequest(value.publishRequest);setPublishBody(value.publishBody??null);setPublishUnconfirmed(true);}}}}catch{setStorageError('This browser could not restore your import draft. Saved imports can still be reopened below.');}
    setHydrated(true);return()=>{mounted.current=false;loadVersion.current++;operation.current?.abort();poll.current?.abort();};
  },[]);
  const readLocation=useEffectEvent(()=>{
    const next=requestedImportFromSearch(window.location.search);
    setRequestedImport(current=>{
      const same=current?.import_id===next?.import_id&&current?.persona_id===next?.persona_id&&current?.language_id===next?.language_id;
      return same?current:next;
    });
    // Open a linked source directly whenever doing so preserves the current draft.
    if(next&&!active&&!remembered&&!source&&!file&&!url.trim()&&!startReceipt)setRemembered(next.import_id);
  });
  useEffect(()=>{
    if(!hydrated||!visible)return;
    readLocation();
    window.addEventListener('mymio:voices-location',readLocation);
    return()=>window.removeEventListener('mymio:voices-location',readLocation);
  },[hydrated,visible]);
  useEffect(()=>{
    if(visible)return;
    panel.current?.querySelectorAll<HTMLMediaElement>('audio,video').forEach(media=>media.pause());
    setRemoveTarget(null);setRemoveSourceTarget(null);
  },[visible]);
  useEffect(()=>{
    if(!hydrated)return;
    try{const value:SavedDraft={version:1,id:active?.id??remembered??null,url,mode,pendingFilename:file?.name,review:draft,publishRequest,publishBody,profileNames,defaultLanguages,explicitDefaultLanguages:explicitDefaultLanguages.current,options,source,start,end,startReceipt,installerId:installJob?.id??null,automatic:createAutomatically,installConsent};sessionStorage.setItem(storageKey,JSON.stringify(value));setStorageError('');}
    catch{setStorageError('This browser cannot keep the import draft. Save review changes before closing this page.');}
  },[hydrated,active?.id,remembered,url,mode,file,draft,publishRequest,publishBody,profileNames,defaultLanguages,options,source,start,end,startReceipt,installJob?.id,createAutomatically,installConsent]);

  const readConfig=useCallback(async()=>{
    if(!online)return;const version=++loadVersion.current;const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),12000);
    setConfigError('');setLoading(true);
    try{const value=await api<ImportConfig>('/api/voice-import/config',{signal:controller.signal});
      if(!mounted.current||version!==loadVersion.current)return;
      if(!value.runtime||!Array.isArray(value.runtime.models))throw new Error('Heart returned incomplete import tools. Retry loading tools.');
      setConfig(value);if(value.defaults&&!restored.current?.options&&!activeRef.current)setOptions(current=>({...value.defaults,...current}));
      setModelSelection(current=>current.length?current:value.runtime.models.filter(row=>!row.ready&&requiredImportModelIds(optionsRef.current.asr_model).includes(row.id)).map(row=>row.id));
    }catch(failure){if(mounted.current&&version===loadVersion.current)setConfigError(controller.signal.aborted?'Loading import tools timed out. Retry to check availability.':problem(failure));}
    finally{clearTimeout(timer);if(mounted.current&&version===loadVersion.current)setLoading(false);}
  },[online]);
  useEffect(()=>{if(visible&&hydrated&&online)void readConfig();},[visible,hydrated,online,readConfig]);

  const readHistory=useCallback(async(kind:HistoryKind)=>{
    if(!online)return;
    historyRequests.current[kind]?.abort();
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),12000);
    historyRequests.current[kind]=controller;
    setHistoryErrors(current=>({...current,[kind]:''}));
    try{
      if(kind==='imports'){
        const result=await api<{imports:HistoryRow[]}>('/api/voice-import/imports?view=summary',{signal:controller.signal});
        if(!Array.isArray(result.imports))throw new Error('Incomplete history');
        if(mounted.current&&historyRequests.current[kind]===controller){const current=activeRef.current;setRecent(current?[current,...result.imports.filter(row=>row.id!==current.id)]:result.imports);}
      }else{
        const result=await api<{sources:ImportSource[]}>('/api/voice-import/sources',{signal:controller.signal});
        if(!Array.isArray(result.sources))throw new Error('Incomplete source list');
        if(mounted.current&&historyRequests.current[kind]===controller)setSources(result.sources);
      }
    }catch{
      if(mounted.current&&historyRequests.current[kind]===controller)setHistoryErrors(current=>({...current,[kind]:kind==='imports'?'Saved import history is unavailable.':'Previously inspected recordings are unavailable.'}));
    }finally{clearTimeout(timer);}
  },[online]);
  useEffect(()=>{
    if(!visible||!hydrated||!online)return;
    void readHistory('imports');void readHistory('sources');
    return()=>{for(const controller of Object.values(historyRequests.current))controller?.abort();historyRequests.current={};};
  },[visible,hydrated,online,readHistory]);
  useEffect(()=>{
    const id=restored.current?.installerId;if(!hydrated||!online||!id)return;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);
    void api<Job>(`/api/jobs/${encodeURIComponent(id)}`,{signal:controller.signal}).then(job=>{if(!controller.signal.aborted)setInstallJob(job);}).catch(()=>{}).finally(()=>clearTimeout(timer));
    return()=>{clearTimeout(timer);controller.abort();};
  },[hydrated,online]);

  function selectSource(next:ImportSource){
    const bounds=importAudioBounds(next),offset=Math.max(bounds.start,next.suggested_start??0);
    if(next.kind==='upload'){
      if(filePicker.current)filePicker.current.value='';
      delete inactiveSources.current.upload;
    }
    setMode(next.kind);setUrl(next.kind==='youtube'?(next.url??''):'');setFile(null);setSource(next);
    setStart(String(offset));setEnd(String(Math.min(bounds.end,offset+90)));setStartReceipt(null);
  }
  function changeTrack(next:ImportSource){
    setSource(next);setStartReceipt(null);
    if(!source)return;
    const limit=importAudioBounds(next);
    if(source.audio_track===next.audio_track&&bounds.start===limit.start&&bounds.end===limit.end)return;
    let nextStart=Math.max(limit.start,from),nextEnd=Math.min(limit.end,to);
    if(!Number.isFinite(nextStart)||!Number.isFinite(nextEnd)||nextEnd-nextStart<.3){nextStart=limit.start;nextEnd=Math.min(limit.end,nextStart+90);}
    if(nextStart!==from||nextEnd!==to){setStart(String(nextStart));setEnd(String(nextEnd));setNotice('The range was adjusted to the audio available on this track.');}
  }
  function switchSource(kind:ImportSource['kind']){
    setChosenMode(kind);
    if(kind===mode)return;
    inactiveSources.current[mode]={url,file,source,start,end,receipt:startReceipt};
    const next=inactiveSources.current[kind];
    delete inactiveSources.current[kind];
    setLinkTouched(false);setMode(kind);setUrl(next?.url??'');setFile(next?.file??null);
    setSource(next?.source??null);setStart(next?.start??'0');setEnd(next?.end??'90');
    setStartReceipt(next?.receipt??null);setError('');setNotice('');
  }
  function accept(value:VoiceImport,replace=true){
    inactiveSources.current={};
    const row=completeImport(value);if(activeRef.current?.id!==row.id){if(restored.current?.id!==row.id)explicitDefaultLanguages.current={};setReviewAfterSave(false);setPreviewQuality('quick');setAcceptAutomated(false);setPublication(null);setPublicationError('');setFocusedCandidateId('');setSpeakerKept('');setFullResultsOpen(false);setRetainedResultsOpen(false);}setActive(row);setRemembered(row.id);setBase(reviewOf(row));setRecent(current=>[row,...current.filter(item=>item.id!==row.id)].slice(0,40));setSources(current=>current.map(item=>item.id===row.source_id?{...item,in_use:true}:item));
    if(replace)setDraft(reviewOf(row));
    if(row.source){setSource(row.source);setMode(row.source.kind);setUrl(row.source.kind==='youtube'?(row.source.url??''):'');setFile(null);if(row.source.duration>0&&(row.duration??0)>0){setStart(String(row.source_offset));setEnd(String(Math.min(row.source.duration,row.source_offset+row.duration!)));}}
    if(row.published?.profiles.length&&!busyImport(row))setPublication(row.published);
    const pending=publishRequest??restored.current?.publishRequest;
    if(pending&&(row.publication?.request_id===pending||row.publication?.batches?.some(batch=>batch.request_id===pending))){
      setPublishUnconfirmed(false);setPublishRequest(null);setPublishBody(null);
    }
    if(!busyImport(row))setNotice(current=>current==='Your recording is being prepared automatically. You can follow each stage below.'?'':current);
    setProfileNames(current=>Object.fromEntries(row.personas.map(persona=>[persona.id,current[persona.id]??persona.name])));
    setDefaultLanguages(current=>Object.fromEntries(row.personas.map(persona=>{const available=row.candidates.filter(item=>item.persona_id===persona.id&&item.selected&&item.language_id&&!['unknown','mixed','auto'].includes(item.language_id)).map(item=>item.language_id!);const everyday=row.candidates.find(item=>item.persona_id===persona.id&&item.selected&&item.language_id&&available.includes(item.language_id)&&isEverydayReference(item,row.assessment));return [persona.id,available.includes(explicitDefaultLanguages.current[persona.id])?explicitDefaultLanguages.current[persona.id]:everyday?.language_id??(available.includes(current[persona.id])?current[persona.id]:available[0])??''];}))); 
  }
  async function loadImport(identifier:string,keepDraft=false){
    if(!online||working)return;if(publishUnconfirmed&&identifier!==(activeRef.current?.id??remembered)){setError('Check the earlier voice creation request before opening another import. Your submitted choices are kept.');return;}setWorking('refresh');setError('');setPollError('');const controller=new AbortController();operation.current=controller;const timer=setTimeout(()=>controller.abort(),12000);
    try{const row=completeImport(await api<VoiceImport>(`/api/voice-import/imports/${encodeURIComponent(identifier)}`,{signal:controller.signal}));if(!mounted.current||controller.signal.aborted)return;
      const cached=restored.current;if(keepDraft&&cached?.id===row.id&&storedReview(cached.review)){accept(row,false);
        const saved=savedCandidateIds(row), current=reviewOf(row), savedRows=new Map(current.candidates.filter(c=>saved.has(c.id)).map(c=>[c.id,c]));
        const resumed={...cached.review,candidates:cached.review.candidates.map(c=>savedRows.get(c.id)??c)};
        setDraft(resumed);
        const unpublishedChanges=!sameReview(resumed,current);
        const pending=cached.publishRequest&&!row.publication?.batches?.some(b=>b.request_id===cached.publishRequest)&&row.publication?.request_id!==cached.publishRequest;
        if(row.publication&&(pending||unpublishedChanges))setReviewAfterSave(true);
        if(resumed.revision!==row.revision)setNotice('This saved import has changed since your browser draft. Your edits are kept; compare or discard the draft before saving.');
        else if(unpublishedChanges)setNotice('Your unfinished review draft was restored. Save it before creating voices.');
        restored.current=null;}
      else{if(activeRef.current?.id!==row.id){setProfileNames({});setDefaultLanguages({});}accept(row);setNotice('Saved import reopened.');}
    }catch(failure){if(mounted.current)setError(controller.signal.aborted?'Heart did not return this import. Retry to recover; your draft is kept.':problem(failure));}
    finally{clearTimeout(timer);operation.current=null;if(mounted.current)setWorking('');}
  }
  useEffect(()=>{if(visible&&online&&hydrated&&remembered&&!active&&!working&&restoreAttempt.current!==remembered){restoreAttempt.current=remembered;void loadImport(remembered,true);}},[visible,online,hydrated,remembered,active,working]);
  useEffect(()=>{requestedFocus.current='';},[requestedImport,visible]);
  useEffect(()=>{
    if(!visible||!requestedImport||active?.id!==requestedImport.import_id||dirty||!requestedImport.persona_id)return;
    const key=JSON.stringify(requestedImport),anchor=completionAnchor(requestedImport.persona_id,requestedImport.language_id);if(requestedFocus.current===key)return;
    let frame=requestAnimationFrame(()=>{frame=requestAnimationFrame(()=>{const target=document.getElementById(anchor);if(target&&panel.current?.contains(target)&&!target.closest('[hidden]')){requestedFocus.current=key;target.scrollIntoView({block:'start'});target.focus({preventScroll:true});}});});
    return()=>cancelAnimationFrame(frame);
  },[visible,requestedImport,active?.id,active?.assessment,dirty]);

  useEffect(()=>{
    if(!visible||!online||!active||!busyImport(active))return;let stopped=false,timer:ReturnType<typeof setTimeout>;
    const update=async()=>{const controller=new AbortController();poll.current=controller;const timeout=setTimeout(()=>controller.abort(),10000);try{const row=completeImport(await api<VoiceImport>(`/api/voice-import/imports/${encodeURIComponent(active.id)}`,{signal:controller.signal}));if(stopped||!mounted.current)return;accept(row);setPollError('');}catch{if(!stopped&&mounted.current)setPollError('Progress could not refresh. Analysis may still be running on Heart. Keep this import open or refresh it to recover.');}finally{clearTimeout(timeout);if(!stopped)timer=setTimeout(()=>void update(),1500);}};
    timer=setTimeout(()=>void update(),1000);return()=>{stopped=true;clearTimeout(timer);poll.current?.abort();};
  },[visible,online,active?.id,active?.status]);
  useEffect(()=>{
    if(!visible||!online||!installJob||!busyJob(installJob))return;let stopped=false,timer:ReturnType<typeof setTimeout>;
    const update=async()=>{const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),10000);try{const row=await api<Job>(`/api/jobs/${encodeURIComponent(installJob.id)}`,{signal:controller.signal});if(stopped||!mounted.current)return;setInstallJob(row);if(!busyJob(row))void readConfig();}catch{if(!stopped)setConfigError('Tool installation status could not refresh. Refresh tools before starting another installation.');}finally{clearTimeout(timeout);if(!stopped)timer=setTimeout(()=>void update(),1800);}};
    timer=setTimeout(()=>void update(),1000);return()=>{stopped=true;clearTimeout(timer);};
  },[visible,online,installJob?.id,installJob?.status,readConfig]);

  useEffect(()=>{
    if(!visible||!online||!active)return;let stopped=false,timer:ReturnType<typeof setTimeout>|undefined,controller:AbortController|undefined;
    const update=async()=>{controller=new AbortController();const timeout=setTimeout(()=>controller?.abort(),10000);try{const result=await api<{events:ImportLogEvent[]}>(`/api/voice-import/imports/${encodeURIComponent(active.id)}/logs`,{signal:controller.signal});if(!stopped){setEvents(Array.isArray(result.events)?result.events:[]);setLogsError('');}}catch{if(!stopped)setLogsError('The activity history could not refresh. The import itself may still be running.');}finally{clearTimeout(timeout);if(!stopped&&busyImport(active))timer=setTimeout(()=>void update(),2500);}};
    setEvents([]);void update();return()=>{stopped=true;if(timer)clearTimeout(timer);controller?.abort();};
  },[visible,online,active?.id,active?.status]);

  useEffect(()=>{if(active&&!busyImport(active)){void readConfig();void readHistory('sources');}},[active?.id,active?.status,readConfig,readHistory]);

  useEffect(()=>{
    const receipt=active?.publication;if(!online||!active||busyImport(active)||!receipt?.profile_ids.length||publication?.request_id===receipt.request_id&&receipt.profile_ids.length===publication.profiles.length)return;
    let stopped=false;const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),12000);setPublicationLoading(true);setPublicationError('');
    void api<Profile[]>('/api/profiles',{signal:controller.signal}).then(rows=>{
      if(stopped)return;const profiles=receipt.profile_ids.map(id=>rows.find(row=>row.id===id));
      if(profiles.some(row=>!row))throw new Error('Some saved voices are no longer in the library. Open Voice library to check them; this import will not create duplicate copies.');
      setPublication({request_id:receipt.request_id,profiles:profiles.map(row=>({id:row!.id,name:row!.name,pending_speaker_references:row!.pending_speaker_references}))});void refreshLibrary();
    }).catch(failure=>{if(!stopped)setPublicationError(controller.signal.aborted?'The voices were saved, but their names could not be loaded in time. Retry loading the result or open Voice library.':problem(failure));}).finally(()=>{clearTimeout(timeout);if(!stopped)setPublicationLoading(false);});
    return()=>{stopped=true;clearTimeout(timeout);controller.abort();};
  },[online,active?.id,active?.status,active?.publication?.request_id,publication?.request_id,publicationRefresh,refreshLibrary]);

  async function mutate<T>(work:Exclude<Work,''>,path:string,body?:unknown,method='POST',timeout=20000):Promise<T|null>{
    if(!online||working)return null;const controller=new AbortController();operation.current=controller;setWorking(work);setError('');setNotice('');const timer=setTimeout(()=>controller.abort(),timeout);
    try{return await api<T>(path,{method,signal:controller.signal,...(body===undefined?{}:{body:body instanceof FormData?body:JSON.stringify(body)})});}
    catch(failure){if(mounted.current){const uncertain=controller.signal.aborted||failure instanceof TypeError||failure instanceof SyntaxError||problem(failure).includes('unreachable');if(work==='publish'){setPublishUnconfirmed(uncertain);if(!uncertain){setPublishRequest(null);setPublishBody(null);}}setError(controller.signal.aborted?(work==='preview'?'Private test stopped. Your selected reference and words are kept.':'Heart did not confirm this action in time. Your draft is kept. Refresh the import before retrying.'):problem(failure));}return null;}
    finally{clearTimeout(timer);operation.current=null;if(mounted.current)setWorking('');}
  }
  async function inspect(event?:FormEvent){event?.preventDefault();if(activeRef.current){setError('Choose another range below before replacing this source. Your current review is kept.');return;}const link=youtubeLink(url);if(!link){setError('Paste an HTTPS YouTube video or Shorts link. Playlists and live streams are not supported.');return;}const value=await mutate<ImportSource>('inspect','/api/voice-import/sources/inspect',{url:link},'POST',75000);if(value&&mounted.current){selectSource(value);setSources(current=>[value,...current.filter(item=>item.id!==value.id)]);setNotice((value.audio_tracks?.length??0)>1?'Choose the intended audio track, then listen to check the speaker.':'The source is ready. You can listen before analysing or adjust the range.');}}
  async function upload(event?:FormEvent){event?.preventDefault();if(activeRef.current){setError('Choose another range below before replacing this source. Your current review is kept.');return;}if(!file)return;if(file.size>(config?.limits.max_upload_bytes??268435456)){setError('Choose an audio or video file up to 256 MB.');return;}const form=new FormData();form.append('file',file);const value=await mutate<ImportSource>('upload','/api/voice-import/sources/upload',form,'POST',180000);if(value&&mounted.current){selectSource(value);setSources(current=>[value,...current.filter(item=>item.id!==value.id)]);setNotice('File inspected. Choose the range to analyse. The uploaded original stays in the import library.');}}
  async function beginWorkflow(event?:FormEvent){
    event?.preventDefault();if(activeRef.current||working||!online)return;
    if(!config){setError('Check the local tools before continuing. Retry loading tools above.');return;}
    if(!runtimeReady&&!installConsent){setError('Allow the required local tools to be installed, or choose tools already installed in Analysis preferences.');return;}
    let chosen=source?.kind===mode?source:null,chosenFrom=from,chosenTo=to;
    const link=mode==='youtube'?youtubeLink(url):null;
    if(mode==='youtube'&&!link&&!chosen){setError('Paste an HTTPS YouTube video or Shorts link. Playlists and live streams are not supported.');return;}
    if(mode==='upload'&&file&&!chosen){
      if(!file.size){setError('This file is empty. Choose a recording with sound.');return;}
      if(file.size>config.limits.max_upload_bytes){setError('Choose an audio or video file up to 256 MB.');return;}
      const form=new FormData();form.append('file',file);
      chosen=await mutate<ImportSource>('upload','/api/voice-import/sources/upload',form,'POST',180000);
      if(!chosen||!mounted.current)return;const limit=importAudioBounds(chosen);chosenFrom=limit.start;chosenTo=Math.min(chosenFrom+90,limit.end);setStart(String(chosenFrom));setEnd(String(chosenTo));setSource(chosen);setSources(current=>[chosen!,...current.filter(item=>item.id!==chosen!.id)]);setFile(null);
      if((chosen.audio_tracks?.length??0)>1){setNotice('This recording has multiple audio tracks. Listen to the speaker’s track, then continue.');return;}
    }
    if(mode==='upload'&&!chosen){setError('Choose an audio or video file first.');return;}
    if(chosen&&youtubeTrackNeeded(chosen)){setError('Choose the intended audio track before analysing.');return;}
    if(chosen&&rangeProblem(chosen,String(chosenFrom),String(chosenTo))){setError(rangeProblem(chosen,String(chosenFrom),String(chosenTo))!);return;}
    const track=chosen?.audio_tracks?.find(row=>row.index===(chosen?.audio_track??0));
    const body={...(chosen?{source_id:chosen.id,...(track?.format_id?{audio_format:track.format_id}:{}),...(track?.selection_key?{audio_track_key:track.selection_key}:{}),start:chosenFrom,end:chosenTo,...(chosen.audio_track!=null?{audio_track:chosen.audio_track}:{}),...(chosen.audio_channel?{audio_channel:chosen.audio_channel}:{})}:{url:link}),options,install_missing:!runtimeReady&&installConsent,create_automatically:createAutomatically};
    const signature=JSON.stringify(body),receipt=startReceipt?.signature===signature?startReceipt:{id:uuid(),signature};setStartReceipt(receipt);
    const row=await mutate<VoiceImport>('prepare','/api/voice-import/prepare',{...body,request_id:receipt.id},'POST',45000);
    if(row&&mounted.current){setProfileNames({});setDefaultLanguages({});setPublication(null);setPublishRequest(null);setPublishBody(null);setPublishUnconfirmed(false);setPreview(null);accept(row);setNotice(busyImport(row)?'Your recording is being prepared automatically. You can follow each stage below.':'');requestAnimationFrame(()=>{if(heading.current&&!heading.current.closest('[hidden]')&&(document.activeElement===document.body||panel.current?.contains(document.activeElement)))heading.current.focus({preventScroll:true});});}
  }
  async function saveReview(){if(!active||!draft||!dirty||busyImport(active))return;const changedBounds=draft.candidates.some(row=>{const old=base?.candidates.find(item=>item.id===row.id);return old&&(old.start!==row.start||old.end!==row.end);});const row=await mutate<VoiceImport>('save',`/api/voice-import/imports/${active.id}/review`,importReviewPayload(draft),'PUT');if(row&&mounted.current){accept(row);setPreview(null);setNotice(changedBounds?'New sample boundaries saved. Listen again and confirm the speaker, exact words and language before creating a voice.':'Review saved. Your selected samples are ready for the final voice-creation check.');}}
  function editCandidate(identifier:string,patch:Partial<ImportCandidate>,focus=true){setFocusedCandidateId(focus?identifier:focusedCandidate?.id??'');setAcceptAutomated(false);setDraft(current=>current?{...current,candidates:current.candidates.map(row=>row.id===identifier?{...row,...patch,...(importSpeakerState(row,active?.assessment).required&&(['start','end','variant'] as const).some(key=>key in patch&&patch[key]!==row[key])?{_speaker_evidence_stale:true}:{})}:row)}:current);setPreview(null);setNotice('');setError('');}
  function editPersona(identifier:string,name:string){setDraft(current=>current?{...current,personas:current.personas.map(row=>row.id===identifier?{...row,name}:row)}:current);setProfileNames(current=>({...current,[identifier]:name}));setNotice('');}
  function mergePersona(identifier:string,target:string){if(!target||!draft||identifier===target)return;setAcceptAutomated(false);setDraft({...draft,personas:draft.personas.filter(row=>row.id!==identifier),candidates:draft.candidates.map(row=>row.persona_id===identifier?{...row,persona_id:target,reviewed:false}:row)});setNotice('Speaker groups merged in this draft. Check the assignments and save review.');}
  function splitCandidate(identifier:string){if(!draft)return;setAcceptAutomated(false);const id=`persona_${uuid().slice(0,16)}`;let number=1;while(draft.personas.some(row=>row.name===`Persona ${number}`))number++;const name=`Persona ${number}`;setDraft({...draft,personas:[...draft.personas,{id,name}],candidates:draft.candidates.map(row=>row.id===identifier?{...row,persona_id:id,reviewed:false}:row)});setProfileNames(current=>({...current,[id]:name}));setNotice('This phrase is assigned to a new persona in the draft. Save review when the assignment is correct.');}
  async function queueAction(action:'cancel'|'retry'){if(!active)return;const row=await mutate<VoiceImport>(action,`/api/voice-import/imports/${active.id}/${action}`);if(row&&mounted.current){accept(row);setPreview(null);}}
  async function enhance(identifier:string){if(!active||dirty)return;if(!Number.isFinite(enhanceStrength)||enhanceStrength<6||enhanceStrength>30){setError('Set light-cleanup suppression between 6 and 30 dB in Optional light-cleanup settings.');return;}const row=await mutate<VoiceImport>('enhance',`/api/voice-import/imports/${active.id}/enhance`,{candidate_id:identifier,strength:enhanceStrength});if(row&&mounted.current){accept(row);setPreview(null);}}
  async function makePreview(){
    if(!active||!draft||dirty||!previewReference||!previewModel||!previewText.trim()||previewText.length>500||!importPreviewEligible(previewReference,draft,active.assessment))return;
    const value=await mutate<ImportPreview>('preview',`/api/voice-import/imports/${active.id}/preview`,{
      candidate_id:previewReference.id,text:previewText,
      ...(previewCheckpoint?{checkpoint_id:previewCheckpoint}:{}),
      ...(previewQuality==='voice'?{quality:'voice',default_language:defaultLanguages[previewReference.persona_id??'']||null}:{}),
    },'POST',300000);
    if(value&&mounted.current)setPreview(current=>({...current,[previewQuality]:value}));
  }
  async function publish(){if(!active||!draft||dirty||invalid||!selected.length)return;const body=publishUnconfirmed&&publishBody?publishBody:{request_id:uuid(),revision:draft.revision,selected_ids:selected.map(row=>row.id),profile_names:Object.fromEntries([...new Set(selected.map(row=>row.persona_id!))].map(id=>[id,profileNames[id]??''])),default_languages:Object.fromEntries([...new Set(selected.map(row=>row.persona_id!))].map(id=>[id,defaultLanguages[id]??''])),accept_automated:usingAutomaticChecks,...(publishCheckpoint?{checkpoint_id:publishCheckpoint}:{})};setPublishRequest(body.request_id);setPublishBody(body);const value=await mutate<ImportPublication>('publish',`/api/voice-import/imports/${active.id}/publish`,body,'POST',60000);if(value&&mounted.current){setPublication(current=>({...value,profiles:[...new Map([...(current?.profiles??[]),...value.profiles].map(profile=>[profile.id,profile])).values()]}));setReviewAfterSave(false);setPublishRequest(null);setPublishBody(null);setPublishUnconfirmed(false);setNotice('Your selected recordings are saved to My Voices.');await refreshLibrary();await loadImport(active.id);notify('Imported voices saved. Try a private preview before using them live.');}}
  async function install(modelIds=modelSelection){const chosen=modelIds.filter(id=>config?.runtime.models.some(row=>row.id===id&&!row.ready));const job=await mutate<Job>('install','/api/voice-import/runtime/install',{model_ids:chosen});if(job&&mounted.current){setInstallJob(job);setNotice('Only the selected local analysis tools are being installed. Your speech engine and recordings stay available.');}}

  async function startSourceCleanup(range:{start:number;end:number;request_id:string}){
    if(!active||dirty||working||publishUnconfirmed)return;
    const row=await mutate<VoiceImport>('enhance',`/api/voice-import/imports/${active.id}/recover-cleanup`,{revision:active.revision,...range});
    if(row&&mounted.current){accept(row);setPreview(null);}
  }
  async function cancelInstall(){if(!installJob)return;const job=await mutate<Job>('cancel',`/api/voice-import/runtime/install/${encodeURIComponent(installJob.id)}/cancel`);if(job&&mounted.current)setInstallJob(job);}

  async function removeImport(){
    if(!removeTarget)return;
    const id=removeTarget.id;
    const result=await mutate<{removed:boolean}>('save',`/api/voice-import/imports/${id}`,undefined,'DELETE');
    if(!result?.removed||!mounted.current)return;
    setRecent(current=>current.filter(row=>row.id!==id));
    if(active?.id===id||(!active&&remembered===id)){
      restored.current=null;clearRequestedImport();activeRef.current=null;setActive(null);setDraft(null);setBase(null);setRemembered('');
      setSource(null);setFile(null);setUrl('');setStart('0');setEnd('90');setStartReceipt(null);
      setPreview(null);setPublication(null);setPublicationError('');setReviewAfterSave(false);
      setPublishRequest(null);setPublishBody(null);setPublishUnconfirmed(false);
    }
    setRemoveTarget(null);void readHistory('sources');setNotice('Import workspace removed. Saved voices and reference recordings are kept.');
  }
  async function removeSource(){if(!removeSourceTarget)return;const id=removeSourceTarget.id;const value=await mutate<{removed:boolean}>('save',`/api/voice-import/sources/${id}`,undefined,'DELETE');if(value?.removed&&mounted.current){setSources(current=>current.filter(row=>row.id!==id));if(source?.id===id){setSource(null);setStart('0');setEnd('90');}setRemoveSourceTarget(null);setNotice('Unused inspected source removed. Original files outside Mymio and saved voice recordings are kept.');}}
  async function clearUnusedAnalysis(){
    const result=await mutate<{removed_entries:number}>('save','/api/voice-import/cache/unused',undefined,'DELETE');
    if(result&&mounted.current)setNotice(result.removed_entries?'Unused analysis and transcripts cleared.':'There was no unused analysis to clear.');
  }
  function clearRequestedImport(){
    setRequestedImport(null);requestedFocus.current='';
    const link=new URL(window.location.href);
    if(link.searchParams.has('import')){
      for(const name of ['import','persona','language'])link.searchParams.delete(name);
      window.history.replaceState(window.history.state,'',link);
    }
  }
  function resetImportTarget(retain:'range'|'track'|null){
    if(working||running||publishUnconfirmed)return;if(dirty){setNotice('Save or discard your review changes before choosing another recording.');return;}
    const previous=retain&&source&&source.duration>0?source:null;
    inactiveSources.current={};
    restored.current=null;restoreAttempt.current='';setReviewAfterSave(false);clearRequestedImport();activeRef.current=null;setPollError('');setPublication(null);setPublicationError('');setActive(null);setDraft(null);setBase(null);setRemembered('');setPublishRequest(null);setPublishBody(null);setPublishCheckpoint('');setPreviewCheckpoint('');setAcceptAutomated(false);setSource(previous);setFile(null);setUrl(previous?.kind==='youtube'?(previous.url??''):'');if(previous)setMode(previous.kind);else{setStart('0');setEnd('90');}setStartReceipt(null);setFocusedCandidateId('');setSpeakerKept('');setFullResultsOpen(false);setRetainedResultsOpen(false);setPreview(null);setPreviewCandidate('');setError('');setNotice(previous?'The previous import is saved. Choose a new range or audio track.':'Choose your next recording. The previous import and saved voices are kept.');
    if(previous&&youtubeTrackNeeded(previous)&&retain==='track'){selectSource(previous);setNotice('Choose the intended audio track, then continue.');}
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const section=rangeDetails.current?.closest('section');
      if(!section||section.closest('[hidden]'))return;
      if(previous&&retain==='range'&&rangeDetails.current){rangeDetails.current.open=true;rangeDetails.current.querySelector<HTMLInputElement>('[aria-label="Import start seconds"]')?.focus();}
      else if(previous&&retain==='track')section?.querySelector<HTMLElement>('[aria-label="Source audio"] select')?.focus();
      else section.querySelector<HTMLInputElement>('label:not([hidden]) > input[aria-label="YouTube video link"],label:not([hidden]) > input[aria-label="Import audio or video file"]')?.focus();
    }));
  }
  function newSource(){resetImportTarget(null);}
  function chooseReview(item:ImportReviewItem,action=item.action.code){
    setFocusedCandidateId(item.candidate.id);setSpeakerKept(current=>current===item.candidate.id?current:'');
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      const panel=document.querySelector<HTMLElement>('.voice-import-focused');if(!panel||panel.closest('[hidden]'))return;
      let element:HTMLElement|null=null;
      if(action==='trim_reference'){const options=panel.querySelector<HTMLDetailsElement>('.voice-import-sample-options');if(options)options.open=true;element=panel.querySelector<HTMLElement>(`[aria-label="Start for sample ${item.candidate.id}"]`);}
      else if(action==='edit_transcript')element=panel.querySelector<HTMLElement>(`[aria-label="Transcript for sample ${item.candidate.id}"]`);
      else if(action==='confirm_language')element=panel.querySelector<HTMLElement>(`[aria-label="Language for sample ${item.candidate.id}"]`);
      else if(action==='assign_speaker')element=panel.querySelector<HTMLElement>(`[aria-label="Persona for sample ${item.candidate.id}"]`);
      else if(action==='review_group')element=panel.querySelector<HTMLElement>('.voice-import-speaker-compare h4');
      else if(action==='select_sample')element=panel.querySelector<HTMLElement>(`[aria-label="Select sample ${item.candidate.id}"]`);
      element??=panel.querySelector<HTMLElement>('article');if(element){element.tabIndex=element.tabIndex<0?-1:element.tabIndex;element.scrollIntoView({block:'start'});element.focus({preventScroll:true});}
    }));
  }
  function focusReview(){if(reviewQueue[0])chooseReview(reviewQueue[0]);}
  function focusCreation(){const element=panel.current?.querySelector<HTMLElement>('#create-imported-voices h4');if(element&&!element.closest('[hidden]')){element.scrollIntoView({block:'start'});element.focus({preventScroll:true});}}
  function openPrivateTest(identifier?:string){
    if(!active||!draft)return;const reference=draft.candidates.find(row=>row.id===identifier&&importPreviewEligible(row,draft,active.assessment))??draft.candidates.find(row=>importPreviewEligible(row,draft,active.assessment));if(!reference)return;
    if(reference.id!==previewCandidate)setPreview(null);
    setPreviewCandidate(reference.id);setPreviewText(current=>importPreviewPrompt(current,reference.language_id));
    const details=document.querySelector<HTMLDetailsElement>('.voice-import-preview');if(details){details.open=true;details.scrollIntoView({block:'start'});details.querySelector<HTMLElement>('summary')?.focus({preventScroll:true});}
  }
  async function chooseCheckedSample(identifier:string){
    if(!active||!draft||working||dirty||savedCandidates.has(identifier))return;const candidate=draft.candidates.find(row=>row.id===identifier);if(!candidate?.reviewed)return;
    const next={...draft,candidates:draft.candidates.map(row=>row.id===identifier?{...row,selected:true}:row)};
    if(importPublicationProblem({...candidate,selected:true},next,active.assessment,false)){const item=reviewQueue.find(row=>row.candidate.id===identifier);if(item)chooseReview(item);return;}
    setDraft(next);setAcceptAutomated(false);const row=await mutate<VoiceImport>('save',`/api/voice-import/imports/${active.id}/review`,importReviewPayload(next),'PUT');
    if(row&&mounted.current){accept(row);setNotice('Your checked reference is selected. Name the voice and finish creating it below.');requestAnimationFrame(()=>requestAnimationFrame(focusCreation));}
  }
  function outcomeAction(action:ImportNextAction){
    if(action.code==='save_review'){void saveReview();return;}
    if(action.code==='choose_everyday'){const item=preferredEveryday??reviewQueue.find(row=>row.candidate.id===action.candidate_id)??reviewQueue[0];if(item)chooseReview(item,'select_sample');return;}
    if(action.code==='select_sample'&&action.candidate_id){void chooseCheckedSample(action.candidate_id);return;}
    if(action.code==='use_other_source'){newSource();return;}
    if(action.code==='retry_import'){void queueAction('retry');return;}
    if(action.code==='create_voice'&&selected.length){focusCreation();return;}
    if(action.code==='test_voice'){openPrivateTest(action.candidate_id??undefined);return;}
    const item=reviewQueue.find(row=>row.candidate.id===action.candidate_id)??reviewQueue[0];if(item)chooseReview(item,action.code);
  }
  const groups=useMemo(()=>draft?groupedCandidates(draft):[],[draft]);
  const priorityGroups=groups.filter(group=>group.languages.some(language=>language.candidates.some(candidate=>candidate.selected||active?.assessment?.ready_to_test_ids.includes(candidate.id))));
  const fragmentGroups=groups.filter(group=>!priorityGroups.includes(group));
  const reviewQueue=useMemo(()=>active&&draft?importReviewQueue(active,draft):[],[active,draft]);
  const vocalFollowUp=reviewQueue.find(item=>item.candidate.vocal_reference);
  const hasDelivery=Boolean(active?.assessment?.delivery_scenes||active?.assessment?.candidates?.some(row=>row.delivery_suggestion)||active?.events?.some(row=>row.kind==='crowd'&&row.status==='mixed'));
  const preferredEveryday=reviewQueue.find(item=>importDelivery(item.candidate,active?.assessment)?.kind==='everyday'&&isEverydayReference(item.candidate,active?.assessment));
  const editedCandidate=dirty&&focusedCandidateId?draft?.candidates.find(row=>row.id===focusedCandidateId):null;
  const focusedItem=reviewQueue.find(row=>row.candidate.id===focusedCandidateId)??(editedCandidate&&active&&draft?importDraftReviewItem(active,draft,editedCandidate):null)??preferredEveryday??reviewQueue[0]??null;
  const focusedCandidate=focusedItem?.candidate??null;
  const focusedIssues=focusedCandidate&&active?importCandidateIssues(active,focusedCandidate):[];
  const comparison=active&&focusedCandidate&&!focusedItem?.manualReady&&focusedIssues.some(issue=>issue.action==='review_group')?importSpeakerComparison(active,focusedCandidate):null;
  const displayedIssues=focusedItem?.manualReady?[]:speakerKept===focusedCandidate?.id?focusedIssues.filter(issue=>issue.action!=='review_group'):focusedIssues;
  const checkedUnselected=draft?reviewQueue.find(item=>item.candidate.reviewed&&!item.candidate.selected&&importPublicationProblem({...item.candidate,selected:true},draft,active?.assessment,false)===null):undefined;
  const outcomeOverride:ImportNextAction|undefined=checkedUnselected&&!selected.length?{code:'select_sample',message:'Choose Use this sample for the recording you checked, then save the selection.',candidate_id:checkedUnselected.candidate.id}:speakerKept===focusedCandidate?.id?{code:displayedIssues[0]?.action??'confirm_review',message:displayedIssues[0]?.message??'Keep the groups separate, then listen and confirm this reference.',candidate_id:focusedCandidate?.id}:undefined;
  const remainingGroups=useMemo(()=>draft?groupedCandidates({...draft,candidates:draft.candidates.filter(row=>row.id!==focusedCandidate?.id)}):[],[draft,focusedCandidate?.id]);
  function renderGroups(items:typeof groups){if(!active||!draft)return null;return items.map(group=><section className="voice-import-persona" key={group.persona.id} aria-label={`Imported ${group.persona.name}`}><div className="voice-import-persona-heading"><UserRound size={20}/><label>Persona name<input aria-label={`Name for ${group.persona.id}`} maxLength={80} value={group.persona.name} disabled={locked||group.persona.id==='mixed-unassigned'} onChange={event=>editPersona(group.persona.id,event.target.value)}/></label>{group.persona.id!=='mixed-unassigned'&&draft.personas.length>1&&<label>Merge into<select aria-label={`Merge ${group.persona.id} into`} value="" disabled={locked} onChange={event=>mergePersona(group.persona.id,event.target.value)}><option value="">Keep separate</option>{draft.personas.filter(row=>row.id!==group.persona.id).map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>}</div>{group.languages.map(language=><div className="voice-import-language" key={language.id}><h5><Languages size={15}/>{language.name} <span>{language.candidates.length} {language.candidates.length===1?'sample':'samples'}</span></h5>{language.candidates.map(candidate=><CandidateEditor key={candidate.id} candidate={candidate} active={active} personas={draft.personas} locked={locked||savedCandidates.has(candidate.id)} dirty={dirty} enhancementReady={Boolean(config?.runtime.models.some(row=>row.optional&&row.ready&&/enhance|dpdf|cleanup/i.test(`${row.id} ${row.name}`)))} onChange={patch=>editCandidate(candidate.id,patch,false)} onSplit={()=>splitCandidate(candidate.id)} onEnhance={()=>void enhance(candidate.id)}/>)}</div>)}</section>);}
  const requiredMissing=config?.runtime.models.filter(model=>requiredImportModelIds(options.asr_model).includes(model.id)&&!model.ready)??[];
  const cleanupTool=config?.runtime.models.find(model=>model.id==='dpdfnet');
  const cleanupAvailable=active?.status==='complete'&&active.candidates.length===0&&!active.source_cleanup&&(active.duration??0)>=1
    && (active.source?.kind!=='youtube'||!active.source_offset||active.acquisition?.strategy==='whole-short-audio'
      ||['source-zero','source-pts'].includes(active.acquisition?.range_origin??''));
  const parsedLink=mode==='youtube'?youtubeLink(url):null;
  const invalidLink=mode==='youtube'&&!source&&Boolean(url.trim())&&!parsedLink;
  const fileIssue=mode==='upload'&&!source&&file?file.size===0?'This file is empty. Choose a recording with sound.':config&&file.size>config.limits.max_upload_bytes?`Choose an audio or video file up to ${bytes(config.limits.max_upload_bytes)}.`:null:null;
  const needsAudioTrack=youtubeTrackNeeded(source);
  const stoppedForTrack=active?.failure?.reason_code==='source_track_selection_required';
  const canBegin=online&&hydrated&&Boolean(config)&&!working&&!runtimeInstalling&&!needsAudioTrack&&(runtimeReady||installConsent)&&(mode==='youtube'?Boolean(parsedLink||source?.kind==='youtube'):Boolean((file&&!fileIssue)||source?.kind==='upload'))&&(!source||!rangeIssue);
  const selectedTrack=needsAudioTrack?undefined:source?.audio_tracks?.find(row=>row.index===(source.audio_track??0));
  const voicesSaved=hasSavedPublication&&!reviewAfterSave;
  const readyToCreate=active?.status==='complete'&&selected.length>0&&!dirty&&!invalid;
  const guideStep=voicesSaved||working==='publish'||publishUnconfirmed||readyToCreate?3
    :active?.status==='complete'?2:active||working==='start'||working==='retry'?1:0;
  const sourceProblem=Boolean((linkTouched&&invalidLink)||fileIssue||(source&&rangeIssue)||configError);
  const importStopped=active?.status==='failed'||active?.status==='cancelled';
  const guideState=voicesSaved?'done':!online||pollError||publishUnconfirmed||importStopped||guideStep===0&&sourceProblem?'blocked'
    :running||runtimeInstalling||Boolean(working)||loading?'working':'ready';
  const linkedOffset=mode==='youtube'&&!source?linkedImportStart(url):0;
  const selectionName=source?.title||(mode==='upload'?file?.name:url.trim());
  const selectionRange=source&&!rangeIssue?`${importTime(from)} → ${importTime(to)}`:null;
  const selectionAudio=[selectedTrack?`Track ${selectedTrack.index+1}${selectedTrack.title?' · '+selectedTrack.title:''}`:null,source?.audio_channel==='center'?'Centre dialogue':source?.audio_channel?`${source.audio_channel==='left'?'Left':'Right'} microphone`:null].filter(Boolean).join(' · ');
  const jobPanel=active?<section className="voice-import-job" aria-label="Voice import analysis"><div className="section-row"><h4>{running?'Analysing your recording':active.status==='complete'?'Analysis complete':active.status==='failed'?(stoppedForTrack?'Choose the source audio':'Analysis needs attention'):active.status==='cancelled'?'Analysis cancelled':active.stage}</h4><span className="tag subtle">{importStageName(active.stage)}</span></div><p role="status">{active.message}</p>{running&&<><progress max={100} value={active.progress??undefined} aria-label="Voice import analysis progress"/><p className="voice-import-help">{active.progress_completed!=null&&active.progress_total!=null&&active.progress_total>0?`${active.progress_completed} of ${active.progress_total} processed · `:''}{active.progress==null?'This step does not have a reliable percentage yet.':`${Math.round(active.progress)}% of this step complete · ${Math.round(100-active.progress)}% of this step remaining`}{active.eta_seconds!=null?` · estimated ${Math.ceil(active.eta_seconds)} seconds remaining for this step`:' · Time remaining is not available yet. This refers to the current step.'}</p></>}{pollError&&<p role="alert">{pollError}</p>}{active.error&&<div className="notice error-text" role="alert"><strong>What stopped this import</strong><p>{active.error}</p><small>Your source is kept. Retry below, or choose another range. Download the diagnostic report in Import activity for the stage history.</small></div>}<div className="voice-import-inline-actions">{running?<button type="button" className="button small" disabled={!online||Boolean(working)||active.status==='cancelling'} onClick={()=>void queueAction('cancel')}><Square size={14}/>{active.status==='cancelling'?'Stopping safely…':'Cancel analysis'}</button>:stoppedForTrack?<button type="button" className="button primary small" disabled={Boolean(working)||dirty||publishUnconfirmed} onClick={()=>resetImportTarget('track')}>Choose audio track<ArrowRight size={14}/></button>:['failed','cancelled'].includes(active.status)?<button type="button" className="button small" disabled={!online||Boolean(working)} onClick={()=>void queueAction('retry')}><RefreshCw size={14}/>Retry this import</button>:null}<button type="button" className="text-button" disabled={!online||Boolean(working)} onClick={()=>void loadImport(active.id)}><RefreshCw size={14}/>Refresh saved import</button>{!running&&!stoppedForTrack&&<button type="button" className="text-button" disabled={Boolean(working)||dirty||publishUnconfirmed} onClick={()=>resetImportTarget('range')}><ArrowLeft size={14}/>Choose another range</button>}</div>{active.warnings?.length>0&&<ul className="voice-import-reasons">{active.warnings.map((reason,index)=><li key={index}>{reason}</li>)}</ul>}</section>:null;
  const toolsPanel=<details className="voice-import-tools"><summary><ShieldCheck size={16}/>Local analysis tools<span>{runtimeReady?'Ready on this computer':runtimeInstalling?'Installing selected tools':'Check or install selected tools'}</span></summary><div><p className="voice-import-help">Audio analysis runs locally after these tools are installed. No cloud transcription is used. Optional tools are downloaded only when you choose them.</p>{runtimeReady&&config&&config.runtime.issues.length>0&&<p className="voice-import-help">The selected analysis model is ready. Other recommended tools may still be missing:</p>}{config&&config.runtime.issues.length>0&&<ul className="voice-import-reasons">{config.runtime.issues.map((reason,index)=><li key={index}>{reason}</li>)}</ul>}
          <div className="voice-import-model-list">{config?.runtime.models.map(model=><label key={model.id} className="voice-import-model"><input type="checkbox" aria-label={`Select ${model.name} for installation`} disabled={model.ready||runtimeInstalling||Boolean(working)||running} checked={model.ready||modelSelection.includes(model.id)} onChange={event=>setModelSelection(current=>event.target.checked?[...current,model.id]:current.filter(id=>id!==model.id))}/><span><strong>{model.name}</strong><small>{model.description}</small><small>{model.ready?'Installed':bytes(model.bytes??model.size_bytes)} · {requiredImportModelIds(options.asr_model).includes(model.id)?'Required for selected analysis':'Optional'}{model.license?` · ${model.license}`:''}</small>{model.reason&&<small>{model.reason}</small>}{model.source_url&&<a className="text-button" href={model.source_url} target="_blank" rel="noreferrer">Model source and license</a>}</span><span className={`tag ${model.ready?'success':'subtle'}`}>{model.ready?'READY':'NOT INSTALLED'}</span></label>)}</div>
          {installJob&&<div className="voice-import-operation" role="status"><strong>Local tool installation</strong><p>{installJob.message}</p><progress max={100} value={installJob.progress??undefined} aria-label="Import tool installation progress"/><small>{installJob.progress==null?'Waiting for measurable download progress':`${Math.round(installJob.progress)}% complete`}{installJob.eta_seconds!=null?` · about ${Math.ceil(installJob.eta_seconds)} seconds remaining`:''}</small>{busyJob(installJob)&&<button type="button" className="button small" disabled={Boolean(working)} onClick={()=>void cancelInstall()}><Square size={13}/>Cancel installation</button>}</div>}
          <div className="voice-import-inline-actions"><button type="button" className="button small" disabled={!online||Boolean(working)||runtimeInstalling||running||Boolean((config?.runtime.packages_ready??config?.runtime.ready))&&!modelSelection.some(id=>config?.runtime.models.some(model=>model.id===id&&!model.ready))} onClick={()=>void install()}><Download size={14}/>Install selected tools</button><button type="button" className="text-button" disabled={!online||loading||Boolean(working)} onClick={()=>void readConfig()}><RefreshCw size={14}/>Refresh tools</button></div>{!config&&<p>Connect Heart and refresh to list the available local tools.</p>}
        </div></details>;
  const sourceEvidence=active?.status==='complete'?<> {active.assessment&&<details className="voice-import-checks"><summary>What was checked automatically</summary><ul>{active.assessment.checks.map(check=><li key={check.id} className={check.passed?'check-passed':'check-needs-attention'}>{check.passed?<CheckCircle2 size={15}/>:<ShieldCheck size={15}/>}<span>{check.message}</span></li>)}</ul>{active.assessment.reasons?.length>0&&<ul className="voice-import-reasons">{active.assessment.reasons.map((reason,index)=><li key={index}>{reason}</li>)}</ul>}<p className="voice-import-help">Technical checks do not replace listening to the speaker and checking the transcript. Your original recording remains unchanged.</p></details>}
          <details className="voice-import-source-evidence"><summary>Original recording, timeline and analysis evidence</summary><ImportTimeline value={active}/>
          {<div className="voice-import-master"><h4>{active.source_cleanup?'Cleaned audio used for analysis':'Original imported audio'}</h4><audio controls preload="none" src={mediaUrl(active.master_url??`/api/voice-import/imports/${active.id}/audio?kind=master`)} aria-label={active.source_cleanup?"Cleaned audio used for analysis":"Original imported audio"} onPlay={event=>soloAudio(event.currentTarget)}/><p className="voice-import-help">{active.source_cleanup?'The cleaned range keeps the original source timestamps.':'Source timestamps refer to the video or recording. The imported audio shows times relative to the selected range.'}</p></div>}</details> </>:null;
  const adjustRange=Boolean(source&&rangeIssue);
  const startPanel=!active&&<div className="voice-import-start-panel">
          <label className="voice-import-automatic"><span className="check-label"><input type="checkbox" aria-describedby="voice-import-vocal-help" checked={options.reference_seconds>10} disabled={!hydrated||Boolean(working)} onChange={event=>setOptions(current=>({...current,reference_seconds:event.target.checked?20:defaultImportOptions.reference_seconds}))}/>Find a longer take for vocal swaps</span><small id="voice-import-vocal-help">Looks for 12–25 seconds of continuous, clear speech from one person, alongside the usual short takes. You review longer takes before saving.</small></label>
          <label className="voice-import-automatic"><span className="check-label"><input type="checkbox" aria-label="Automatically save voices that pass technical checks" aria-describedby="voice-import-automatic-help" checked={createAutomatically} disabled={!hydrated||Boolean(working)} onChange={event=>setCreateAutomatically(event.target.checked)}/>Automatically save voices that pass technical checks</span><small id="voice-import-automatic-help">Turn this off to listen to every suggested voice before saving.</small></label>
          {!runtimeReady&&config&&<div className="voice-import-install-consent"><h3>Set up local analysis once</h3><p>Required: {requiredMissing.map(model=>model.name).join(', ')||'local analysis packages'}{requiredMissing.length?` (${bytes(requiredMissing.reduce((total,model)=>total+(model.bytes??model.size_bytes??0),0))})`:''}. Your audio stays on this computer.</p><label className="check-label"><input type="checkbox" checked={installConsent} disabled={Boolean(working)||runtimeInstalling} onChange={event=>setInstallConsent(event.target.checked)}/>Install the required tools and continue</label><small>Optional models are not downloaded by this action.</small></div>}
          {selectionName&&<div aria-label="Selected import target" className="voice-import-target"><strong>{selectionName}</strong><span>{selectionRange??(source?'Check the selected range':linkedOffset?`Up to 90 seconds from ${importTime(linkedOffset)}`:'First 90 seconds or the whole recording if shorter')}{selectionAudio&&` · ${selectionAudio}`}</span></div>}
          {!rangeIssue&&duration>90&&<p className="notice" role="status">This longer clip may take considerably longer to analyse on your computer.</p>}
          <div className="voice-import-next"><p id="voice-import-next-help">{working==='upload'?'Saving and inspecting your file...':working==='prepare'?'Starting your guided import...':loading?'Checking the local analysis tools...':needsAudioTrack?'Choose the intended audio track above.':source&&rangeIssue?rangeIssue:runtimeInstalling?'Wait for the selected tools to finish installing.':!source&&mode==='youtube'&&!parsedLink?'Paste one video or Shorts link to continue.':!source&&mode==='upload'&&(!file||fileIssue)?fileIssue||'Choose a recording to continue.':runtimeReady?'Mymio will find speech and group samples by speaker.':'Allow the required tools above to continue.'}</p><button type="submit" form="voice-import-start" aria-describedby="voice-import-next-help" className="button primary" disabled={!canBegin}>{working?<LoaderCircle size={16} className="spin"/>:<Sparkles size={16}/>} {runtimeReady?createAutomatically?'Find and create voices':'Find voice samples':createAutomatically?'Install tools, find and create voices':'Install tools and find samples'}<ArrowRight size={15}/></button></div>
  </div>;
  const progressGuide=<ProcessGuide compact label="Voice import progress" current={guideStep} state={guideState} steps={[
        {icon:Video,label:'Choose a recording',detail:working==='upload'?'Mymio is reading your file.':runtimeInstalling?'Installing the tools to analyse your recording.':'Paste one YouTube link or choose an audio or video file.'},
        {icon:Scissors,label:'Find voice samples',detail:importStopped?'Retry this import or choose a different range below.':running&&!pollError&&online?importStageName(active!.stage):'Mymio finds clear speech and groups it by speaker.'},
        {icon:ShieldCheck,label:'Check results',detail:createAutomatically?'Mymio checks the clips. Listen to any that need your review.':'Listen, check the words and choose which clips to keep.'},
        {icon:UserRound,label:'Create voices',detail:voicesSaved?'Open your saved voice in My Voices to try a private test.':publishUnconfirmed?'Check the previous save before trying again.':createAutomatically?'Clips that pass automatic checks can become voices.':'Save your chosen clips as voices in My Voices.'}
      ]}/>;
  return <div className="voice-import-page" hidden={!visible}>
    <section ref={panel} className="panel voice-import-entry" id="create-voices-from-video" data-import-kind={mode} data-guide-choice={chosenMode===mode?mode:undefined} aria-labelledby="voice-import-title">
    <div className="panel-content voice-import-workspace">
      <header className="voice-import-heading"><h2 id="voice-import-title" ref={heading} tabIndex={-1}>Create voices from media</h2>
        {!active&&<p>Choose a video or recording you have permission to use. Mymio finds clear speech for each speaker and saves the voices in My Voices.</p>}</header>
      {active&&progressGuide}

      {!online&&<p className="notice" role="status">Heart is offline. Your import draft stays here. Start Mymio from its desktop launcher, then refresh the import.</p>}
      {storageError&&<p className="notice error-text" role="alert">{storageError}</p>}{error&&<p className="notice error-text" role="alert">{error}</p>}{notice&&<p className="notice" role="status">{notice}</p>}
      {configError&&<p className="notice error-text" role="alert">{configError} <button type="button" className="text-button" disabled={!online||loading} onClick={()=>void readConfig()}>Retry loading tools</button></p>}
      {loading&&<p role="status">Checking local import tools…</p>}
      {active?.status==='complete'&&active.source?.audio_tracks?.some(t=>t.index>0||t.channels===2||Boolean(t.channels_available?.length))&&<button type="button" className="button small"
        disabled={Boolean(working)||dirty||publishUnconfirmed} onClick={()=>resetImportTarget('track')}>Try another track or microphone</button>}
      {active?.source?.kind==='youtube'&&active.source_offset>0&&active.acquisition?.strategy!=='whole-short-audio'&&!['source-zero','source-pts'].includes(active.acquisition?.range_origin??'')&&<p className="notice">This older import has unverified video timing. Listen to the original video at the labelled time before reusing the reference.</p>}
      {active?.status==='complete'&&<PassageRecovery record={active} disabled={!online||dirty||Boolean(working)||publishUnconfirmed}
        onSaved={row=>{if(activeRef.current?.id===row.id){accept(row);setFullResultsOpen(true);setFocusedCandidateId(row.candidates.at(-1)?.id??'');}}}/>}
      {requestedImport&&active?.id!==requestedImport.import_id&&<aside className="voice-extraction-source-link" aria-label="Requested voice source"><p>This voice comes from another saved import. Your current review draft is kept. Save or discard any edits before opening that source.</p><button type="button" className="button small" disabled={!hydrated||!online||Boolean(working)||dirty||running||publishUnconfirmed||!active&&Boolean(remembered)} onClick={()=>void loadImport(requestedImport.import_id)}>Open voice source<ArrowRight size={13}/></button></aside>}
      {active?.status==='complete'&&draft&&<VoiceImportOutcome record={active} review={draft} publication={publication} queue={reviewQueue} dirty={dirty} automaticAllowed={automatedAllowed} invalid={invalid} actionOverride={outcomeOverride} continueLabel={vocalFollowUp?'Review longer vocal take':undefined} onContinue={hasSavedPublication&&!reviewAfterSave&&savedCandidates.size>0&&reviewQueue.length?()=>{setReviewAfterSave(true);chooseReview(vocalFollowUp??reviewQueue[0]);}:undefined} busy={Boolean(working)||running||publishUnconfirmed} onAction={outcomeAction} onNewSource={newSource}/>}
      {active&&cleanupAvailable&&cleanupTool&&<SourceCleanupControl key={active.id} record={active}
        busy={!online||dirty||Boolean(working)||publishUnconfirmed} toolReady={cleanupTool.ready} installing={runtimeInstalling}
        toolSize={bytes(cleanupTool.bytes??cleanupTool.size_bytes)} onInstall={()=>void install(['dpdfnet'])}
        onStart={range=>void startSourceCleanup(range)} onPlay={soloAudio}/>}
      {active?.source_cleanup&&!running&&<SourceCleanupComparison record={active}
        busy={!online||Boolean(working)||dirty||publishUnconfirmed} onOriginal={()=>void loadImport(active.source_cleanup!.parent_import_id)}
        onPlay={soloAudio}/>}
      {active&&!stoppedForTrack&&['complete','failed','cancelled'].includes(active.status)&&<VoiceImportCompletion record={active} dirty={dirty} busy={Boolean(working)||running||publishUnconfirmed} onAction={outcomeAction}/>}
      {hasSavedPublication&&!publication&&!running&&<section className="voice-import-saved-recovery" aria-label="Saved voice result"><h2>Voices were saved to your library</h2><p role={publicationError?'alert':'status'}>{publicationError||(publicationLoading?'Loading the saved voice names...':'Loading the result of this saved import...')}</p><div className="voice-import-inline-actions"><Link className="button primary" href="/voices/?section=voices">Open My Voices<ArrowRight size={14}/></Link>{publicationError&&<button type="button" className="button small" disabled={publicationLoading} onClick={()=>setPublicationRefresh(current=>current+1)}>Retry loading saved result</button>}</div></section>}
      {publication&&!reviewAfterSave?<>{active&&draft&&hasDelivery&&<VoiceImportDeliveryResults key={active.id} record={active} review={draft} queue={reviewQueue} publication={publication} onAttached={async message=>{if(activeRef.current?.id!==active.id)return;await loadImport(active.id);if(activeRef.current?.id===active.id)setNotice(message);}} onPlay={soloAudio}/>} {active&&draft&&<details className="voice-import-retained" open={retainedResultsOpen} onToggle={event=>setRetainedResultsOpen(event.currentTarget.open)}><summary>View all results and unused speech ({draft.candidates.length} samples)</summary>{retainedResultsOpen&&<><p className="voice-import-help">Only the accepted references were added to your library. Other speech and uncertain fragments are kept here. Saved voices stay unchanged; review their recordings in Voice library if you want to correct them.</p>{active.error&&<p className="notice error-text" role="alert">The voices were saved, but a later check needs attention: {active.error}</p>}<ImportTimeline value={active}/><div className="voice-import-master"><h4>{active.source_cleanup?'Cleaned audio used for analysis':'Original imported audio'}</h4><audio controls preload="none" src={mediaUrl(active.master_url??`/api/voice-import/imports/${active.id}/audio?kind=master`)} aria-label={active.source_cleanup?"Cleaned audio used for analysis":"Original imported audio"} onPlay={event=>soloAudio(event.currentTarget)}/></div><VoiceImportRetainedFragments record={active}/>{renderGroups(priorityGroups)}{fragmentGroups.length>0&&<details className="voice-import-fragments"><summary>Other speaker suggestions and uncertain fragments ({fragmentGroups.length} groups)</summary>{renderGroups(fragmentGroups)}</details>}<div className="voice-import-inline-actions"><ImportMediaExport record={active}/><a className="button small" href={mediaUrl(`/api/voice-import/imports/${active.id}/diagnostics`)} download>Download diagnostic report</a><small>Diagnostics exclude recordings and transcript text.</small></div></>}</details>}</>:<>
        {!active&&<section className="voice-import-source" aria-label="Choose a recording"><p className="voice-import-help">Start with a clear clip of up to 90 seconds. You can select a longer passage in the range options.</p>
          <div className="voice-import-tabs" role="group" aria-label="Import source type"><button type="button" className={`button small ${mode==='youtube'?'primary':''}`} aria-pressed={mode==='youtube'} disabled={Boolean(working)} data-guide-navigation="youtube" onClick={()=>{switchSource('youtube');}}><Video size={14}/>YouTube link</button><button type="button" className={`button small ${mode==='upload'?'primary':''}`} aria-pressed={mode==='upload'} disabled={Boolean(working)} data-guide-navigation="upload" onClick={()=>{switchSource('upload');}}><Upload size={14}/>Upload audio or video</button></div>
          <form id="voice-import-start" onSubmit={event=>void beginWorkflow(event)}>
            {mode==='youtube'&&<label>YouTube video link<input aria-label="YouTube video link" aria-describedby="voice-import-link-help" aria-invalid={linkTouched&&invalidLink||undefined} onBlur={()=>setLinkTouched(true)} type="text" inputMode="url" autoComplete="url" maxLength={2048} placeholder="https://www.youtube.com/watch?v=..." value={url} disabled={!hydrated||Boolean(working)} onChange={event=>{setUrl(event.target.value);setSource(null);setStartReceipt(null);setError('');setNotice('');}}/><small id="voice-import-link-help" aria-live="polite">{linkTouched&&invalidLink?'Open one video or Short and copy its link from Share. Channels, playlists and live streams cannot be imported.':'Paste the share link for one video or Short.'}</small></label>}
            <label hidden={mode!=='upload'}>Audio or video file<input ref={filePicker} aria-label="Import audio or video file" aria-describedby="voice-import-file-help" aria-invalid={Boolean(fileIssue)||undefined} type="file" accept="audio/*,video/*,.wav,.flac,.mp3,.m4a,.ogg,.webm,.mp4,.mov,.mkv" disabled={!hydrated||Boolean(working)} onChange={event=>{const chosen=event.target.files?.[0]??null;setFile(chosen);setSource(null);setStartReceipt(null);setError('');setNotice('');}}/><small id="voice-import-file-help" aria-live="polite">{fileIssue||`Choose an audio or video file up to ${config?bytes(config.limits.max_upload_bytes):'256 MB'}.`}</small></label>
          </form>
          {source&&<ImportAudioChoice source={source} start={from} end={to} disabled={Boolean(working)} onChange={changeTrack}/>}
          {!adjustRange&&startPanel}
          {!source&&(mode==='youtube'?parsedLink:file&&!fileIssue)&&<button className="button small" type="button" disabled={!online||Boolean(working)} onClick={()=>void (mode==='youtube'?inspect():upload())}>Check audio tracks and microphones</button>}
          {source&&(source.kind==='youtube'||!source.audio_tracks||source.audio_tracks.some(track=>track.channels>2&&!track.channels_available))&&<button type="button" className="text-button" disabled={!online||Boolean(working)} onClick={async()=>{
            const updated=await mutate<ImportSource>('inspect',`/api/voice-import/sources/${source.id}/inspect-audio${source.kind==='youtube'?'?refresh=true':''}`,{},'POST',90000);
            if(updated&&mounted.current){
              const selected=source.audio_tracks?.find(track=>track.index===source.audio_track);
              const matching=selected?.selection_key?updated.audio_tracks?.find(track=>track.selection_key===selected.selection_key):undefined;
              changeTrack({...updated,audio_track:updated.kind==='youtube'?matching?.index:source.audio_track??updated.audio_track,audio_channel:updated.kind==='youtube'&&!matching?null:source.audio_channel??updated.audio_channel});
              if(updated.kind==='youtube')setNotice((updated.audio_tracks?.length??0)>1&&!matching?'Audio tracks refreshed. Choose the intended track.':'Audio tracks refreshed.');
            }
          }}>{source.kind==='youtube'?'Refresh audio tracks':'Check tracks in this saved recording'}</button>}
          <details ref={rangeDetails} className="voice-import-range"><summary>Choose a different range (optional)</summary><p className="voice-import-help">The default range starts at the time in your link or at the beginning. Choose up to 6 minutes when you need more of the surrounding conversation.</p>{!source&&<button type="button" className="button small" disabled={!online||Boolean(working)||(mode==='youtube'?!parsedLink:!file||Boolean(fileIssue))} onClick={()=>void (mode==='youtube'?inspect():upload())}>{working==='inspect'||working==='upload'?<LoaderCircle size={14} className="spin"/>:<Scissors size={14}/>}Check recording and choose range</button>}
{source&&<div className="voice-import-source-card"><strong>{source.title}</strong><p>{importTime(source.duration)} total · {source.kind==='youtube'?'YouTube audio':'Uploaded file'}{(bounds.start>0||bounds.end<source.duration)&&` · Audio track ${importTime(bounds.start)} → ${importTime(bounds.end)}`}</p><div className="voice-import-grid"><label>Start time (seconds)<input aria-label="Import start seconds" type="number" min={bounds.start} max={bounds.end} step="any" value={start} disabled={Boolean(working)} onChange={event=>setStart(event.target.value)}/></label><label>End time (seconds)<input aria-label="Import end seconds" type="number" min={bounds.start} max={bounds.end} step="any" value={end} disabled={Boolean(working)} onChange={event=>setEnd(event.target.value)}/></label></div><div className="voice-import-inline-actions"><button type="button" className="text-button" disabled={Boolean(working)} onClick={()=>{setStart(String(bounds.start));setEnd(String(Math.min(bounds.start+90,bounds.end)));}}>First 90 seconds</button>
            {bounds.end-from>=.3&&from>bounds.start&&<button type="button" className="text-button" disabled={Boolean(working)} onClick={()=>setEnd(String(Math.min(bounds.end,from+90)))}>Use up to 90 seconds from start time</button>}
            {start.trim()&&from>=bounds.start&&bounds.end-from>90&&<button type="button" className="button small" disabled={Boolean(working)} onClick={()=>setEnd(String(Math.min(bounds.end,from+360)))}>Use up to 6 minutes from start time</button>}
            <button type="button" className="text-button" disabled={bounds.end-bounds.start>360||Boolean(working)} onClick={()=>{setStart(String(bounds.start));setEnd(String(bounds.end));}}>{bounds.start>0||bounds.end<source.duration?'Whole audio track':'Whole clip'} {bounds.end-bounds.start>360?'(over 6 minutes)':''}</button></div><p role="status">{rangeIssue??`${importTime(from)} → ${importTime(to)} · ${(duration).toFixed(1)} seconds selected`}</p></div>}</details>
          {adjustRange&&startPanel}
          {mode==='youtube'&&config?.runtime.downloader&&<YouTubeDownloaderTools downloader={config.runtime.downloader} disabled={!online||Boolean(working)} onChanged={()=>void readConfig()}/>}
          {historyErrors.sources&&<p role="status">{historyErrors.sources} <button type="button" className="text-button" onClick={()=>void readHistory('sources')}>Retry saved sources</button></p>}
          {sources.length>0&&<details className="voice-import-sources-history"><summary>Previously inspected sources ({sources.length})</summary><p className="voice-import-help">Reuse a stored source or remove unused copies to free space. Sources used by a saved import are removed with that import workspace.</p><ul>{sources.map(item=>{const used=Boolean(item.in_use)||recent.some(row=>row.source_id===item.id);return <li key={item.id}><div><strong>{item.title}</strong><small>{importTime(item.duration)} · {used?'Used by a saved import':'Inspected source · not used by an import'}{item.size_bytes?` · ${bytes(item.size_bytes)}`:''}</small></div><div className="voice-import-inline-actions"><button type="button" className="button small" disabled={Boolean(active)||Boolean(working)||publishUnconfirmed} onClick={()=>{selectSource(item);setNotice('Stored source selected. Choose a range; no upload or media download was repeated.');}}>Use source</button><button type="button" className="text-button" aria-label={`Remove unused source ${item.id}`} disabled={used||Boolean(working)||running||publishUnconfirmed} onClick={()=>{setError('');setRemoveSourceTarget(item);}}><Trash2 size={13}/>Discard unused source</button></div></li>;})}</ul></details>}
        </section>}
        {!active&&progressGuide}
        {!active&&toolsPanel}
        {!active&&<details className="voice-import-preparation-info"><summary>How samples are prepared</summary><p className="voice-import-help">Large volume drops are gently balanced once when a reference is prepared for preview or saving. Original audio is kept, and playback adds no extra processing.</p></details>}
        {!active&&<details className="voice-import-analysis-options"><summary>Analysis preferences</summary><p className="voice-import-help">These preferences are used when you start analysis. To analyse again with different choices, use Choose another range; existing imports stay saved.</p><fieldset disabled={Boolean(working)||Boolean(active)}><div className="voice-import-grid"><label>Source language<select aria-label="Import source language" value={options.language} disabled={Boolean(working)} onChange={event=>setOptions(current=>({...current,language:event.target.value}))}><option value="auto">Detect each sample separately</option>{importLanguages.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select><small>Unknown and mixed language remain available in review.</small></label><label>Transcription model<select aria-label="Import transcription model" value={options.asr_model} disabled={Boolean(working)} onChange={event=>{const id=event.target.value as ImportOptions['asr_model'];setOptions(current=>({...current,asr_model:id}));setModelSelection(current=>[...current.filter(model=>!model.startsWith('whisper-')),`whisper-${id}`]);}}><option value="tiny">Tiny · faster, more corrections</option><option value="base">Base · recommended for CPU</option><option value="small">Small · slower, more memory</option></select><small>Choose and install that model before analysis.</small></label><label className="check-label"><input type="checkbox" checked={options.allow_voice_effects} disabled={Boolean(working)} onChange={event=>setOptions(current=>({...current,allow_voice_effects:event.target.checked}))}/>Keep intentionally processed character voices for review</label><label>Analysis mode<select aria-label="Import analysis mode" value={options.quality_mode} disabled={Boolean(working)} onChange={event=>setOptions(current=>({...current,quality_mode:event.target.value as 'fast'|'balanced'}))}><option value="fast">Fast · local first pass</option><option value="balanced">Balanced · additional checks</option></select>{options.quality_mode==='balanced'&&options.asr_model!=='small'&&<small>Uses Whisper Small to double-check up to three reference transcripts when it is already installed and memory is available.</small>}</label><div data-advanced className="voice-import-grid"><label>CPU analysis threads<input aria-label="Import CPU analysis threads" type="number" min={1} max={8} step={1} value={options.cpu_threads} onChange={event=>setOptions(current=>({...current,cpu_threads:Number(event.target.value)}))}/><small>Use fewer threads to keep Studio and Live responsive.</small></label><label>Speaker grouping threshold<input aria-label="Import speaker grouping threshold" type="number" min={.1} max={.95} step={.05} value={options.speaker_threshold} onChange={event=>setOptions(current=>({...current,speaker_threshold:Number(event.target.value)}))}/></label><label>Language confidence threshold<input aria-label="Import language confidence threshold" type="number" min={0} max={1} step={.05} value={options.language_confidence} onChange={event=>setOptions(current=>({...current,language_confidence:Number(event.target.value)}))}/></label><label>Music / noise threshold (lower is stricter)<input aria-label="Import music sensitivity" type="number" min={0} max={1} step={.05} value={options.music_sensitivity} onChange={event=>setOptions(current=>({...current,music_sensitivity:Number(event.target.value)}))}/></label><label>Contamination margin (seconds)<input aria-label="Import contamination margin" type="number" min={0} max={1} step={.05} value={options.contamination_margin} onChange={event=>setOptions(current=>({...current,contamination_margin:Number(event.target.value)}))}/></label><label>Preferred reference length (seconds)<input aria-label="Import reference target seconds" type="number" min={options.reference_seconds>10?12:3} max={options.reference_seconds>10?(config?.limits.vocal_reference_max_seconds??25):10} value={options.reference_seconds} onChange={event=>setOptions(current=>({...current,reference_seconds:Number(event.target.value)}))}/></label><label>Sentence target (seconds)<input aria-label="Import sentence target seconds" type="number" min={8} max={12} value={options.sentence_seconds} onChange={event=>setOptions(current=>({...current,sentence_seconds:Number(event.target.value)}))}/></label></div></div></fieldset></details>}
        {active?.status==='complete'&&draft&&<>
          <div className="voice-import-review-heading"><div><h4>Review samples by persona and language</h4><p>Check one reference at a time. Short fragments and technical evidence stay in Full results.</p></div><span className="tag subtle">{selected.length} SELECTED</span></div>
          {hasDelivery?<VoiceImportDeliveryResults key={active.id} record={active} review={draft} queue={reviewQueue} focusedId={focusedCandidate?.id} onChoose={item=>chooseReview(item)} onPlay={soloAudio}/>:<VoiceImportReviewInbox record={active} queue={reviewQueue} focusedId={focusedCandidate?.id??''} onChoose={item=>chooseReview(item)}/>}
          {focusedCandidate&&focusedItem?<section className="voice-import-focused" aria-label="Focused reference"><header><div><h3>{focusedItem.personaName} · {focusedItem.languageName}</h3><p>Check this suggested reference, then move to the next useful sample.</p></div><span>{reviewQueue.findIndex(item=>item.candidate.id===focusedCandidate.id)+1} of {reviewQueue.length}</span></header>{displayedIssues.length>0&&<div className="voice-import-focused-issue"><strong>{displayedIssues[0].action_label}</strong><p>{displayedIssues[0].message}</p>{displayedIssues.length>1&&<details><summary>{displayedIssues.length-1} other checks for this sample</summary><ul>{displayedIssues.slice(1).map(issue=><li key={issue.code}><span>{issue.message}</span><button type="button" className="text-button" onClick={()=>chooseReview(focusedItem,issue.action)}>{issue.action_label}</button></li>)}</ul></details>}</div>}
            {comparison&&speakerKept!==focusedCandidate.id&&<VoiceImportSpeakerComparison current={focusedCandidate} comparison={comparison} record={active} locked={locked||dirty} onMerge={()=>{mergePersona(focusedCandidate.persona_id!,comparison.persona_id!);setSpeakerKept('');}} onKeep={()=>{setSpeakerKept(focusedCandidate.id);setNotice('Groups kept separate for your review. This does not mark the sample as listened to; confirm the speaker and words below.');}} onPlay={soloAudio}/>}
            {focusedItem.manualReady&&<p className="notice" role="status">Your listening check is saved. You can use this sample to create a voice; automatic-check eligibility remains separate.</p>}
            {focusedCandidate.persona_id&&<details className="voice-import-speaker-options"><summary>Rename or merge this speaker group</summary><div className="voice-import-grid"><label>Speaker group name<input aria-label="Focused speaker name" maxLength={80} value={draft.personas.find(persona=>persona.id===focusedCandidate.persona_id)?.name??''} disabled={locked} onChange={event=>editPersona(focusedCandidate.persona_id!,event.target.value)}/></label><label>Merge with another group<select aria-label="Merge focused speaker into" value="" disabled={locked} onChange={event=>mergePersona(focusedCandidate.persona_id!,event.target.value)}><option value="">Keep this group</option>{draft.personas.filter(persona=>persona.id!==focusedCandidate.persona_id).map(persona=><option key={persona.id} value={persona.id}>{persona.name}</option>)}</select></label></div></details>}
            <CandidateEditor candidate={focusedCandidate} active={active} personas={draft.personas} locked={locked} dirty={dirty} enhancementReady={Boolean(config?.runtime.models.some(row=>row.id==='dpdfnet'&&row.ready))} onChange={patch=>editCandidate(focusedCandidate.id,patch)} onSplit={()=>splitCandidate(focusedCandidate.id)} onEnhance={()=>void enhance(focusedCandidate.id)}/>
            <div className="voice-import-inline-actions">{importPreviewEligible(focusedCandidate,draft,active.assessment)&&<button type="button" className="button small" disabled={Boolean(working)||dirty} onClick={()=>openPrivateTest(focusedCandidate.id)}>Test this reference privately</button>}{reviewQueue.length>1&&<button type="button" className="button small" onClick={()=>chooseReview(reviewQueue[(reviewQueue.findIndex(row=>row.candidate.id===focusedCandidate.id)+1)%reviewQueue.length])}>Next sample<ArrowRight size={14}/></button>}<button type="button" className="text-button" onClick={()=>{setFullResultsOpen(true);requestAnimationFrame(()=>requestAnimationFrame(()=>{const details=document.querySelector<HTMLDetailsElement>('.voice-import-source-evidence');if(details){details.open=true;const audio=details.querySelector<HTMLAudioElement>('audio');audio?.scrollIntoView({block:'center'});audio?.focus({preventScroll:true});}}));}}>Open original recording</button></div>
          </section>:<div className="voice-import-empty"><Scissors size={25}/>{recoverablePassages(active).length>0?<>
            <h4>Speech is available for a manual excerpt</h4><a href="#retained-speech-recovery">Choose a phrase from the retained audio</a>
          </>:<><h4>No useful reference is waiting for review</h4><p>Tiny or overlapping fragments remain in the source and Full results. Use a clearer recording to create another voice.</p><button type="button" className="button" disabled={Boolean(working)||dirty} onClick={newSource}>Choose another recording</button></>}</div>}
          <details className="voice-import-full-results" open={fullResultsOpen} onToggle={event=>setFullResultsOpen(event.currentTarget.open)}><summary>Full results: all speaker groups and unused speech</summary>{fullResultsOpen&&<><p className="voice-import-help">Every retained fragment remains available here. Speaker groups are suggestions, not verified people; merge or split them only after comparing the source.</p>{sourceEvidence}{toolsPanel}{renderGroups(remainingGroups)}<VoiceImportRetainedFragments record={active}/></>}</details>
          <div className="voice-import-save-review"><p role="status">{working==='save'?'Saving review and checking any trimmed or changed recordings...':dirty?'Unsaved review changes. Save review before testing, enhancing or creating voices.':'Review is saved. Selected samples still need your listening and transcript confirmation.'}</p><div><button type="button" className="button primary" disabled={!online||Boolean(working)||!dirty} onClick={()=>void saveReview()}>{working==='save'?<LoaderCircle size={15} className="spin"/>:<Save size={15}/>}Save review changes</button>{dirty&&<button type="button" className="button" disabled={Boolean(working)} onClick={()=>{setDraft(reviewOf(active));setBase(reviewOf(active));setNotice('Review draft discarded. The last saved analysis is shown.');}}>Discard review draft</button>}</div></div>
          <details className="voice-import-enhance-options"><summary>Optional light-cleanup settings</summary><label>Maximum noise suppression (dB)<input aria-label="Light cleanup suppression strength" type="number" min={6} max={30} step={1} value={enhanceStrength} disabled={Boolean(working)} onChange={event=>setEnhanceStrength(Number(event.target.value))}/><small>Lower values preserve more of the original sound. Cleanup creates a separate version; compare both before accepting it.</small></label></details>
          <details className="voice-import-preview"><summary><Volume2 size={16}/>Optional private voice test</summary>
          <label>Speech model<select value={previewCheckpoint} disabled={Boolean(working)||dirty} onChange={event=>{setPreviewCheckpoint(event.target.value);setPreviewQuality('quick');setPreview(null);}}>
            <option value="">Automatic for the selected reference</option>
            {previewCheckpoint&&!matchingSpeechModels.some(model=>model.id===previewCheckpoint)&&<option value={previewCheckpoint} disabled>Selected model is unavailable for this reference</option>}
            {matchingSpeechModels.map(model=><option value={model.id} key={model.id}>{model.name}</option>)}
          </select></label>
          {!previewModel&&<p className="voice-import-help">A compatible speech model is needed for this preview. <Link href="/models/">Open Models &amp; training</Link></p>}
          {!previewIsFish&&<label>Test quality<select value={previewQuality} disabled={Boolean(working)} onChange={event=>setPreviewQuality(event.target.value as 'quick'|'voice')}><option value="quick">Quick audition</option><option value="voice">Use voice generation settings</option></select><small>Quick auditions use a lighter speech preset when the model supports it.</small></label>}
          {previewIsFish&&<p className="voice-import-help">Fish Audio Drama 3 uses its own expressive rendering. Start with a short phrase.</p>}<div className="voice-import-grid"><label>Reference to test<select aria-label="Imported reference to test" value={previewCandidate} disabled={Boolean(working)||dirty} onChange={event=>{const id=event.target.value;setPreviewCandidate(id);const reference=draft.candidates.find(row=>row.id===id);if(reference)setPreviewText(current=>importPreviewPrompt(current,reference.language_id));setPreview(null);}}><option value="">Choose a reviewed or machine-checked sample</option>{draft.candidates.filter(row=>importPreviewEligible(row,draft,active.assessment)).map(row=><option key={row.id} value={row.id}>{draft.personas.find(persona=>persona.id===row.persona_id)?.name??'Unassigned'} · {row.language_id??'Unknown'} · {importTime(row.source_start)}{row.reviewed?' · reviewed':' · machine-checked'}</option>)}</select></label><label>New words to generate<textarea aria-label="Imported voice private test text" maxLength={500} rows={3} value={previewText} disabled={Boolean(working)||dirty} onChange={event=>{setPreviewText(event.target.value);setPreview(null);}}/><small>Up to 500 characters. Choose a reference to start with a matching-language example; your typed text is kept.</small></label></div><button type="button" className="button small" disabled={!online||Boolean(working)||dirty||!previewCandidate||!draft.candidates.some(row=>row.id===previewCandidate&&importPreviewEligible(row,draft,active.assessment))||!previewText.trim()||previewText.length>500||!previewModel} onClick={()=>void makePreview()}>{working==='preview'?<LoaderCircle size={14} className="spin"/>:<Play size={14}/>}Generate private voice test</button>{working==='preview'&&<button type="button" className="text-button" onClick={()=>operation.current?.abort()}>Stop private test</button>}<p className="voice-import-help" role={working==='preview'?'status':undefined}>Keep the test short. The first CPU generation may take a minute or more.{working==='preview'?' Generating your private test; keep this page open.':''}</p>{preview&&<PreviewComparison takes={preview} reference={previewReference} modelName={id=>checkpoints.find(model=>model.id===id)?.name}/> }<p className="voice-import-help">{previewCandidate&&!draft.candidates.find(row=>row.id===previewCandidate)?.reviewed?'Machine-checked reference: the transcript still needs your listening check. ':''}A private generated test does not create a voice, enter the Live queue or start playback automatically.</p></details>
          <section className="voice-import-publish" id="create-imported-voices" aria-label="Create selected imported voices"><h4 tabIndex={-1}>4. Create voices from selected samples</h4><p>Each new speaker becomes a voice. Additional recordings for a saved speaker join their existing voice.</p>{draft.personas.filter(persona=>selected.some(row=>row.persona_id===persona.id)&&!active.assessment?.per_persona?.some(row=>row.persona_id===persona.id&&row.saved)).map(persona=><div className="voice-import-grid" key={persona.id}><label>Voice name for {persona.name}<input aria-label={`Voice name for ${persona.id}`} maxLength={80} value={profileNames[persona.id]??persona.name} disabled={Boolean(working)||publishUnconfirmed} onChange={event=>setProfileNames(current=>({...current,[persona.id]:event.target.value}))}/></label><label>Default language for {persona.name}<select aria-label={`Default language for ${persona.id}`} value={defaultLanguages[persona.id]??''} disabled={Boolean(working)||publishUnconfirmed} onChange={event=>{const language=event.target.value;explicitDefaultLanguages.current[persona.id]=language;setPreview(null);setDefaultLanguages(current=>({...current,[persona.id]:language}));}}><option value="">Choose default language</option>{[...new Set(selected.filter(row=>row.persona_id===persona.id&&row.language_id).map(row=>row.language_id!))].map(id=><option key={id} value={id}>{importLanguages.find(row=>row.id===id)?.name??id}</option>)}</select></label></div>)}{automatedAllowed&&<label className="voice-import-automatic"><span className="check-label"><input type="checkbox" aria-label="Use automatic checks for the recommended samples" aria-describedby="voice-import-auto-publish-help" checked={acceptAutomated} disabled={Boolean(working)||dirty||publishUnconfirmed} onChange={event=>setAcceptAutomated(event.target.checked)}/>Use automatic checks for the recommended samples</span><small id="voice-import-auto-publish-help">Creates these machine-checked references without claiming that you listened or verified every word. You can test them privately first.</small></label>}{newVoiceLanguages.length>0&&<label>Speech model for new voices<select aria-label="Speech model for imported voices" value={publishUnconfirmed?publishBody?.checkpoint_id??'':publishCheckpoint} disabled={Boolean(working)||dirty||publishUnconfirmed} onChange={event=>setPublishCheckpoint(event.target.value)}><option value="">Automatic for each language</option>{publishCheckpoint&&!publicationModels.some(model=>model.id===publishCheckpoint)&&<option value={publishCheckpoint} disabled>Selected model is unavailable</option>}{publicationModels.map(model=><option value={model.id} key={model.id}>{model.name}</option>)}</select><small>Existing voices keep their speech model.</small></label>}
          <p className={invalid?'error-text':'voice-import-help'} role="status">{dirty?'Save review changes first.':invalid??(!selected.length?'Select at least one reviewed sample.':`${selected.length} ${usingAutomaticChecks?'machine-checked':'listening-checked'} sample${selected.length===1?'':'s'} selected.`)}</p>{publishUnconfirmed&&<p className="notice" role="status">The previous create request is unconfirmed. Refresh the saved import to check its result. A retry uses the same request receipt to prevent duplicate voices.</p>}<div className="voice-import-inline-actions"><button type="button" className="button primary" disabled={!online||Boolean(working)||dirty||Boolean(invalid)||Boolean(publishCheckpoint&&!publishUnconfirmed&&!publicationModels.some(model=>model.id===publishCheckpoint))||!selected.length||selected.some(row=>!active.assessment?.per_persona?.some(person=>person.persona_id===row.persona_id&&person.saved)&&(!profileNames[row.persona_id!]?.trim()||!defaultLanguages[row.persona_id!]))} onClick={()=>void publish()}>{working==='publish'?<LoaderCircle size={15} className="spin"/>:<CheckCircle2 size={15}/>} {publishUnconfirmed?'Retry previous create request':'Create selected voices'}</button><ImportMediaExport record={active}/></div><small>This creates reference-based voice profiles. It does not train or fine-tune model weights.</small></section>
        </>}
      </>}
        {active&&(running||publishUnconfirmed||['failed','cancelled'].includes(active.status)?jobPanel:<details className="voice-import-processing-details"><summary>Processing history and recovery</summary>{jobPanel}{active.finalist_transcription?.status==='optional_model_unavailable'&&<p className="voice-import-help">The first transcript check finished. You can install Whisper Small in Local analysis tools for a second check on future imports.</p>}{active.finalist_transcription?.status==='optional_memory_unavailable'&&<p className="voice-import-help">The first transcript check finished. There was too little free memory for the optional second check.</p>}{active.finalist_transcription?.status==='partially_available'&&<p className="voice-import-help">Some transcripts could not be double-checked. The original transcript remains available for listening review.</p>}{Boolean(active.finalist_transcription?.checked)&&<p className="voice-import-help">Whisper Small double-checked {active.finalist_transcription?.checked} reference transcript{active.finalist_transcription?.checked===1?'':'s'}. Differences appear with the affected reference.</p>}</details>)}
        {active&&<details className="voice-import-activity"><summary>Import activity and troubleshooting{events.length?` (${events.length})`:''}</summary>{logsError&&<p role="status" className="voice-import-help">{logsError}</p>}{events.length?<ol>{events.map(event=><li key={event.id} className={`level-${event.level.toLowerCase()}`}><span>{event.timestamp?new Date(event.timestamp).toLocaleTimeString():''}</span><div><strong>{event.stage.replaceAll('_',' ')}</strong><p>{event.message}</p></div></li>)}</ol>:<p className="voice-import-help">Stage history appears here as the import proceeds.</p>}<a className="button small" href={mediaUrl(`/api/voice-import/imports/${active.id}/diagnostics`)} download><Download size={14}/>Download diagnostic report</a><small>Support ZIP with technical details only. Recordings and transcript text are excluded.</small>{['failed','cancelled'].includes(active.status)&&<ImportMediaExport record={active}/>}</details>}
      {historyErrors.imports&&<p role="status">{historyErrors.imports} <button type="button" className="text-button" onClick={()=>void readHistory('imports')}>Retry saved imports</button></p>}
      {recent.length>0&&<details className="voice-import-history"><summary>Saved imports on this computer ({recent.length})</summary><ul>{recent.map(row=><li key={row.id}><div><strong>{row.source?.title??`Import ${row.id.slice(0,8)}`}{row.source_cleanup?" · Noise cleanup":""}</strong><small>{row.assessment?.completion?.label??(row.status==='complete'?'Extraction finished - review required':row.status==='running'||row.status==='queued'?'Extraction in progress':row.status==='failed'||row.status==='cancelled'?'Extraction did not finish':row.status)} · {row.message}</small></div><div className="voice-import-inline-actions"><button type="button" className="button small" disabled={!online||Boolean(working)||dirty||running||publishUnconfirmed} onClick={()=>void loadImport(row.id)}>Open import</button><button type="button" className="text-button" aria-label={`Remove import ${row.id}`} disabled={!online||Boolean(working)||busyImport(row)||dirty||running||publishUnconfirmed} onClick={()=>{setError('');setRemoveTarget(row);}}><Trash2 size={14}/>Remove workspace</button></div></li>)}</ul><p className="voice-import-help">Opening an import does not create another profile or download the source again.</p></details>}
    </div>
    {removeSourceTarget&&<ChatDialog id="voice-import-remove-source" size="compact" title="Discard this unused source?" description="This removes only Mymio’s inspected source copy and metadata. Your original file outside Mymio, saved voice profiles and accepted reference recordings stay in place." onClose={()=>{if(!working)setRemoveSourceTarget(null);}}><p>{removeSourceTarget.title}</p>{error&&<p className="notice error-text" role="alert">{error}</p>}<div className="voice-import-inline-actions"><button type="button" className="button" disabled={Boolean(working)} onClick={()=>setRemoveSourceTarget(null)}>Keep source</button><button type="button" className="button primary" disabled={!online||Boolean(working)} onClick={()=>void removeSource()}>{working?<LoaderCircle size={14} className="spin"/>:<Trash2 size={14}/>}Discard unused source</button></div></ChatDialog>}
    <details className="voice-import-history"><summary>Analysis storage</summary><p>Clear cached transcripts and measurements from imports you already removed.</p><button type="button" className="button small" disabled={!online||Boolean(working)||running} onClick={()=>void clearUnusedAnalysis()}>Clear unused analysis</button></details>
    {removeTarget&&<ChatDialog id="voice-import-remove" size="compact" title="Remove this import workspace?" description="This removes its owned source and analysis files when no other import uses them. Voice profiles and reference recordings already created from it are kept." onClose={()=>{if(!working)setRemoveTarget(null);}}><p>{removeTarget.source?.title??`Import ${removeTarget.id.slice(0,8)}`}</p>{error&&<p className="notice error-text" role="alert">{error}</p>}<div className="voice-import-inline-actions"><button type="button" className="button" disabled={Boolean(working)} onClick={()=>setRemoveTarget(null)}>Keep import</button><button type="button" className="button primary" disabled={!online||Boolean(working)} onClick={()=>void removeImport()}>{working?<LoaderCircle size={14} className="spin"/>:<Trash2 size={14}/>}Remove import workspace</button></div></ChatDialog>}
  </section></div>;
}

function ImportMediaExport({record}:{record:VoiceImport}){
  const [loaded,setLoaded]=useState<VoiceImport['export_estimate']>(),[failed,setFailed]=useState(false),[retry,setRetry]=useState(0);
  const estimate=record.export_estimate??loaded;
  useEffect(()=>{
    setLoaded(undefined);setFailed(false);
    if(record.export_estimate)return;
    let current=true;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),12000);
    void api<VoiceImport>(`/api/voice-import/imports/${encodeURIComponent(record.id)}`,{signal:controller.signal})
      .then(detail=>{if(current){setLoaded(detail.export_estimate);setFailed(!detail.export_estimate);}})
      .catch(()=>{if(current)setFailed(true);})
      .finally(()=>clearTimeout(timer));
    return()=>{current=false;clearTimeout(timer);controller.abort();};
  },[record.id,record.revision,record.export_estimate,retry]);
  const size=estimate?estimate.wav_bytes<1048576?`${Math.ceil(estimate.wav_bytes/1024)} KiB`:`${(estimate.wav_bytes/1048576).toFixed(1)} MiB`:null;
  return <div className="voice-import-export"><a className="button small" href={mediaUrl(`/api/voice-import/imports/${encodeURIComponent(record.id)}/export`)} download><Download size={14}/>Export audio, transcripts and results</a>
    <small>{estimate?`${estimate.wav_files} WAV ${estimate.wav_files===1?'file':'files'} · about ${size} of audio before ZIP compression.`:failed?'Audio size estimate unavailable.':'Estimating audio size…'} {failed&&<button className="text-button" type="button" onClick={()=>setRetry(value=>value+1)}>Check size again</button>}</small>
  </div>;
}

function ImportTimeline({value}:{value:VoiceImport}){
  const peaks=Array.isArray(value.waveform)?value.waveform:value.waveform?.peaks??[],duration=value.duration??Math.max(1,...value.passages.map(row=>row.end),...value.candidates.map(row=>row.end));
  const columns=peaks.length>400?peaks.filter((_,index)=>index%Math.ceil(peaks.length/400)===0):peaks;
  return <section className="voice-import-timeline" aria-label="Imported audio timeline"><h4>Original timeline and analysis evidence</h4>{value.whole_source_clean&&<p className="voice-import-help">The acoustic checks suggest the whole imported range is clean. It is kept as one master, alongside shorter speaker and sentence excerpts.</p>}<div className="voice-import-waveform" role="img" aria-label="Waveform with clean passages, background-sound evidence and detected gaps"><svg viewBox="0 0 1000 110" preserveAspectRatio="none" aria-hidden="true">{columns.map((peak,index)=><line key={index} x1={(index+.5)*1000/columns.length} x2={(index+.5)*1000/columns.length} y1={55-Math.min(1,Math.abs(peak))*49} y2={55+Math.min(1,Math.abs(peak))*49}/>)}{value.gaps.map((gap,index)=><rect className="is-gap" key={`gap-${index}`} x={gap.start/duration*1000} y={0} width={(gap.end-gap.start)/duration*1000} height={110}/>)}{value.events?.map((span,index)=><rect className={`is-${span.classification??span.status??'contaminated'}`} key={`event-${index}`} x={span.start/duration*1000} y={0} width={(span.end-span.start)/duration*1000} height={14}/>)}{value.overlaps?.map((span,index)=><rect className="is-mixed" key={`overlap-${index}`} x={span.start/duration*1000} y={17} width={(span.end-span.start)/duration*1000} height={14}/>)}{value.passages.map((span,index)=><rect className={`is-${span.classification??span.status??'needs_review'}`} key={`passage-${index}`} x={span.start/duration*1000} y={92} width={(span.end-span.start)/duration*1000} height={18}/>)}</svg></div><div className="voice-import-timeline-times"><span>{importTime(value.source_offset)}</span><span>{importTime(value.source_offset+duration)}</span></div><div className="voice-import-legend"><span className="clean">Suggested clean passage</span><span className="mixed">Mixed / uncertain</span><span className="contaminated">Background sound</span><span className="gap">Gap</span></div><details><summary>Longest passages and measured gaps</summary><ul>{value.passages.map((span,index)=><li key={`passage-${index}`}>{importTime(span.source_start??value.source_offset+span.start)} → {importTime(span.source_end??value.source_offset+span.end)} · {span.label??(span.classification??span.status)?.replaceAll('_',' ')??'Passage'}{span.reasons?.length?` · ${span.reasons.join('; ')}`:''}</li>)}{value.gaps.map((gap,index)=><li key={`gap-${index}`}>Gap: {importTime(value.source_offset+gap.start)} → {importTime(value.source_offset+gap.end)}</li>)}</ul></details>{(value.events?.length||value.overlaps?.length)?<details><summary>Background sound and overlapping-voice evidence</summary><ul>{[...value.events??[],...value.overlaps??[]].map((span,index)=><li key={index}>{importTime(value.source_offset+span.start)} to {importTime(value.source_offset+span.end)} · {span.reason??span.label??(span.status??span.classification??'Overlapping voices').replaceAll('_',' ')}</li>)}</ul></details>:null}{Boolean(value.sentences?.length)&&<details><summary>Sentence-sized passages ({value.sentences!.length})</summary><ul>{value.sentences!.map((span,index)=><li key={index}>{importTime(value.source_offset+span.start)} to {importTime(value.source_offset+span.end)} · {span.language_id??'Language not confirmed'}{(span.text??span.transcript)?` · ${span.text??span.transcript}`:''}{span.audio_url&&<audio controls preload="none" src={mediaUrl(span.audio_url)} onPlay={event=>soloAudio(event.currentTarget)} aria-label={`Sentence passage ${index+1}`}/>}</li>)}</ul><p className="voice-import-help">Sentence timestamps stay linked to the original. Short takes are for speech, and longer vocal takes are available when requested and suitable.</p></details>}</section>;
}

function PreviewComparison({takes,reference,modelName}:{takes:Partial<Record<'quick'|'voice',ImportPreview>>;reference?:ImportCandidate;modelName:(id?:string)=>string|undefined}){
  const referenceUrl=reference?.variant==='enhanced'?reference.enhanced_url:reference?.audio_url;
  return <div className="voice-import-grid" role="group" aria-label="Compare voice tests">
    {referenceUrl&&<div><strong>Reference recording</strong><audio controls preload="none" aria-label="Test reference recording" src={mediaUrl(referenceUrl)} onPlay={e=>soloAudio(e.currentTarget)}/></div>}
    {(['quick','voice'] as const).map(mode=>{
      const take=takes[mode];if(!take)return null;
      const title=mode==='quick'?'Quick audition':'Voice generation settings';
      return <div key={mode}><strong>{title}</strong>{take.checkpoint_id&&<p className="voice-import-help">{modelName(take.checkpoint_id)??take.checkpoint_id}{take.generation_steps!=null&&` · ${take.generation_steps} steps`}</p>}<audio controls preload="none" aria-label={takes.quick&&takes.voice?title:'Private imported voice test'} src={mediaUrl(take.audio_url)} onPlay={e=>soloAudio(e.currentTarget)}/></div>;
    })}
  </div>;
}

function CandidateEditor({candidate,active,personas,locked,dirty,enhancementReady,onChange,onSplit,onEnhance}:{candidate:ImportCandidate;active:VoiceImport;personas:ImportPersona[];locked:boolean;dirty:boolean;enhancementReady:boolean;onChange:(patch:Partial<ImportCandidate>)=>void;onSplit:()=>void;onEnhance:()=>void}){
  const sourceStart=active.source_offset+candidate.start,sourceEnd=active.source_offset+candidate.end;
  const speaker=importSpeakerState(candidate,active.assessment),needsSpeakerCheck=speaker.required&&!speaker.current;
  const delivery=importDelivery(candidate,active.assessment);
  const mixed=delivery?.kind==='group'||candidate.classification==='mixed'||speaker.status==='multiple_speakers',audio=candidate.audio_url??`/api/voice-import/imports/${active.id}/audio?kind=candidate&id=${encodeURIComponent(candidate.id)}`;
  const originalAudio=useRef<HTMLAudioElement>(null),enhancedAudio=useRef<HTMLAudioElement>(null);
  const [levelsOpen,setLevelsOpen]=useState(false),[matchLevels,setMatchLevels]=useState(true);
  const savedCandidate=dirty&&levelsOpen?active.candidates.find(item=>item.id===candidate.id):candidate;
  const levelSourceReady=savedCandidate&&(['start','end','variant'] as const).every(key=>savedCandidate[key]===candidate[key]);
  const comparisonGain=Number(candidate.enhancement?.comparison_gain??1);
  const cleanupWords=candidate.enhancement?.evidence?.transcript_comparison;
  const cleanupTimingUncertain=candidate.enhancement?.timestamp_mapping_verified===false;
  const languageWindows=(candidate.language_spans??[]).filter(span=>span.language_id&&span.end>span.start);
  useEffect(()=>{const gain=matchLevels&&Number.isFinite(comparisonGain)&&comparisonGain>0?comparisonGain:1;if(originalAudio.current)originalAudio.current.volume=Math.min(1,1/gain);if(enhancedAudio.current)enhancedAudio.current.volume=Math.min(1,gain);},[comparisonGain,matchLevels,dirty,candidate.enhanced_url]);
  const quality=qualityRows(candidate.quality??{}),enhancement=qualityRows(candidate.enhancement??{}); 
  return <article className={`voice-import-candidate classification-${candidate.classification}`} aria-label={`Imported sample ${candidate.id}`}><div className="voice-import-candidate-heading"><label className="check-label"><input type="checkbox" aria-label={`Select sample ${candidate.id}`} checked={candidate.selected} disabled={locked||((mixed||needsSpeakerCheck)&&!candidate.selected)} onChange={event=>onChange({selected:event.target.checked})}/>Use this sample</label><span className="tag subtle">{classificationNames[candidate.classification]}</span><span>{importTime(candidate.source_start)} → {importTime(candidate.source_end)}</span></div>
    {candidate.vocal_reference?<p className="voice-import-help"><strong>Longer vocal take</strong> · Listen to the full recording before saving it for Akustia vocal swaps.</p>:(candidate.end-candidate.start<3||candidate.end-candidate.start>10)&&<p className="voice-import-help">OmniVoice usually works best with a 3–10-second reference. This passage is kept for review; use a suitable excerpt when possible.</p>}<p className="voice-import-help">{(candidate.end-candidate.start).toFixed(2)} seconds · {candidate.variant==='enhanced'?'Enhanced derivative':'Original audio'}{candidate.language_confidence!=null?` · language confidence ${(candidate.language_confidence*100).toFixed(0)}% (model estimate)`:''}</p>
    {dirty?<p className="voice-import-help">Save review changes to listen to updated sample boundaries.</p>:<><audio ref={originalAudio} controls preload="none" src={mediaUrl(audio)} onPlay={event=>soloAudio(event.currentTarget)} aria-label={`Listen to imported sample ${candidate.id}`}/>{candidate.enhanced_url&&<div className="voice-import-a-b"><span>Cleanup version · compare with the original above</span><label className="check-label"><input type="checkbox" checked={matchLevels} onChange={event=>setMatchLevels(event.target.checked)}/>Match playback levels for comparison</label><audio ref={enhancedAudio} controls preload="none" src={mediaUrl(candidate.enhanced_url)} onPlay={event=>soloAudio(event.currentTarget)} aria-label={`Enhanced version of sample ${candidate.id}`}/></div>}</>}
    {!dirty&&cleanupTimingUncertain&&<p className="voice-import-help">The cleaned copy could not keep the source timing. Compare the recordings here, then use the original or try cleanup on a shorter excerpt.</p>}
    {!dirty&&cleanupWords&&<details><summary>Words heard before and after cleanup</summary>
      {cleanupWords.reviewed_text&&<p><strong>Your reviewed words</strong> {cleanupWords.reviewed_text}</p>}
      <p><strong>Original</strong> {cleanupWords.before}</p><p><strong>Cleanup</strong> {cleanupWords.after}</p>
      <small>{cleanupWords.model_id} · {cleanupWords.same_words?'Both transcriptions agree.':!cleanupWords.before?.trim()&&!cleanupWords.after?.trim()?'Listen and enter the exact words.':'Listen for the words that changed.'}</small>
    </details>}
    {!mixed&&<details onToggle={event=>setLevelsOpen(event.currentTarget.open)}><summary>Recording level{candidate.louder_reference?' · louder selected':''}</summary>
      {levelsOpen&&(levelSourceReady?<ReferenceLevelAudition endpoint={`/api/voice-import/imports/${active.id}/candidates/${candidate.id}/loudness-audition`}
        original={mediaUrl(candidate.variant==='enhanced'&&candidate.enhanced_url?candidate.enhanced_url:audio)}
        originalLabel={`Saved level for sample ${candidate.id}`} onPlay={soloAudio} disabled={locked}
        selected={candidate.louder_reference===true} onSelect={selected=>onChange({louder_reference:selected})}/>:
        <p>Save the new sample boundaries or audio version before comparing its level.</p>)}</details>}
    {speaker.status==='multiple_speakers'?<p className="notice" role="status"><strong>Different voices detected — choose one speaking turn</strong><br/>This excerpt may include people taking turns, even without overlapping speech. Trim it to one voice below and save the trim to check it again.</p>:needsSpeakerCheck?<p className="notice" role="status"><strong>Check this excerpt’s speaker again</strong><br/>The saved check does not cover this audio. Save the trim to check this excerpt again before accepting it.</p>:speaker.status==='uncertain'?<p className="voice-import-help" role="status"><strong>Speaker check uncertain</strong><br/>{candidate.reviewed?'Accepted after your listening check; the acoustic result remains uncertain.':'Listen through the whole excerpt for one continuous voice. Accept it only after checking, or trim to a clearer speaking turn.'}</p>:null}
    {delivery&&<DeliveryEvidence record={active} candidate={candidate} suggestion={delivery} locked={locked} onChange={onChange} onPlay={soloAudio}/>}
    {!dirty&&(candidate.language_mixed||candidate.language_possible_switch)&&<details className="voice-import-sample-reasons">
      <summary>Possible language change</summary>
      <p className="voice-import-help">Listen near these ranges. Trim to a complete phrase in one language and confirm its words before saving a voice.</p>
      {languageWindows.length>0&&<ul className="voice-import-reasons">{languageWindows.map(span=><li key={span.start}>
        {importLanguages.find(row=>row.id===span.language_id)?.name??span.language_id} · {span.start.toFixed(2)}–{span.end.toFixed(2)} seconds in this import
        {' '}({importTime(active.source_offset+span.start)}–{importTime(active.source_offset+span.end)} in the source)
      </li>)}</ul>}
    </details>}
    {candidate.reasons?.length>0&&<details className="voice-import-sample-reasons"><summary>Original analysis notes ({candidate.reasons.length})</summary><ul className="voice-import-reasons">{candidate.reasons.map((reason,index)=><li key={index}>{reason}</li>)}</ul></details>}
    <fieldset disabled={locked}><div className="voice-import-grid"><label>Speaker persona<select aria-label={`Persona for sample ${candidate.id}`} value={candidate.persona_id??''} disabled={mixed} onChange={event=>onChange({persona_id:event.target.value||null,reviewed:false})}><option value="">Mixed / unassigned</option>{personas.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label><label>Sample language<select aria-label={`Language for sample ${candidate.id}`} value={candidate.language_id??''} onChange={event=>onChange({language_id:event.target.value||null,reviewed:false})}><option value="">Unknown</option><option value="mixed">Mixed languages · split or review</option>{importLanguages.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}{candidate.language_id&&!['mixed',...importLanguages.map(row=>row.id)].includes(candidate.language_id)&&<option value={candidate.language_id}>Other language · {candidate.language_id}</option>}</select></label></div>{candidate.enhanced_url&&<label>Version to save<select aria-label={`Version for sample ${candidate.id}`} value={candidate.variant} onChange={event=>onChange({variant:event.target.value as "original"|"enhanced",reviewed:false})}><option value="original">Original recording</option><option value="enhanced" disabled={cleanupTimingUncertain}>Light-cleanup derivative</option></select></label>}<label>Exact words spoken<textarea aria-label={`Transcript for sample ${candidate.id}`} rows={3} maxLength={5000} value={candidate.transcript} onChange={event=>onChange({transcript:event.target.value,reviewed:false})}/><small>Keep the actual words in their original language. Do not add delivery instructions.</small></label><label className="check-label voice-import-confirm"><input type="checkbox" aria-label={`Confirm sample ${candidate.id} was reviewed`} checked={candidate.reviewed&&!mixed&&!needsSpeakerCheck} disabled={mixed||needsSpeakerCheck} onChange={event=>onChange({reviewed:event.target.checked})}/>I listened and checked the single speaker, exact words and language{delivery?.status==='suggested'?' and the selected delivery':''}</label></fieldset>
    <details className="voice-import-sample-options" open={mixed||needsSpeakerCheck||undefined}><summary>{mixed||needsSpeakerCheck?'Choose one speaking turn and save the trim':'Adjust boundaries, style or speaker (optional)'}</summary><fieldset disabled={locked}><div className="voice-import-grid"><label>Sample start in imported audio (seconds)<input aria-label={`Start for sample ${candidate.id}`} type="number" min={candidate.parent_start??0} max={candidate.parent_end} step="any" value={candidate.start} onChange={event=>onChange({start:Number(event.target.value),reviewed:false})}/></label><label>Sample end in imported audio (seconds)<input aria-label={`End for sample ${candidate.id}`} type="number" min={candidate.parent_start??0} max={candidate.parent_end} step="any" value={candidate.end} onChange={event=>onChange({end:Number(event.target.value),reviewed:false})}/></label></div><div className="voice-import-grid"><label>Performed emotion<select aria-label={`Emotion for sample ${candidate.id}`} value={candidate.emotion} onChange={event=>onChange({emotion:event.target.value as VoiceEmotion,reviewed:false})}>{VOICE_EMOTIONS.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label><label>Speech type<select aria-label={`Speech type for sample ${candidate.id}`} value={candidate.speech_type} onChange={event=>onChange({speech_type:event.target.value as SpeechType,reviewed:false})}>{SPEECH_TYPES.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label></div><label className="check-label"><input type="checkbox" checked={candidate.voice_effects??false} onChange={event=>onChange({voice_effects:event.target.checked})}/>Intentional voice effect / character processing</label></fieldset>
    <div className="voice-import-inline-actions"><button type="button" className="text-button" disabled={locked||mixed} onClick={onSplit}><Scissors size={14}/>Assign this phrase to a new persona</button><button type="button" className="button small" disabled={locked||dirty||mixed||!enhancementReady} onClick={onEnhance}><Sparkles size={14}/>Create light-cleanup version</button></div>{!enhancementReady&&<p className="voice-import-help">Optional cleanup tools can be selected in Local analysis tools above.</p>}{mixed&&<p className="voice-import-help">Changing the persona name does not separate voices. Select one uninterrupted speaking turn with the start and end controls, then save the trim to check it again. Simultaneous voices stay excluded.</p>}
</details>
    <details><summary>Measured recording quality and source details</summary><dl className="voice-import-quality">{quality.map(([key,value])=><div key={key}><dt>{key.replaceAll('_',' ')}</dt><dd>{typeof value==='number'?Number(value.toFixed(4)).toString():String(value)}</dd></div>)}{enhancement.map(([key,value])=><div key={`enhance-${key}`}><dt>Cleanup · {key.replaceAll('_',' ')}</dt><dd>{typeof value==='number'?Number(value.toFixed(4)).toString():String(value)}</dd></div>)}<div><dt>Original source time</dt><dd>{importTime(candidate.source_start)} → {importTime(candidate.source_end)}</dd></div><div><dt>Variant</dt><dd>{candidate.variant}</dd></div>{candidate.language_confidence!=null&&<div><dt>Language confidence (model estimate)</dt><dd>{(candidate.language_confidence*100).toFixed(0)}%</dd></div>}</dl></details>
  </article>;
}

function soloAudio(element:HTMLAudioElement){element.closest('.voice-import-workspace')?.querySelectorAll<HTMLAudioElement>('audio').forEach(other=>{if(other!==element)other.pause();});}

function qualityRows(value:unknown,prefix=''):Array<[string,string|number|boolean]>{if(!value||typeof value!=='object')return [];return Object.entries(value).flatMap(([key,item]):Array<[string,string|number|boolean]>=>{const label=prefix?`${prefix} · ${key}`:key;if(['string','number','boolean'].includes(typeof item))return [[label,item as string|number|boolean]];if(Array.isArray(item))return item.length&&item.every(row=>typeof row==='string')?[[label,item.join('; ')]]:[];return item&&typeof item==='object'?qualityRows(item,label):[];}).slice(0,35);}
