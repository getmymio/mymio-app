'use client';
import {PendingProfileSaveExit} from './pending-profile-save-exit';

import {Suspense,useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import dynamic from 'next/dynamic';
import {useSearchParams} from 'next/navigation';
import Link from '@/components/app-link';
import {ArrowDown,ArrowRight,ArrowUp,AudioLines,Check,LoaderCircle,Plus,Save,SlidersHorizontal,Trash2,X} from 'lucide-react';
import {API,api,mediaUrl,type Checkpoint,type GenerationOptions,type Health,type Profile,type Reference,type SpeechType,type VoiceEmotion,type VoiceSample} from '@/lib/api';
import {MAX_VOICE_SAMPLES,SPEECH_TYPES,VOICE_EMOTIONS,emotionName,sampleFor,speechTypeName} from '@/lib/voice-samples';
import {FISH_DRAMA3_CHECKPOINT,isReadyVoiceCheckpoint,preferredVoiceCheckpoint,runnableVoiceCheckpoints,speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import {useLeaveWarning} from '@/lib/use-leave-warning';
import {application} from '@/lib/application';
import {useHeart} from './workspace';
import {CompareVoiceTakes,listeningMessage,RecordingLanguage} from './recording-evidence';
import {VoiceCapture} from './voice-capture';
import {VoiceSourceTabs,type VoiceSource} from './voice-source-tabs';
import {VoiceOnboarding} from './voice-onboarding';
import {ModelPicker} from './model-picker';
import {VoiceGenerationControls,validGeneration,restoreGeneration,restoreSpeechModel} from './voice-generation-controls';
import {VoiceStyleCoverage,type VoiceStyleRequest} from './voice-style-guide';
import './voice-samples.css';
import {useInterfaceMode,AdvancedViewNotice} from './interface-mode';
import './voice-library-review.css';
import './voice-library-tasks.css';
import {ModelVoiceHandoff} from './workflow-next-steps';
import {ImportedVoiceCompletion} from './voice-import-completion';
import {VoicePackageTransfer} from './voice-package-transfer';
import {LibrarySearch,librarySearchKey} from './library-search';
import {NavigationOverflow} from './navigation-overflow';
import {VoiceGenerationSettingsModal,type VoiceGenerationSettings} from './voice-generation-settings-modal';
import {AudioGenerationReview} from './audio-generation-review';
import {savedReviewPreview,stageReviewAudition} from '@/lib/review-audition';
import type {ReviewPreview} from '@/lib/audio-generation-review';
import {isEverydayRecording,savedVoiceIssue,type VoiceNextStep} from '@/lib/setup-next-step';

const key=`mymio:voice-profile-draft:v1:${API}`;
const referenceDetailsKey=`mymio:reference-details-draft:v1:${API}`;
const problem=(error:unknown)=>error instanceof Error?error.message:'The voice profile could not be saved.';
const profileFingerprint=(profile:Omit<Profile,'id'>)=>JSON.stringify([profile.name.trim(),profile.reference_id,profile.checkpoint_id,profile.speed,(profile.samples??[]).map(sample=>[sample.reference_id,sample.emotion,sample.speech_type,(sample.label??'').trim()]),profile.generation?Object.fromEntries(Object.entries(profile.generation).sort(([left],[right])=>left.localeCompare(right))):null]);
type ProfileSaveReceipt={request_id:string;target:string;body:Omit<Profile,'id'|'request_id'>};
function readableProfileReceipt(value:unknown):value is ProfileSaveReceipt{
  if(!value||typeof value!=='object')return false;const receipt=value as ProfileSaveReceipt,body=receipt.body;
  return typeof receipt.request_id==='string'&&/^[0-9a-f]{32}$/.test(receipt.request_id)&&typeof receipt.target==='string'&&/^[a-zA-Z0-9_-]{0,80}$/.test(receipt.target)&&Boolean(body)&&typeof body.name==='string'&&body.name.trim().length>0&&body.name.length<=80&&typeof body.reference_id==='string'&&body.reference_id.length<=80&&typeof body.checkpoint_id==='string'&&body.checkpoint_id.length<=200&&Number.isFinite(body.speed)&&body.speed>=.5&&body.speed<=2&&Array.isArray(body.samples)&&body.samples.length<=12&&body.samples.every(sample=>typeof sample.reference_id==='string'&&VOICE_EMOTIONS.some(item=>item.id===sample.emotion)&&SPEECH_TYPES.some(item=>item.id===sample.speech_type))&&(body.generation==null||validGeneration(body.generation));
}
const signature=(name:string,reference:string,checkpoint:string,speed:number,samples:VoiceSample[],generation:GenerationOptions|null)=>JSON.stringify({name,reference,checkpoint,speed,samples,generation});
function Empty({title,text}:{title:string;text:string}){return <div className="empty-state"><AudioLines size={28}/><h3>{title}</h3><p>{text}</p></div>;}
function profileSamples(profile:Profile,references:Reference[]):VoiceSample[]{
  const rows=(profile.samples??[]).map(sample=>({...sample}));
  if(!rows.some(sample=>sample.reference_id===profile.reference_id)){
    const fallback=references.find(reference=>reference.id===profile.reference_id);
    rows.unshift({reference_id:profile.reference_id,emotion:'neutral',speech_type:'normal',label:fallback?.name});
  }
  return rows;
}
function voiceNextStep(profile:Profile,primary:Reference|undefined,checkpoints:Checkpoint[],health:Health|null):VoiceNextStep|null {
  if(!health)return {message:'Start Mymio from its desktop launcher, then reconnect to test this voice.',label:'Check connection',offline:true};
  const issue=savedVoiceIssue(profile,primary,checkpoints);
  if(issue?.href)return issue;
  if(!speechRuntimeAvailable(health,checkpoints,profile.checkpoint_id))return {message:'Set up this voice’s speech runtime before generating a preview.',label:'Open speech setup',href:'/settings/#setup-help'};
  return issue;
}

function SavedVoiceReadiness({next,profile,references}:{next:VoiceNextStep|null;profile:Profile;references:Reference[]}){
  const takes=profileSamples(profile,references).map(sample=>references.find(item=>item.id===sample.reference_id));
  const listening=takes.find(item=>item&&listeningMessage(item));
  const incomplete=takes.find(item=>item&&item.id!==profile.reference_id&&!item.transcript.trim());
  return <div className={`voice-profile-readiness ${next?'needs-attention':'can-preview'}`} aria-label="Voice readiness">
    <strong>{next?'Needs attention':'Ready for a private preview'}</strong>
    {next?<p>{next.message}</p>:<>
      {takes.includes(undefined)&&<p>Edit this profile to replace a missing style recording.</p>}
      {incomplete&&<p>Add the exact words for {incomplete.name} before using that style. <a href={'?section=recordings#reference-recording-'+incomplete.id}>Review recording</a></p>}
      {Boolean(profile.pending_speaker_references?.length)&&<p>Edit this voice to compare its pending takes with the Everyday recording.</p>}
      {listening&&listening!==incomplete&&<p>{listening.name} · {listeningMessage(listening)} <a href={'?section=recordings#reference-recording-'+listening.id}>Review recording</a></p>}
    </>}
  </div>;
}
function ReferenceDetailsEditor({reference,onClose,returnToDraft}:{reference:Reference;onClose:()=>void;returnToDraft:boolean}){
  const {health,refresh}=useHeart();
  const [name,setName]=useState(reference.name),[transcript,setTranscript]=useState(reference.transcript),[language,setLanguage]=useState(reference.language_id??''),[listened,setListened]=useState(Boolean(reference.listening_confirmed));
  const [preserve,setPreserve]=useState(Boolean(reference.preserve_performance));
  const [confirmed,setConfirmed]=useState({name:reference.name,transcript:reference.transcript,language:reference.language_id??'',listened:Boolean(reference.listening_confirmed),preserve:Boolean(reference.preserve_performance)});
  const [busy,setBusy]=useState<'save'|'refresh'|''>(''),[verify,setVerify]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[storageError,setStorageError]=useState(''),[ready,setReady]=useState(false);
  const mounted=useRef(false),operation=useRef<AbortController|null>(null),nameField=useRef<HTMLInputElement>(null),transcriptField=useRef<HTMLTextAreaElement>(null);
  const dirty=name!==confirmed.name||transcript!==confirmed.transcript||language!==confirmed.language||listened!==confirmed.listened||preserve!==confirmed.preserve;
  useLeaveWarning(Boolean(busy)||Boolean(storageError&&dirty),'Your recording details are still being saved or cannot be kept as a browser draft. Stay here until the save is confirmed.');
  useEffect(()=>{
    mounted.current=true;
    try{const raw=sessionStorage.getItem(referenceDetailsKey);if(raw&&raw.length<=16000){const draft=JSON.parse(raw);if(draft.id===reference.id&&typeof draft.name==='string'&&draft.name.length<=80&&typeof draft.transcript==='string'&&draft.transcript.length<=5000){setName(draft.name);setTranscript(draft.transcript);if(typeof draft.language==='string')setLanguage(draft.language);if(typeof draft.listened==='boolean')setListened(draft.listened);if(typeof draft.preserve==='boolean')setPreserve(draft.preserve);setVerify(draft.unconfirmed===true);setNotice('Your unfinished recording details were restored. The profile draft is kept separately.');}}}catch{setStorageError('This browser could not restore the recording edit. Keep this page open until you save it.');}
    setReady(true);
    return()=>{mounted.current=false;operation.current?.abort();};
  },[reference.id]);
  useEffect(()=>{
    if(!ready)return;
    const frame=requestAnimationFrame(()=>(returnToDraft?transcriptField.current:nameField.current)?.focus());
    return()=>cancelAnimationFrame(frame);
  },[ready,returnToDraft]);
  useEffect(()=>{if(!ready)return;try{if(dirty||verify||busy==='save')sessionStorage.setItem(referenceDetailsKey,JSON.stringify({id:reference.id,name,transcript,language,listened,preserve,unconfirmed:verify||busy==='save'}));else sessionStorage.removeItem(referenceDetailsKey);setStorageError('');}catch{setStorageError('This browser cannot keep the recording edit. Keep this page open until you save it.');}},[ready,reference.id,name,transcript,language,listened,preserve,verify,busy,dirty]);
  function edit(change:()=>void){change();setError('');setNotice('');}
  async function recheck(){
    if(busy||verify)return;
    const controller=new AbortController();operation.current=controller;setBusy('refresh');setError('');
    try{const result=await api<Reference>(`/api/references/${reference.id}/speaker-check`,{method:'POST',signal:controller.signal});await refresh();if(mounted.current)setNotice(listeningMessage(result)||'Speaker check complete.');}
    catch(failure){if(mounted.current)setError(problem(failure));}
    finally{operation.current=null;if(mounted.current)setBusy('');}
  }
  function close(){if(busy||verify)return;try{sessionStorage.removeItem(referenceDetailsKey);}catch{}onClose();}
  async function submit(event?:FormEvent,checking=false){
    event?.preventDefault();if(!ready||busy||!health||!checking&&(verify||!dirty||!name.trim()||!transcript.trim()))return;
    const controller=new AbortController();operation.current=controller;let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    setBusy(checking?'refresh':'save');setError('');setNotice('');
    if(!checking){try{sessionStorage.setItem(referenceDetailsKey,JSON.stringify({id:reference.id,name,transcript,language,listened,preserve,unconfirmed:true}));}catch{setStorageError('This browser cannot keep the recording edit. Keep this page open until you save it.');}}
    try{
      const value=checking?(await api<Reference[]>('/api/references',{signal:controller.signal})).find(item=>item.id===reference.id):await api<Reference>(`/api/references/${encodeURIComponent(reference.id)}`,{method:'PATCH',body:JSON.stringify({name:name.trim(),transcript,...(language!==confirmed.language?{language_id:language||null}:{}),...(listened!==confirmed.listened?{listened}:{}),...(preserve!==confirmed.preserve?{preserve_performance:preserve}:{})}),signal:controller.signal});
      if(!mounted.current||controller.signal.aborted)return;
      if(!value){setVerify(false);throw new Error('This recording is no longer in the saved library. Your edited text is kept here.');}
      setConfirmed({name:value.name,transcript:value.transcript,language:value.language_id??'',listened:Boolean(value.listening_confirmed),preserve:Boolean(value.preserve_performance)});setVerify(false);
      if(!checking){setName(value.name);setTranscript(value.transcript);setLanguage(value.language_id??'');setListened(Boolean(value.listening_confirmed));setPreserve(Boolean(value.preserve_performance));setNotice('Recording details saved. These changes apply wherever this recording is used.');}
      else setNotice(value.name===name&&value.transcript===transcript&&(value.language_id??'')===language&&Boolean(value.listening_confirmed)===listened&&Boolean(value.preserve_performance)===preserve?'Heart confirms these recording details are saved.':'Saved details checked. Your pending text is kept; review it and save when ready.');
      await refresh();
    }catch(failure){if(mounted.current){const text=problem(failure),uncertain=!checking&&(expired||controller.signal.aborted||text.includes('unreachable')||failure instanceof SyntaxError||failure instanceof TypeError);if(uncertain)setVerify(true);setError(expired?'Heart did not confirm this action. Refresh saved recording details before retrying; your edited text is kept.':`${text} Your edited text is kept.`);}}
    finally{clearTimeout(timer);operation.current=null;if(mounted.current)setBusy('');}
  }
  return <form className="voice-reference-editor" aria-label={`Edit recording details for ${reference.name}`} aria-busy={Boolean(busy)} onSubmit={event=>void submit(event)}>
    <h3>Edit recording details</h3><p>Changes apply wherever this recording is used.</p>
    {error&&<p className="notice error-text" role="alert">{error}</p>}{notice&&<p className="notice" role="status">{notice}</p>}{storageError&&<p className="notice error-text" role="alert">{storageError}</p>}
    <fieldset disabled={!ready||Boolean(busy)}><label>Recording display name<input ref={nameField} required maxLength={80} value={name} onChange={event=>edit(()=>setName(event.target.value))}/></label><label>Exact recording transcript<textarea ref={transcriptField} required maxLength={5000} rows={5} value={transcript} onChange={event=>edit(()=>{setTranscript(event.target.value);setListened(false);})}/></label><small>Enter only the words actually heard in this recording. Keep their original language; style directions belong in the speaking-style controls.</small><RecordingLanguage value={language} onChange={next=>edit(()=>{setLanguage(next);setListened(false);})}/>
    {typeof reference.preserve_performance==='boolean'&&<label className="check-label"><input type="checkbox" checked={preserve} onChange={event=>edit(()=>setPreserve(event.target.checked))}/> Preserve vocal texture during generation</label>}
    {typeof reference.preserve_performance==='boolean'&&<small>Use this take’s natural rasp and attack when cloning expressive speech. Try it on a shout and compare the preview.</small>}
    {(listeningMessage(reference)||listened)&&<label><input type="checkbox" checked={listened} onChange={event=>edit(()=>setListened(event.target.checked))}/> I listened and heard one person say these words</label>}
    <details hidden={!['average','single-channel'].includes(reference.normalization?.channel_selection?.method??'')}><summary>Listen to the stereo channels</summary>{['left','right'].map(side=><label key={side}>{side==='left'?'Left microphone':'Right microphone'}<audio aria-label={side+' channel'} controls preload="none" src={mediaUrl('/api/references/'+encodeURIComponent(reference.id)+'/channel/'+side)}/></label>)}</details><button type="button" className="text-button" disabled={!health||verify} onClick={()=>void recheck()}>Check recording with local speaker tools</button></fieldset>
    {verify&&<p className="voice-reference-verify" role="status">The previous save is unconfirmed. Refresh saved recording details before retrying or closing this edit. Your pending text will stay here.</p>}
    <div className="voice-profile-actions"><button type="submit" className="button primary small" disabled={!health||!ready||Boolean(busy)||verify||!dirty||!name.trim()||!transcript.trim()}>{busy==='save'?<LoaderCircle size={14} className="spin"/>:<Save size={14}/>}Save recording changes</button><button type="button" className="button small" disabled={Boolean(busy)||verify} onClick={close}>{returnToDraft?(dirty?'Discard recording edits and return':'Return to voice draft'):'Cancel'}</button>{verify&&<button type="button" className="button small" disabled={!health||Boolean(busy)} onClick={()=>void submit(undefined,true)}>{busy==='refresh'?<LoaderCircle size={14} className="spin"/>:null}Refresh saved recording details</button>}</div>
  </form>;
}
const MediaImport=dynamic(()=>import('./voice-import').then(module=>module.VoiceImportWorkspace),{
  loading:()=> <p role="status" className="workspace-loading">Opening media import…</p>,
});
type LibraryTask='voices'|'create'|'recordings'|'review';

// Next links can change the query on the same page without a browser history event.
function VoiceLocationObserver({onChange}:{onChange:()=>void}){
  const search=useSearchParams();
  useEffect(onChange,[search,onChange]);
  return null;
}

export function VoiceLibrary({onMediaActive}:{onMediaActive:(active:boolean)=>void}){
  const {advanced}=useInterfaceMode();
  const {profiles,references,checkpoints,refresh,notify,health,refreshing,resourceError}=useHeart();
  const [libraryLoaded,setLibraryLoaded]=useState(false);
  useEffect(()=>{if(health&&!refreshing&&!resourceError)setLibraryLoaded(true);},[health,refreshing,resourceError]);
  const [name,setName]=useState(''),[reference,setReference]=useState(''),[checkpointChoice,setCheckpoint]=useState<string|null>(null);
  const [speakerConfirmations,setSpeakerConfirmations]=useState<string[]>([]);
  const [speed,setSpeed]=useState(1),[samples,setSamples]=useState<VoiceSample[]>([]),[addReference,setAddReference]=useState('');
  const [generation,setGeneration]=useState<GenerationOptions|null>(null);
  const [generationSettingsId,setGenerationSettingsId]=useState('');
  const [libraryTab,setLibraryTab]=useState<LibraryTask>('voices');
  const [source,setSource]=useState<VoiceSource>('record'),[mediaVisited,setMediaVisited]=useState(false);
  const mediaVisible=libraryTab==='create'&&source==='media';
  useEffect(()=>{onMediaActive(mediaVisible);},[mediaVisible,onMediaActive]);
  const lastLocation=useRef(''),captureBusyRef=useRef(false);
  const [reviewVisited,setReviewVisited]=useState(false);
  const [voiceQuery,setVoiceQuery]=useState(''),[recordingQuery,setRecordingQuery]=useState('');

  const [reviewPreview,setReviewPreview]=useState<ReviewPreview|null>(null);
  const [captureBusy,setCaptureBusy]=useState(false);
  const captureStateChanged=useCallback((active:boolean)=>{captureBusyRef.current=active;setCaptureBusy(active);},[]);
  useEffect(()=>{setReviewPreview(savedReviewPreview());},[reviewVisited]);
  const [requestedCheckpoint,setRequestedCheckpoint]=useState('');
  const [requestedVoice,setRequestedVoice]=useState(''),focusedRequestedVoice=useRef('');
  const [requestedRecording,setRequestedRecording]=useState(''),focusedRequestedRecording=useRef('');
  const [savedProfile,setSavedProfile]=useState<Profile|null>(null),savedHeading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{if(savedProfile)setVoiceQuery('');},[savedProfile]);
  const [styleRequest,setStyleRequest]=useState<VoiceStyleRequest|null>(null),styleSequence=useRef(0);
  const [referenceEditId,setReferenceEditId]=useState(''),[returnToVoiceDraft,setReturnToVoiceDraft]=useState(false),referenceButtons=useRef(new Map<string,HTMLButtonElement>());
  const [editingId,setEditingId]=useState(''),[editingBase,setEditingBase]=useState(''),[pendingEdit,setPendingEdit]=useState('');
  const [saving,setSaving]=useState(false),[checkingSave,setCheckingSave]=useState(false),[verifySave,setVerifySave]=useState(false),[retryWarning,setRetryWarning]=useState(false),[profileReceipt,setProfileReceipt]=useState<ProfileSaveReceipt|null>(null),[beforeMatches,setBeforeMatches]=useState<string[]>([]),[recoveredMatches,setRecoveredMatches]=useState<Profile[]>([]),[error,setError]=useState(''),[notice,setNotice]=useState(''),[draftReady,setDraftReady]=useState(false),[draftError,setDraftError]=useState('');
  const mounted=useRef(false),revision=useRef(0),operation=useRef<AbortController|null>(null),form=useRef<HTMLFormElement>(null),nameInput=useRef<HTMLInputElement>(null);
  const ready=checkpoints.filter(isReadyVoiceCheckpoint);
  const primary=references.find(item=>item.id===reference);
  const defaultModel=preferredVoiceCheckpoint(runnableVoiceCheckpoints(health,checkpoints),primary?.language_id)
    ??preferredVoiceCheckpoint(checkpoints,primary?.language_id);
  const checkpoint=checkpointChoice??defaultModel?.id??'';
  const usesFish=checkpoint===FISH_DRAMA3_CHECKPOINT;
  const fishFixedDuration=usesFish&&generation?.duration!=null;
  const fishReady=ready.some(model=>model.id===FISH_DRAMA3_CHECKPOINT);
  const selectedModel=ready.find(item=>item.id===checkpoint);
  const requestedModel=ready.find(item=>item.id===requestedCheckpoint);
  const recoverModel=!advanced&&!selectedModel&&Boolean(health)&&!refreshing&&!resourceError;
  const committedConfirmations=profiles.find(p=>p.id===editingId)?.speaker_confirmations??[];
  const confirmationChanged=JSON.stringify(committedConfirmations)!==JSON.stringify(speakerConfirmations);
  const dirty=editingId?confirmationChanged||signature(name,reference,checkpoint,speed,samples,generation)!==editingBase:Boolean(name||reference||samples.length||generation||checkpointChoice!==null);
  const draftLocked=saving||checkingSave||verifySave||Boolean(profileReceipt&&retryWarning);
  useLeaveWarning(saving||checkingSave||Boolean(draftError&&(dirty||verifySave||profileReceipt)),'Your voice profile is still being saved or cannot be kept as a browser draft. Stay here until it is saved.');
  const change=()=>{revision.current++;setError('');setNotice('');setSavedProfile(null);};
  useEffect(()=>{for(const section of ['voices','create','recordings','review'])if(section!==libraryTab)document.querySelectorAll<HTMLMediaElement>(`#voice-library-panel-${section} audio`).forEach(player=>player.pause());},[libraryTab]);
  useEffect(()=>{
    if(mediaVisible)document.querySelectorAll<HTMLMediaElement>('.voice-manual-path audio').forEach(player=>player.pause());
  },[mediaVisible]);
  useEffect(()=>{
    if(libraryTab!=='create'||!draftReady)return;
    let frame=0;
    const focusDestination=()=>{
      const hash=window.location.hash;
      if(!['#create-voice-profile','#your-voice','#voice-record-source','#voice-upload-source'].includes(hash))return;
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(()=>{
        const profile=hash==='#create-voice-profile';
        const section=profile?form.current:document.getElementById('add-voice-sources');
        const target=profile?nameInput.current:section?.querySelector<HTMLElement>('[aria-selected="true"]');
        section?.scrollIntoView({block:'start'});
        target?.focus({preventScroll:true});
      });
    };
    focusDestination();
    window.addEventListener('hashchange',focusDestination);
    return()=>{cancelAnimationFrame(frame);window.removeEventListener('hashchange',focusDestination);};
  },[libraryTab,draftReady]);
  useEffect(()=>{
    if(!savedProfile)return;
    setLibraryTab('voices');
    const frame=requestAnimationFrame(()=>{savedHeading.current?.scrollIntoView({block:'start'});savedHeading.current?.focus({preventScroll:true});});
    return()=>cancelAnimationFrame(frame);
  },[savedProfile]);
  const readLocation=useCallback(()=>{
      const url=new URL(window.location.href),query=url.searchParams,value=query.get('checkpoint'),voice=query.get('voice'),section=query.get('section');
      if(lastLocation.current===url.href)return;
      const initial=!lastLocation.current;
      if(!initial&&captureBusyRef.current){
        window.history.replaceState(null,'',lastLocation.current);
        return;
      }
      let fragment='';try{fragment=decodeURIComponent(url.hash.slice(1));}catch{}
      if(fragment==='create-voices-from-video'){
        query.set('section','create');query.set('source','media');
        window.history.replaceState(null,'',url.href);
      }
      lastLocation.current=url.href;
      const voiceTarget=fragment.startsWith('voice-profile-')?fragment.slice('voice-profile-'.length):voice;
      setRequestedCheckpoint(value&&/^[a-zA-Z0-9_-]{1,100}$/.test(value)?value:'');setRequestedVoice(voiceTarget&&/^[a-zA-Z0-9_-]{1,80}$/.test(voiceTarget)?voiceTarget:'');
      const recordingTarget=fragment.startsWith('reference-recording-')?fragment.slice('reference-recording-'.length):'';
      setRequestedRecording(/^[a-zA-Z0-9_-]{1,80}$/.test(recordingTarget)?recordingTarget:'');
      if(fragment==='reference-recordings'||fragment.startsWith('reference-recording-')){
        if(fragment.startsWith('reference-recording-'))setRecordingQuery('');
        setLibraryTab('recordings');
      }
      else if(fragment.startsWith('voice-profile-'))setLibraryTab('voices');
      else if(['your-voice','voice-record-source','voice-upload-source','create-voice-profile'].includes(fragment)){
        setLibraryTab('create');
        setSource(fragment==='voice-upload-source'?'upload':fragment==='create-voice-profile'&&query.get('source')==='upload'?'upload':'record');
      }
      else if(section==='create'||fragment==='create-voices-from-video'||!section&&value){
        const id=query.get('source');
        setLibraryTab('create');setSource(id==='media'||id==='upload'?id:'record');
        if(id==='media')setMediaVisited(true);
      }
      else if(section==='review'){setReviewVisited(true);setLibraryTab('review');}
      else if(section==='recordings'||section==='voices')setLibraryTab(section);
      else if(voice||!initial)setLibraryTab('voices');
      window.dispatchEvent(new Event('mymio:voices-location'));
  },[]);
  useEffect(()=>{
    readLocation();
    window.addEventListener('popstate',readLocation);window.addEventListener('hashchange',readLocation);
    return()=>{window.removeEventListener('popstate',readLocation);window.removeEventListener('hashchange',readLocation);};
  },[readLocation]);
  useEffect(()=>{
    if(!requestedVoice){focusedRequestedVoice.current='';return;}
    const location=new URL(window.location.href),section=location.searchParams.get('section');
    if(location.hash!==`#voice-profile-${requestedVoice}`&&(section&&section!=='voices'||location.hash&&location.hash!=='#my-voice-profiles'))return;
    if(focusedRequestedVoice.current===requestedVoice||!profiles.some(profile=>profile.id===requestedVoice))return;
    setVoiceQuery('');
    setLibraryTab('voices');
    const frame=requestAnimationFrame(()=>{
      const card=document.getElementById(`voice-profile-${requestedVoice}`);
      if(!card)return;
      card.focus({preventScroll:true});card.scrollIntoView({block:'start'});
      focusedRequestedVoice.current=requestedVoice;
    });
    return()=>cancelAnimationFrame(frame);
  },[requestedVoice,profiles]);
  useEffect(()=>{
    if(!requestedRecording){focusedRequestedRecording.current='';return;}
    if(libraryTab!=='recordings'||focusedRequestedRecording.current===requestedRecording||!references.some(item=>item.id===requestedRecording))return;
    const frame=requestAnimationFrame(()=>{
      const card=document.getElementById(`reference-recording-${requestedRecording}`);
      if(!card)return;
      card.scrollIntoView({block:'start'});card.focus({preventScroll:true});
      focusedRequestedRecording.current=requestedRecording;
    });
    return()=>cancelAnimationFrame(frame);
  },[libraryTab,references,requestedRecording]);
  useEffect(()=>{
    mounted.current=true;
    try{
      const raw=sessionStorage.getItem(key);
      if(raw){
        if(raw.length>120000)throw new Error('Oversized voice draft');
        const value=JSON.parse(raw);
        const migrated=Boolean(value.generation&&'nfe_step' in value.generation)||/^(f5|e2tts)[-_]/i.test(value.checkpoint??'');
        if(value.profileReceipt?.body){const body=value.profileReceipt.body;value.profileReceipt={...value.profileReceipt,body:{...body,checkpoint_id:restoreSpeechModel(body.checkpoint_id),generation:restoreGeneration(body.generation)}};}
        if(typeof value.name!=='string'||value.name.length>80||typeof value.reference!=='string'||typeof value.checkpoint!=='string'||!Number.isFinite(value.speed)||value.speed<.5||value.speed>2||!Array.isArray(value.samples)||value.samples.length>12||!value.samples.every((sample:VoiceSample)=>typeof sample.reference_id==='string'&&VOICE_EMOTIONS.some(item=>item.id===sample.emotion)&&SPEECH_TYPES.some(item=>item.id===sample.speech_type)))throw new Error('Invalid voice draft');
        const location=new URL(window.location.href);if(!location.searchParams.has('voice')&&!location.searchParams.has('section')&&!location.hash)setLibraryTab('create');
        const restoredCheckpoint=value.autoCheckpoint===true&&!value.editingId?null:restoreSpeechModel(value.checkpoint);
        if(Array.isArray(value.speakerConfirmations))setSpeakerConfirmations(value.speakerConfirmations.filter((v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)).slice(0,11));setRetryWarning(value.retryUnconfirmed===true);setName(value.name);setReference(value.reference);setCheckpoint(restoredCheckpoint);setSpeed(value.speed);setSamples(value.samples);setGeneration(restoreGeneration(value.generation));if(typeof value.editingId==='string')setEditingId(value.editingId);if(typeof value.editingBase==='string')setEditingBase(value.editingBase);if(readableProfileReceipt(value.profileReceipt)){const receipt=value.profileReceipt;setProfileReceipt(receipt);setSpeakerConfirmations(receipt.body.speaker_confirmations??[]);setName(receipt.body.name);setReference(receipt.body.reference_id);setCheckpoint(receipt.body.checkpoint_id);setSpeed(receipt.body.speed);setSamples(receipt.body.samples??[]);setGeneration(receipt.body.generation??null);setEditingId(receipt.target);setVerifySave(true);}setBeforeMatches(Array.isArray(value.beforeMatches)?value.beforeMatches.filter((id:unknown)=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,80}$/.test(id)).slice(0,1000):[]);if(value.unconfirmed===true)setVerifySave(true);setNotice(value.unconfirmed===true?'Your pending profile save was restored. Refresh saved profiles before retrying; your exact draft is kept.':'Your unfinished voice profile and sample choices were restored in this browser tab.');if(migrated)setNotice('Your recordings, sample choices and speed were restored. This draft now uses OmniVoice with its standard 32-step settings; a saved random seed is kept.');
      }
    }catch{try{sessionStorage.removeItem(key);}catch{}setDraftError('The unfinished profile draft could not be restored. Your saved recordings and profiles are kept.');}
    setDraftReady(true);
    return()=>{mounted.current=false;operation.current?.abort();};
  },[]);
  useEffect(()=>{if(!draftReady)return;try{if(dirty||verifySave||saving||profileReceipt)sessionStorage.setItem(key,JSON.stringify({name,reference,checkpoint,autoCheckpoint:checkpointChoice===null,speed,samples,generation,speakerConfirmations,editingId,editingBase,unconfirmed:verifySave||saving,retryUnconfirmed:retryWarning,profileReceipt,beforeMatches}));else sessionStorage.removeItem(key);}catch{setDraftError('This browser could not keep the profile draft. Keep this page open until you save it.');}},[draftReady,dirty,name,reference,checkpoint,checkpointChoice,speed,samples,generation,speakerConfirmations,editingId,editingBase,verifySave,saving,retryWarning,profileReceipt,beforeMatches]);
  useEffect(()=>{if(referenceEditId)return;try{const raw=sessionStorage.getItem(referenceDetailsKey);if(!raw||raw.length>16000)return;const draft=JSON.parse(raw);if(typeof draft.id==='string'&&references.some(item=>item.id===draft.id))setReferenceEditId(draft.id);}catch{}},[references,referenceEditId]);
  function writeLocation(task:LibraryTask,method?:VoiceSource,replace=false){
    const url=new URL(window.location.href);
    url.hash='';url.searchParams.set('section',task);
    if(method)url.searchParams.set('source',method);else url.searchParams.delete('source');
    if(method!=='media'&&url.searchParams.has('import'))for(const key of ['import','persona','language'])url.searchParams.delete(key);
    if(url.href!==window.location.href){
      if(replace)window.history.replaceState(null,'',url.href);else window.history.pushState(null,'',url.href);
      readLocation();
    }
  }
  function selectSource(next:VoiceSource){
    if(captureBusyRef.current||saving||checkingSave)return;
    writeLocation('create',next);
  }
  const focusForm=(target?:HTMLElement|null)=>{setLibraryTab('create');setSource(source==='upload'?'upload':'record');writeLocation('create',source==='upload'?'upload':undefined,true);requestAnimationFrame(()=>{
    const field=target??nameInput.current;
    field?.scrollIntoView({block:'center',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});field?.focus({preventScroll:true});
  });};
  function navigateLibrary(next:LibraryTask,focusSource=false){
    if(captureBusyRef.current)return;
    if(next==='review')setReviewVisited(true);
    setLibraryTab(next);writeLocation(next,next==='create'&&source!=='record'?source:undefined);
    requestAnimationFrame(()=>{
      const target=focusSource?document.querySelector<HTMLElement>('#add-voice-sources [aria-selected="true"]'):document.getElementById(`voice-library-tab-${next}`);
      target?.focus({preventScroll:!focusSource});
    });
  }
  function reset(){setSpeakerConfirmations([]);navigateLibrary('voices');change();setVerifySave(false);setRetryWarning(false);setProfileReceipt(null);setBeforeMatches([]);setRecoveredMatches([]);setName('');setReference('');setCheckpoint(null);setSpeed(1);setSamples([]);setGeneration(null);setEditingId('');setEditingBase('');setPendingEdit('');setAddReference('');}
  function choosePrimary(identifier:string){
    if(identifier&&!samples.some(sample=>sample.reference_id===identifier)&&samples.length>=MAX_VOICE_SAMPLES){setError('Remove one sample before adding another primary recording. A voice can use up to 12 recordings.');return;}
    change();setReference(identifier);
    const selected=references.find(item=>item.id===identifier);
    if(selected)setSamples(current=>current.some(sample=>sample.reference_id===identifier)?current:[...current,sampleFor(selected)]);
  }
  function addSample(identifier:string){
    const selected=references.find(item=>item.id===identifier);
    if(!selected||samples.some(sample=>sample.reference_id===identifier))return;
    if(samples.length>=MAX_VOICE_SAMPLES){setError('This profile already has 12 recordings. Remove one before adding another.');return;}
    change();setSamples(current=>[...current,sampleFor(selected)]);setAddReference('');if(!reference)setReference(identifier);
  }
  function captured(identifier:string,delivery?:{emotion:VoiceEmotion;speech_type:SpeechType}){
    if(draftLocked){setNotice('The recording is saved in your library. Finish confirming the pending profile save before adding this take to its draft.');return;}
    change();
    setSamples(current=>{
      if(current.some(sample=>sample.reference_id===identifier)||current.length>=MAX_VOICE_SAMPLES)return current;
      return [...current,{reference_id:identifier,emotion:delivery?.emotion??'neutral',speech_type:delivery?.speech_type??'normal'}];
    });
    if(!reference)setReference(identifier);
    if(samples.length>=MAX_VOICE_SAMPLES)setNotice('The recording was saved in your library. This profile already has 12 samples; remove one to add it.');
  }
  function patchSample(identifier:string,patch:Partial<VoiceSample>){change();setSamples(current=>current.map(sample=>sample.reference_id===identifier?{...sample,...patch}:sample));}
  function moveSample(index:number,direction:-1|1){change();setSamples(current=>{const next=[...current],target=index+direction;if(target<0||target>=next.length)return current;[next[index],next[target]]=[next[target],next[index]];return next;});}
  function collectStyle(emotion:VoiceEmotion,speechType:SpeechType){selectSource('record');setStyleRequest({id:`collect-${++styleSequence.current}`,emotion,speech_type:speechType,prompt:''});requestAnimationFrame(()=>document.getElementById('your-voice')?.scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'}));}
  function editReference(identifier:string,fromDraft=false){
    if(captureBusyRef.current)return;
    const target=referenceEditId||identifier;
    if(fromDraft)setReturnToVoiceDraft(true);
    navigateLibrary('recordings');setReferenceEditId(target);
    requestAnimationFrame(()=>{
      const card=document.getElementById(`reference-recording-${target}`);
      card?.scrollIntoView({block:'center',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
      if(fromDraft)card?.querySelector<HTMLTextAreaElement>('textarea')?.focus({preventScroll:true});
    });
  }
  function closeReference(){
    const identifier=referenceEditId;setReferenceEditId('');
    if(returnToVoiceDraft){setReturnToVoiceDraft(false);focusForm(form.current?.querySelector<HTMLButtonElement>('button[type="submit"]:enabled')??null);return;}
    requestAnimationFrame(()=>referenceButtons.current.get(identifier)?.focus({preventScroll:true}));
  }
  function removeSample(identifier:string){change();const remaining=samples.filter(sample=>sample.reference_id!==identifier);setSamples(remaining);if(reference===identifier)setReference(remaining[0]?.reference_id??'');}
  function loadProfile(identifier:string){
    const profile=profiles.find(item=>item.id===identifier);if(!profile)return;
    const next=profileSamples(profile,references),options=restoreGeneration(profile.generation);change();setSpeakerConfirmations(profile.speaker_confirmations??[]);setEditingId(profile.id);setName(profile.name);setReference(profile.reference_id);setCheckpoint(profile.checkpoint_id);setSpeed(profile.speed);setSamples(next);setGeneration(options);setEditingBase(signature(profile.name,profile.reference_id,profile.checkpoint_id,profile.speed,next,options));setPendingEdit('');focusForm();
  }
  function requestEdit(identifier:string){if(draftLocked)return;if(editingId===identifier){focusForm();return;}if(dirty){setPendingEdit(identifier);setNotice('Your unfinished profile is kept. Save it or discard the draft before editing another profile.');focusForm();return;}loadProfile(identifier);}
  function openGenerationSettings(identifier:string){
    if(draftLocked)return;
    if(editingId===identifier&&dirty){setNotice('Finish saving or cancel the open profile edit before changing this voice’s settings. Your profile draft is kept.');focusForm();return;}
    setGenerationSettingsId(identifier);
  }
  function generationSettingsSaved(value:VoiceGenerationSettings){
    if(editingId===value.profile_id){
      setSpeed(value.speed);setGeneration(value.generation);
      setEditingBase(signature(name,reference,checkpoint,value.speed,samples,value.generation));
    }
    void refresh();
  }
  async function save(event:FormEvent){
    event.preventDefault();if(!health||captureBusyRef.current||saving||checkingSave||verifySave||!profileReceipt&&(!reference||!name.trim()||!selectedModel||samples.length>12||sampleProblem||fishFixedDuration))return;
    const currentSamples=samples.map(sample=>{
      const recordingLanguage=references.find(item=>item.id===sample.reference_id)?.language_id;
      return recordingLanguage===undefined?sample:{...sample,language_id:recordingLanguage??undefined};
    });
    const receipt=profileReceipt??{request_id:crypto.randomUUID().replaceAll('-',''),target:editingId,body:{name:name.trim(),reference_id:reference,checkpoint_id:checkpoint,speed,samples:currentSamples,generation,...(speakerConfirmations.length||committedConfirmations.length?{speaker_confirmations:speakerConfirmations}:{})}},submitted=receipt.body;
    const knownMatches=profileReceipt?beforeMatches:profiles.filter(profile=>profileFingerprint(profile)===profileFingerprint(submitted)).map(profile=>profile.id).slice(0,1000);setProfileReceipt(receipt);
    setBeforeMatches(knownMatches);setRecoveredMatches([]);
    try{sessionStorage.setItem(key,JSON.stringify({name,reference,checkpoint,speed,samples,generation,speakerConfirmations,editingId,editingBase,unconfirmed:true,retryUnconfirmed:retryWarning,profileReceipt:receipt,beforeMatches:knownMatches}));}catch{setDraftError('This browser cannot keep the pending profile save. Keep this page open until Heart confirms it.');}
    const token=revision.current,controller=new AbortController();operation.current=controller;setSaving(true);setError('');
    const timer=setTimeout(()=>controller.abort(),30000);
    try{
      const body={...submitted,request_id:receipt.request_id};
      const result=await api<Profile>(`/api/profiles${receipt.target?`/${encodeURIComponent(receipt.target)}`:''}`,{method:receipt.target?'PUT':'POST',body:JSON.stringify(body),signal:controller.signal});
      if(!mounted.current)return;
      await refresh();if(!mounted.current)return;
      if(profileFingerprint(result)!==profileFingerprint(submitted)){acceptRecovered(result);setNotice('Your earlier save is confirmed. This profile has newer saved edits; the latest version is shown.');notify('Profile save confirmed. Its newer saved edits are kept.');return;}
      if(token===revision.current){reset();setSavedProfile(result);setNotice('Voice profile saved. Its recordings and delivery choices are available in Studio and Live.');}
      else{setEditingId(result.id);setNotice('Profile saved. Your newer sample choices are kept in this draft; save changes to include them.');}
      notify('Voice profile saved. Test it with a new sentence when you are ready.');
    }catch(failure){if(mounted.current){const text=problem(failure),status=(failure as {status?:number})?.status,uncertain=controller.signal.aborted||failure instanceof TypeError||failure instanceof SyntaxError||text.includes('unreachable')||status===409||Boolean(status&&status>=500&&status!==503);setVerifySave(uncertain);if(!uncertain&&!retryWarning)setProfileReceipt(null);setError(uncertain?'Heart did not confirm the profile save. Refresh saved profiles before retrying; your draft is kept.':text);}}
    finally{clearTimeout(timer);operation.current=null;if(mounted.current)setSaving(false);}
  }
  function acceptRecovered(profile:Profile){
    const next=profileSamples(profile,references),options=restoreGeneration(profile.generation);
    change();setVerifySave(false);setRetryWarning(false);setProfileReceipt(null);setBeforeMatches([]);setRecoveredMatches([]);setSpeakerConfirmations(profile.speaker_confirmations??[]);setEditingId(profile.id);setName(profile.name);setReference(profile.reference_id);setCheckpoint(profile.checkpoint_id);setSpeed(profile.speed);setSamples(next);setGeneration(options);setEditingBase(signature(profile.name,profile.reference_id,profile.checkpoint_id,profile.speed,next,options));setNotice('Heart confirms this voice profile is saved. You are editing the same profile; no duplicate was created.');
  }
  async function checkProfileSave(){
    if(!health||saving||checkingSave||!verifySave)return;
    const controller=new AbortController();operation.current=controller;setCheckingSave(true);setError('');setNotice('');let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{
      const values=await api<Profile[]>('/api/profiles',{signal:controller.signal});if(!mounted.current||controller.signal.aborted)return;
      const expected=profileFingerprint(profileReceipt?.body??{name,reference_id:reference,checkpoint_id:checkpoint,speed,samples,generation}),exact=profileReceipt?values.filter(profile=>profile.request_id===profileReceipt.request_id):[];
      const matches=exact.length?exact:values.filter(profile=>(!profileReceipt||!profile.request_id)&&profileFingerprint(profile)===expected&&(editingId?profile.id===editingId:!beforeMatches.includes(profile.id)));
      if(matches.length===1)acceptRecovered(matches[0]);
      else if(matches.length>1){setRecoveredMatches(matches);setNotice('Heart has more than one matching saved profile. Choose the profile you want to continue editing. This does not create or remove any profile.');}
      else{setVerifySave(false);setRetryWarning(Boolean(profileReceipt)||!editingId);setRecoveredMatches([]);setNotice(profileReceipt?'This save receipt has no completed profile yet. Retry uses the same submitted choices and save receipt, so a delayed result cannot create another profile. Your draft stays locked until this save is confirmed.':editingId?'The saved profile has different details. Your pending choices are kept; review them before saving again.':'No matching profile appeared in the latest saved list. The earlier request may still finish. Check My voice profiles before deciding to retry; retrying can create another profile.');}
      await refresh();
    }catch(failure){if(mounted.current)setError(expired?'Checking saved profiles timed out. Keep this draft and refresh again before retrying the save.':problem(failure));}
    finally{clearTimeout(timer);operation.current=null;if(mounted.current)setCheckingSave(false);}
  }
  const missingSample=samples.find(sample=>!references.some(item=>item.id===sample.reference_id));
  const missingWords=samples.length>1?references.find(item=>!item.transcript.trim()&&samples.some(sample=>sample.reference_id===item.id)):undefined;
  const fallbackSample=samples.find(sample=>sample.reference_id===reference)??primary;
  const needsEveryday=Boolean(!editingId&&fallbackSample&&((fallbackSample.emotion??'neutral')!=='neutral'||(fallbackSample.speech_type??'normal')!=='normal'));
  const sampleProblem=needsEveryday?'Choose a Neutral, Normal recording as the Everyday default. Add the other performances as extra takes.':
    missingSample?'A recording in this draft is unavailable. Remove or replace it before saving.':
    missingWords?`Every take in a multi-sample voice needs its exact transcript. Add the words for ${missingWords.name} or replace the recording.`:'';
  const saveProblem=captureBusy?'Finish the current recording action before saving this voice profile.':verifySave?'Refresh saved profiles to confirm the previous save before making another change.':profileReceipt&&retryWarning?!health?'Connect to Heart before retrying this profile save.':'':!health?'Connect to Heart before saving this voice profile.':!name.trim()?'Give your voice profile a name.':!reference?'Choose a reference recording or save a new take first.':!selectedModel?'Choose an installed voice model to save this profile.':fishFixedDuration?'Choose natural speech length before saving with Fish Audio Drama 3.':sampleProblem;
  const sampleBlocksSave=Boolean(sampleProblem&&sampleProblem===saveProblem);
  const sampleRepair=sampleBlocksSave&&!needsEveryday&&Boolean(libraryLoaded&&!resourceError)&&(
    missingSample?<button type="button" className="button small" disabled={draftLocked} onClick={()=>removeSample(missingSample.reference_id)}>Remove unavailable take from draft</button>:
    missingWords?<button type="button" className="button small" disabled={draftLocked||captureBusy} onClick={()=>editReference(missingWords.id,true)}>{referenceEditId&&referenceEditId!==missingWords.id?'Continue the open recording edit':`Add words for ${missingWords.name}`}</button>:null);
  const available=references.filter(item=>item.transcript.trim()&&!samples.some(sample=>sample.reference_id===item.id));
  const duplicateStyles=[...new Set(samples.map(sample=>`${sample.emotion}:${sample.speech_type}`))].filter(key=>samples.filter(sample=>`${sample.emotion}:${sample.speech_type}`===key).length>1);
  const filteredVoices=profiles.filter(item=>librarySearchKey(item.name+' '+(checkpoints.find(model=>model.id===item.checkpoint_id)?.name??item.checkpoint_id)).includes(librarySearchKey(voiceQuery)));
  const filteredRecordings=references.filter(item=>item.id===referenceEditId||librarySearchKey(item.name+' '+item.transcript).includes(librarySearchKey(recordingQuery)));
  const recordingCards=filteredRecordings.map(item=><article id={`reference-recording-${item.id}`} key={item.id} tabIndex={-1} className="reference-card" aria-label={`Reference recording ${item.name}`}><div className="section-row"><h3>{item.name}</h3><small>{item.duration.toFixed(1)} seconds</small></div><div className="voice-sample-summary"><span>{emotionName(item.emotion)}</span><span>{speechTypeName(item.speech_type)}</span>{item.language_id&&<span lang={item.language_id}>{item.language_id.toUpperCase()}</span>}{item.normalization?.changed&&<span>{item.normalization.audition_gain_db?`Recording level +${item.normalization.audition_gain_db.toFixed(1)} dB`:'Recording prepared'}</span>}</div><audio controls preload="none" src={mediaUrl(item.url)} aria-label={item.name}/>{item.normalization?.changed&&<p className="muted">Prepared once before use; your original recording is kept. {item.original_audio_url&&<a href={mediaUrl(item.original_audio_url)} target="_blank" rel="noreferrer">Listen to original WAV</a>}</p>}{listeningMessage(item)&&<p>{listeningMessage(item)}</p>}{referenceEditId===item.id?<ReferenceDetailsEditor reference={item} onClose={closeReference} returnToDraft={returnToVoiceDraft}/>:<><p>{item.transcript||'No transcript added. Edit these details to add the exact words spoken in this recording.'}</p><button ref={button=>{if(button)referenceButtons.current.set(item.id,button);else referenceButtons.current.delete(item.id);}} type="button" className="button small" aria-label={`Edit details for ${item.name}`} disabled={Boolean(referenceEditId)} onClick={()=>editReference(item.id)}>Edit details</button></>}</article>);
  const usableRecordings=references.filter(item=>item.transcript.trim()&&isEverydayRecording(item));
  const hasUsableRecording=usableRecordings.length>0;
  function selectOnlySavedRecording(){
    if(draftReady&&!draftLocked&&!reference&&usableRecordings.length===1)choosePrimary(usableRecordings[0].id);
  }
  const libraryKnown=libraryLoaded&&Boolean(health)&&!resourceError;
  const emptyRecordings=libraryKnown?<div className="voice-collection-empty"><Empty title="No recordings yet" text="Start with 3–10 seconds of one person speaking clearly."/><button type="button" className="button primary" onClick={()=>navigateLibrary('create',true)}>Record or upload audio<ArrowRight size={15}/></button></div>:
    <div className="voice-collection-empty"><p role="status">{refreshing?'Checking for saved recordings…':'Saved recordings are unavailable right now.'}</p>{!refreshing&&<button type="button" className="button small" onClick={()=>void refresh()}>Check connection</button>}</div>;
  const savedNext=savedProfile?voiceNextStep(savedProfile,references.find(item=>item.id===savedProfile.reference_id),checkpoints,health):null;
  const firstVoiceStart=<section className="voice-first-start" aria-labelledby="first-voice-title">
    <h2 id="first-voice-title">Your voice collection starts here</h2>
    <div className="voice-profile-actions">
      {hasUsableRecording&&<a className="button primary" href="#create-voice-profile" onClick={selectOnlySavedRecording}>Use a saved recording<ArrowRight size={15}/></a>}
      <a className={hasUsableRecording?'button':'button primary'} href="#your-voice">Choose a voice source<ArrowRight size={15}/></a>
    </div>
    <VoiceOnboarding choosingSource current={hasUsableRecording?2:0} detail={hasUsableRecording?'Choose your saved recording and give your voice a name.':undefined}/>
  </section>;
  const collection=<section id="my-voice-profiles" className="panel voice-collection"><div className="panel-header voice-collection-header"><h2>My voice profiles <span className="count-badge">{profiles.length}</span></h2><VoicePackageTransfer profiles={profiles} online={Boolean(health)} onLibraryChanged={refresh}/></div><div className="panel-content">{profiles.length>0&&<LibrarySearch label="Search voices" value={voiceQuery} onChange={setVoiceQuery} count={filteredVoices.length} total={profiles.length}/ >}{profiles.length>0&&!filteredVoices.length&&<p className="library-no-results">No voices match your search. Clear the search to see your saved voices.</p>}{profiles.length?<div className="voice-list">{filteredVoices.map(profile=>{
    const list=profileSamples(profile,references),fallback=references.find(item=>item.id===profile.reference_id);
    const next=voiceNextStep(profile,fallback,checkpoints,health);
    return <article key={profile.id} id={`voice-profile-${profile.id}`} tabIndex={-1} data-requested={requestedVoice===profile.id||undefined} className="voice-card" aria-label={`Voice profile ${profile.name}`}><div className="section-row"><span className="voice-icon"><AudioLines size={21}/></span><div><h3>{profile.name}</h3><p className="muted">{checkpoints.find(item=>item.id===profile.checkpoint_id)?.name??profile.checkpoint_id} · {profile.speed}× speed</p></div></div><SavedVoiceReadiness next={next} profile={profile} references={references}/>{profile.import_completion&&<ImportedVoiceCompletion value={profile.import_completion} profile={profile} reference={fallback} online={Boolean(health)} onSaved={()=>void refresh()}/>}<div className="voice-profile-actions">{next?.href?<Link className="button primary small" href={next.href}>{next.label}<ArrowRight size={14}/></Link>
      :next?<button type="button" className="button primary small" disabled={next.offline?refreshing:!draftReady||draftLocked} onClick={()=>{if(next.offline)void refresh();else if(next.recordingId)editReference(next.recordingId);else requestEdit(profile.id);}}>{next.label}<ArrowRight size={14}/></button>
      :<Link className="button primary small" href={`/sandbox/?voice=${encodeURIComponent(profile.id)}`}>Test voice<ArrowRight size={14}/></Link>}<button type="button" className="button small" aria-label={`Voice settings for ${profile.name}`} disabled={draftLocked||!draftReady} onClick={()=>openGenerationSettings(profile.id)}><SlidersHorizontal size={14}/>Voice settings</button><button type="button" className="button small" disabled={draftLocked||!draftReady} onClick={()=>requestEdit(profile.id)}>Edit {profile.name}</button><details className="voice-card-more"><summary>More actions</summary><Link data-advanced className="button small" href={application==='live'?`/settings/?voice=${encodeURIComponent(profile.id)}#expression-private-preview`:`/studio/?voice=${encodeURIComponent(profile.id)}&delivery=manual`}>Edit delivery in {application==='live'?'Settings':'Studio'}<ArrowRight size={14}/></Link><Link className="button small" href={`/studio/?voice=${encodeURIComponent(profile.id)}`}>Use in Studio</Link><Link className="button small" href={`/streamer/?tab=voices&voice=${encodeURIComponent(profile.id)}`}>Set up for Streamer</Link></details></div><div className="voice-sample-summary"><span>{list.length} {list.length===1?'recording':'recordings'}</span><span>{new Set(list.map(sample=>`${sample.emotion}:${sample.speech_type}`)).size} {new Set(list.map(sample=>`${sample.emotion}:${sample.speech_type}`)).size===1?'speaking style':'speaking styles'}</span></div>{fallback&&<details className="voice-reference-player"><summary>Reference recording</summary><p><strong>{fallback.normalization?.changed?"Prepared reference recording":"Original reference recording"}</strong><span>This plays your saved sample. Test voice opens a private sandbox for a new message.</span></p><audio controls preload="none" src={mediaUrl(fallback.url)} aria-label={`Reference for ${profile.name}`}/></details>}<details data-advanced className="voice-card-styles"><summary>Speaking styles</summary><VoiceStyleCoverage samples={list} references={references} primaryId={profile.reference_id} saved/></details><details className="spaced"><summary>Profile details</summary><small className="muted">Profile ID: {profile.id}</small><div className="voice-profile-details-list">{list.map((sample,index)=>{const item=references.find(reference=>reference.id===sample.reference_id);return <div key={sample.reference_id}><strong>{item?.name??'Unavailable recording'}{sample.reference_id===profile.reference_id?' · default recording':''}</strong><small>{emotionName(sample.emotion)} · {speechTypeName(sample.speech_type)}</small>{item&&<audio controls preload="none" src={mediaUrl(item.url)} aria-label={`Sample ${index+1} for ${profile.name}`}/>}</div>;})}</div></details></article>;
  })}</div>:libraryKnown?firstVoiceStart:<div className="voice-first-start"><p role="status">{refreshing?'Loading your voices...':'Your voice library is unavailable. You can still record or choose a WAV on this device.'}</p>{!refreshing&&<div className="voice-profile-actions"><a className="button" href="#your-voice">Prepare a recording<ArrowRight size={15}/></a></div>}</div>}</div></section>;
  return <><Suspense fallback={null}><VoiceLocationObserver onChange={readLocation}/></Suspense><div className="tool-page-heading"><div>{libraryTab!=='create'&&<span className="eyebrow">YOUR VOICES</span>}<h1>My voices.</h1>{libraryTab!=='create'&&<p>Choose a saved voice or create a new one.</p>}</div>{libraryTab!=='create'&&<button type="button" className="button primary" disabled={saving||checkingSave||captureBusy} onClick={()=>navigateLibrary('create',true)}><Plus size={16}/>Add a voice</button>}</div>
  <nav id="voice-library-sections" className="voice-library-tasks" role="tablist" aria-label="My Voices tasks">{([{id:'voices',label:'Voices'},{id:'create',label:mediaVisible?'Add a voice':editingId?'Edit voice':dirty?'Voice draft':'Add a voice'},{id:'recordings',label:'Recordings'},{id:'review',label:'Review generated audio'}] as const).map((item,index,items)=><button type="button" role="tab" id={`voice-library-tab-${item.id}`} aria-controls={`voice-library-panel-${item.id}`} aria-selected={libraryTab===item.id} tabIndex={libraryTab===item.id?0:-1} disabled={saving||checkingSave||captureBusy} key={item.id} onClick={()=>navigateLibrary(item.id)} onKeyDown={event=>{const offset=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0;const next=event.key==='Home'?items[0]:event.key==='End'?items.at(-1):offset?items[(index+offset+items.length)%items.length]:null;if(next){event.preventDefault();navigateLibrary(next.id);}}}>{item.label}{item.id==='voices'&&<span>{profiles.length}</span>}{item.id==='recordings'&&<span>{references.length}</span>}{item.id==='create'&&(dirty||verifySave)&&<span className="voice-task-draft">Draft</span>}</button>)}</nav><NavigationOverflow target="voice-library-sections" label="voice library sections"/>
  <div role="tabpanel" id="voice-library-panel-voices" aria-labelledby="voice-library-tab-voices" hidden={libraryTab!=='voices'}>
  {savedProfile&&<section className="voice-saved-next" aria-labelledby="voice-saved-heading"><h2 ref={savedHeading} id="voice-saved-heading" tabIndex={-1}>{savedProfile.name} is saved</h2><p>{savedNext?.message??'Try a sentence in Greenroom. Only you will hear this test.'}</p><div className="voice-profile-actions">{savedNext?.href?<Link className="button primary" href={savedNext.href}>{savedNext.label}<ArrowRight size={14}/></Link>
    :savedNext?<button type="button" className="button primary" disabled={savedNext.offline?refreshing:!draftReady||draftLocked} onClick={()=>{if(savedNext.offline)void refresh();else if(savedNext.recordingId)editReference(savedNext.recordingId);else requestEdit(savedProfile.id);}}>{savedNext.label}<ArrowRight size={14}/></button>
    :<Link className="button primary" href={`/sandbox/?voice=${encodeURIComponent(savedProfile.id)}`}>Test this voice<ArrowRight size={14}/></Link>}<Link className="button small" href={`/studio/?voice=${encodeURIComponent(savedProfile.id)}`}>Use in Studio</Link><Link className="button small" href={`/streamer/?tab=voices&voice=${encodeURIComponent(savedProfile.id)}`}>Set up for Streamer</Link><button type="button" className="text-button" onClick={()=>{setSavedProfile(null);navigateLibrary('create',true);}}>Add another voice</button></div></section>}{collection}</div><div role="tabpanel" id="voice-library-panel-create" aria-labelledby="voice-library-tab-create" hidden={libraryTab!=='create'}>
    <div className="add-voice-source-heading"><h2>{editingId&&source!=='media'?'Update this voice':'Choose a voice source'}</h2>
      {references.length>0&&source!=='media'&&<a className="text-button" href="#create-voice-profile" onClick={selectOnlySavedRecording}>Use a saved recording</a>}
    </div>
    <VoiceSourceTabs source={source} disabled={captureBusy||saving||checkingSave} onSelect={selectSource}/>
    <div role="tabpanel" id="voice-source-panel-media" aria-labelledby="voice-source-tab-media" hidden={!mediaVisible}>
      {(dirty||editingId)&&<p className="voice-import-draft-note">Media imports create new voices. Your profile draft is kept in the recording and WAV tabs.</p>}
      {mediaVisited&&<MediaImport visible={mediaVisible}/>}
    </div>
    <div className="voice-manual-path" hidden={source==='media'}>
    <div className="tool-grid voices-create-grid"><div className="voice-workflow-stage"><VoiceCapture source={source==='upload'?'upload':'record'} onUploadInstead={()=>selectSource('upload')} firstVoice={libraryKnown&&!profiles.length&&!editingId?{saving:saving||checkingSave,needsConfirmation:verifySave||Boolean(profileReceipt&&retryWarning)}:undefined} onSaved={captured} styleRequest={styleRequest} hasDefault={Boolean(reference)} onCaptureStateChanged={captureStateChanged} onDraftRestored={method=>{const url=new URL(window.location.href);if(!url.searchParams.has('voice')&&!url.searchParams.has('section')&&!url.hash){setLibraryTab('create');setSource(method);}}}/></div><div className="voice-workflow-stage"><section className="panel voice-profile-panel"><div className="panel-header"><h2>{editingId?'Edit voice profile':'Create a voice profile'}</h2>{editingId?<Save size={18}/>:<Plus size={18}/>}</div><form ref={form} id="create-voice-profile" className="panel-content" onSubmit={event=>void save(event)}>
    {requestedCheckpoint&&(!refreshing||checkpoints.length>0)&&<ModelVoiceHandoff name={requestedModel?.name??''} available={Boolean(requestedModel)} selected={Boolean(requestedModel)&&checkpoint===requestedCheckpoint} disabled={draftLocked||!draftReady} onChoose={()=>{change();setCheckpoint(requestedCheckpoint);setNotice('The chosen speech model is now selected for this profile draft. Save the profile when its recordings and name are ready.');}}/>}
    {error&&<p className="notice error-text" role="alert">{error}</p>}{notice&&<p className="notice" role="status">{notice}</p>}{draftError&&<p className="notice error-text" role="alert">{draftError}</p>}{(verifySave||Boolean(profileReceipt&&retryWarning))&&<div className="voice-profile-draft-note" role="status"><strong>Confirm the previous profile save</strong><p>Your choices are kept here. Check whether Mymio already saved the voice before trying again.</p><button className="button small" type="button" disabled={!health||checkingSave||saving} onClick={()=>void checkProfileSave()}>{checkingSave?<LoaderCircle size={14} className="spin"/>:<Check size={14}/>}Refresh saved profiles</button>{recoveredMatches.map(profile=><button className="button small" key={profile.id} type="button" disabled={checkingSave} onClick={()=>acceptRecovered(profile)}>Continue with saved profile {profile.id.slice(-6)}</button>)}</div>}{pendingEdit&&<div className="voice-profile-draft-note"><p>Save your current profile first, or discard this unfinished draft to edit {profiles.find(item=>item.id===pendingEdit)?.name??'the selected profile'}.</p><button className="button small" type="button" disabled={draftLocked} onClick={()=>loadProfile(pendingEdit)}>Discard draft and edit selected profile</button><button className="text-button" type="button" onClick={()=>setPendingEdit('')}>Keep current draft</button></div>}
    {(verifySave||Boolean(profileReceipt&&retryWarning))&&<PendingProfileSaveExit disabled={saving||checkingSave} onLeave={()=>{reset();setNotice('Pending profile draft cleared. Saved recordings and profiles are kept. A save already sent may still finish; check My voice profiles before creating another.');notify('Pending draft cleared. Your saved recordings and voices are kept.');requestAnimationFrame(()=>{const section=document.getElementById('my-voice-profiles'),heading=section?.querySelector<HTMLElement>('h2');section?.scrollIntoView({block:'start'});if(heading){heading.tabIndex=-1;heading.focus({preventScroll:true});}});}}/>}
    <p className="voice-profile-create-intro">{usesFish?'Fish Audio Drama 3 uses a clear recording and its exact transcript.':'One clear 3–10 second recording is enough for OmniVoice.'} Name your voice and choose its saved recording. Extra speaking styles are optional.</p><fieldset disabled={draftLocked||!draftReady} aria-label="Voice profile details" style={{border:0,padding:0,margin:0,minWidth:0}}><label>Voice name<input ref={nameInput} required maxLength={80} placeholder="e.g. My storyteller voice" value={name} onChange={event=>{change();setName(event.target.value);}}/></label><label>Reference recording<select required value={reference} onChange={event=>choosePrimary(event.target.value)}><option value="">Choose a reference</option>{reference&&!references.some(item=>item.id===reference)&&<option value={reference}>Unavailable primary recording</option>}{references.map(item=><option key={item.id} value={item.id}>{item.name} ({item.duration.toFixed(1)}s)</option>)}</select></label><p className="muted">Choose a saved recording of the person you want to use. Start with one natural, everyday sample. It is also used when another speaking style has no matching recording.</p>{primary&&<div className="voice-profile-preview"><audio controls preload="none" src={mediaUrl(primary.url)} aria-label="Primary voice sample preview"/></div>}
    {(advanced||recoverModel||fishReady)&&<fieldset className="voice-advanced-fields" disabled={saving}>
      {recoverModel&&<p className="muted">{checkpoint?'The selected voice model is unavailable. Choose an installed model or browse Speech models to repair it.':'Choose an installed model for this voice or browse Speech models.'}</p>}
      <ModelPicker models={checkpoints} value={checkpoint} onChange={value=>{change();setCheckpoint(value);}} label="Voice model" languageLabel="Voice language" disabled={saving}/>
    </fieldset>}{application==='live'&&!fishReady&&<p className="muted"><Link href="/models/#fish-drama3">Set up Fish Audio Drama 3</Link></p>}<label>Speaking speed <span>{speed.toFixed(2)}×</span><input type="range" min="0.5" max="2" step="0.05" value={speed} onChange={event=>{change();setSpeed(Number(event.target.value));}}/></label>
    {fishFixedDuration&&<div className="notice"><p>Fish Audio Drama 3 follows the natural length of the speech. This profile currently has a fixed duration.</p><button type="button" className="button small" onClick={()=>{change();setGeneration(value=>value?{...value,duration:null}:value);}}>Use natural speech length</button></div>}
    <fieldset data-advanced className="voice-advanced-fields" disabled={!advanced||draftLocked||!draftReady}><div className="voice-profile-expression-title"><h3>Voice samples</h3><span>{samples.length} / {MAX_VOICE_SAMPLES}</span></div><p className="muted">Use recordings of the same person. One recording is enough to start. Add extra emotions or speaking styles later if you need them.</p><VoiceStyleCoverage samples={samples} references={references} primaryId={reference} saved={false} onCollect={samples.length<12?collectStyle:undefined}/>{duplicateStyles.length>0&&<div className="voice-style-duplicates" role="status"><strong>More than one take uses the same style</strong><p>The first take in saved order is used for each emotion and speech type combination. Move your preferred take earlier; changing the order does not change the default recording.</p></div>}<div className="voice-sample-add"><label>Add a recording<select aria-label="Add a voice sample" value={addReference} onChange={event=>setAddReference(event.target.value)} disabled={samples.length>=12}><option value="">Choose another recording</option>{available.map(item=><option key={item.id} value={item.id}>{item.name} · {emotionName(item.emotion)} / {speechTypeName(item.speech_type)}</option>)}</select></label><button type="button" className="button" disabled={!addReference||samples.length>=12} onClick={()=>addSample(addReference)}><Plus size={14}/>Add sample</button></div>{samples.length>=12&&<p className="voice-sample-limit">All 12 sample slots are in use. Removing a sample here keeps its recording in your library.</p>}
    <div className="voice-sample-list">{samples.map((sample,index)=>{const item=references.find(reference=>reference.id===sample.reference_id),earlier=samples.findIndex(other=>other.emotion===sample.emotion&&other.speech_type===sample.speech_type)<index;return <article className="voice-sample-row" key={sample.reference_id} aria-label={`Voice sample ${index+1}`}><div className="section-row"><h4>{index+1}. {item?.name??'Unavailable recording'}</h4><button className="icon-button" type="button" aria-label={`Remove voice sample ${index+1}`} onClick={()=>removeSample(sample.reference_id)}><X size={15}/></button></div>{item&&<audio controls preload="none" src={mediaUrl(item.url)} aria-label={`Preview voice sample ${index+1}`}/>}<div className="voice-sample-settings"><div className="voice-delivery-fields"><label>Emotion<select aria-label={`Emotion for voice sample ${index+1}`} value={sample.emotion} onChange={event=>patchSample(sample.reference_id,{emotion:event.target.value as VoiceEmotion})}>{VOICE_EMOTIONS.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label><label>Speech type<select aria-label={`Speech type for voice sample ${index+1}`} value={sample.speech_type} onChange={event=>patchSample(sample.reference_id,{speech_type:event.target.value as SpeechType})}>{SPEECH_TYPES.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label></div><label className="check-label"><input type="radio" name="voice-primary-sample" aria-label={`Use voice sample ${index+1} as primary`} checked={reference===sample.reference_id} onChange={()=>{change();setReference(sample.reference_id);}}/>Default recording (fallback)</label></div><div className="voice-sample-footer"><p className="voice-sample-priority">{earlier?'Alternate take: an earlier recording has the same style labels.':'First take for this style combination.'}</p><div className="voice-sample-order"><button className="button small" type="button" aria-label={`Move voice sample ${index+1} earlier`} disabled={index===0} onClick={()=>moveSample(index,-1)}><ArrowUp size={13}/>Earlier</button><button className="button small" type="button" aria-label={`Move voice sample ${index+1} later`} disabled={index===samples.length-1} onClick={()=>moveSample(index,1)}><ArrowDown size={13}/>Later</button></div><details><summary>Exact transcript</summary><p>{item?.transcript||'The recording or its exact transcript is unavailable. Choose a saved recording with its transcript.'}</p></details></div></article>;})}</div>
    </fieldset>{!usesFish&&<VoiceGenerationControls value={generation} onChange={value=>{change();setGeneration(value);}}/>}<AdvancedViewNotice title="More voice controls">Advanced view includes model selection, extra emotional recordings and detailed generation settings. Your saved choices still apply in Simple view.</AdvancedViewNotice></fieldset>
    <CompareVoiceTakes primary={libraryTab==='create'?reference:''} takes={samples.map(s=>s.reference_id)} recordings={references} confirmations={speakerConfirmations} disabled={draftLocked} onChange={values=>{change();setSpeakerConfirmations(values);}}/>
    <div className="voice-profile-actions"><button className="button primary" type="submit" aria-describedby="profile-save-help" disabled={saving||checkingSave||!draftReady||Boolean(saveProblem)||(Boolean(editingId)&&!dirty)}>{saving?<LoaderCircle size={16} className="spin"/>:editingId?<Save size={16}/>:<Plus size={16}/>} {retryWarning?'Retry profile save':editingId?'Save profile changes':'Save voice profile'}</button>{(dirty||editingId)&&<button className="button" type="button" disabled={draftLocked||captureBusy} onClick={reset}>{editingId?'Cancel editing':'Discard profile draft'}</button>}</div><p id="profile-save-help" className={sampleBlocksSave?"voice-style-problem":"muted"} role={sampleBlocksSave?"alert":"status"}>{saveProblem||(retryWarning?profileReceipt?'Retry keeps the same save receipt and submitted choices. The draft unlocks after Heart confirms this profile.':'The earlier save is still unconfirmed. Retrying may create another profile; check My voice profiles first.':editingId&&!dirty?'This profile has no unsaved changes.':'Ready to save this voice profile.')}</p>{sampleRepair}<p className="muted">Save your audio in the recording panel first. Then save this profile to use the voice in both apps. {!ready.length&&<Link href="/models/">Download a voice model <ArrowRight size={12}/></Link>}</p></form></section></div></div></div></div><div role="tabpanel" id="voice-library-panel-recordings" aria-labelledby="voice-library-tab-recordings" hidden={libraryTab!=='recordings'}><section id="reference-recordings" className="panel"><div className="panel-header"><h2>Reference recordings <span className="count-badge">{references.length}</span></h2><AudioLines size={18}/></div><div className="panel-content"><LibrarySearch label="Search recordings" value={recordingQuery} onChange={setRecordingQuery} count={filteredRecordings.length} total={references.length} disabled={Boolean(referenceEditId)}/>{references.length>0&&<p className="voice-reference-guidance">Changes to a recording’s name or words apply to every voice that uses it.</p>}{referenceEditId&&<p className="voice-reference-guidance" role="status">Finish the open recording edit before editing another recording. Your voice profile draft stays separate.</p>}{references.length?<>{!filteredRecordings.length&&<p className="library-no-results">No recordings match this name or transcript. Clear the search to see all recordings.</p>}<div className="reference-grid">{recordingCards}</div></>:emptyRecordings}</div></section></div><div role="tabpanel" id="voice-library-panel-review" aria-labelledby="voice-library-tab-review" hidden={libraryTab!=='review'}>{reviewVisited&&<AudioGenerationReview collapsible={false} online={Boolean(health)} profiles={profiles} currentPreview={reviewPreview} active={libraryTab==='review'} onApply={stageReviewAudition}/>}</div>{generationSettingsId&&<VoiceGenerationSettingsModal key={generationSettingsId} voiceId={generationSettingsId} online={Boolean(health)} onSaved={generationSettingsSaved} onClose={()=>setGenerationSettingsId('')}/>}</>;
}
